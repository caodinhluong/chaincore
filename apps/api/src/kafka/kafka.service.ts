import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleDestroy,
} from '@nestjs/common';
import { Admin, Consumer, Kafka, Producer } from 'kafkajs';
import type { PoolClient } from 'pg';
import { RlsDbService, SYSTEM } from '../db/rls.service';

export const TOPICS = [
  'chaincore.pos.recorded',
  'chaincore.audit.updated',
  'chaincore.shrinkage.alert',
  'chaincore.royalty.settled',
  'chaincore.supply.updated',
  'chaincore.supply.delivered',
] as const;

export type ChainCoreTopic = (typeof TOPICS)[number];

export type EventPayload = { partnerId: number; storeId: number } & Record<string, unknown>;

/** PostgreSQL tells every API instance about a new row in stream_events_log on this channel. */
export const EVENT_CHANNEL = 'chaincore_events';

const BATCH = 100;
const RELAY_LOCK = 76998;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface LoggedEvent {
  eventId: string | null;
  topic: string;
  key: string;
  partnerId: number | null;
  storeId: number | null;
  payload: string;
}

/**
 * Events take this way: the transaction of a change writes them to event_outbox, the relay sends them to Redpanda,
 * the consumer writes them to stream_events_log, and PostgreSQL notifies the live streams. A request never waits for
 * the broker, and an event exists exactly when its change does. Repeats are possible on the way; the log drops them.
 */
@Injectable()
export class KafkaStreamService implements OnApplicationBootstrap, OnModuleDestroy, OnApplicationShutdown {
  private readonly logger = new Logger(KafkaStreamService.name);
  private readonly disabled = (process.env.KAFKA_DISABLED || 'false').toLowerCase() === 'true';
  /** Lets several environments share a broker. */
  private readonly prefix = process.env.KAFKA_TOPIC_PREFIX || '';
  private admin: Admin | null = null;
  private producer: Producer | null = null;
  private consumer: Consumer | null = null;
  private timers: NodeJS.Timeout[] = [];
  private relaying: Promise<void> | null = null;
  private again = false;
  private stopping = false;
  private giveUp: () => void = () => {};
  public connected = false;

  constructor(@Inject(RlsDbService) private readonly db: RlsDbService) {}

  onApplicationBootstrap() {
    // Finds what an earlier run, another instance or a broker failure left behind.
    this.timers.push(setInterval(() => this.wake(), 2_000));
    if (this.disabled) {
      this.logger.warn('Kafka disabled via KAFKA_DISABLED=true; events go straight to the log.');
      return;
    }
    this.timers.push(setInterval(() => void this.probe(), 10_000));
    void this.connect();
  }

  /** Adds an event to the transaction of the change it reports. Call wake() once that is committed. */
  async enqueue(client: PoolClient, topic: ChainCoreTopic, key: string, payload: EventPayload): Promise<void> {
    await client.query(
      `INSERT INTO event_outbox (topic, event_key, partner_id, store_id, payload_json) VALUES ($1, $2, $3, $4, $5)`,
      [topic, key, payload.partnerId, payload.storeId, { ...payload, emittedAt: new Date().toISOString() }],
    );
  }

  /** Sends waiting events in the background. */
  wake(): void {
    if (this.stopping) return;
    this.again = true;
    this.relaying ??= this.relay().finally(() => (this.relaying = null));
  }

  private async relay(): Promise<void> {
    try {
      while (this.again) {
        this.again = false;
        while (!this.stopping && (await this.sendBatch()) === BATCH);
      }
    } catch (err) {
      if (this.stopping) return;
      this.setConnected(false, `Events wait in the outbox: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async sendBatch(): Promise<number> {
    const producer = this.producer;
    if (!this.disabled && !producer) return 0;
    return this.db.withTenant(SYSTEM, async (client) => {
      // One relay at a time, over all instances, keeps the events of a store in order.
      const lock = await client.query(`SELECT pg_try_advisory_xact_lock($1) AS mine`, [RELAY_LOCK]);
      if (!lock.rows[0].mine) return 0;
      const { rows } = await client.query(
        `SELECT id, event_id, topic, event_key, partner_id, store_id, payload_json
         FROM event_outbox ORDER BY id LIMIT $1`,
        [BATCH],
      );
      if (rows.length === 0) return 0;

      if (this.disabled || !producer) {
        for (const r of rows) {
          await this.log(client, 'local_fallback', {
            eventId: r.event_id,
            topic: r.topic,
            key: r.event_key,
            partnerId: r.partner_id,
            storeId: r.store_id,
            payload: JSON.stringify(r.payload_json),
          });
        }
      } else {
        const topics = [...new Set(rows.map((r) => r.topic as string))];
        const sent = within(
          10_000,
          producer.sendBatch({
            topicMessages: topics.map((topic) => ({
              topic: this.prefix + topic,
              messages: rows
                .filter((r) => r.topic === topic)
                .map((r) => ({ key: r.event_key, value: JSON.stringify({ ...r.payload_json, eventId: r.event_id }) })),
            })),
          }),
        );
        const stopped = new Promise<never>((_, reject) => (this.giveUp = () => reject(new Error('stopping'))));
        await Promise.race([sent, stopped]);
        this.setConnected(true);
      }
      await client.query(`DELETE FROM event_outbox WHERE id = ANY($1)`, [rows.map((r) => r.id)]);
      return rows.length;
    });
  }

  private async log(client: PoolClient, transport: string, e: LoggedEvent): Promise<void> {
    await client.query(
      `WITH added AS (
         INSERT INTO stream_events_log (event_id, topic, event_key, partner_id, store_id, payload_json, transport)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (event_id) DO NOTHING RETURNING id
       )
       SELECT pg_notify('${EVENT_CHANNEL}', id::text) FROM added`,
      [e.eventId, e.topic, e.key, e.partnerId, e.storeId, e.payload, transport],
    );
  }

  /** Tries until the broker answers. The API works without it, events just wait. */
  private async connect(): Promise<void> {
    const brokers = (process.env.KAFKA_BROKERS || 'localhost:19092')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);
    const kafka = new Kafka({
      clientId: 'chaincore-api-v2',
      brokers,
      connectionTimeout: 3_000,
      requestTimeout: 10_000,
      retry: { initialRetryTime: 300, retries: 6 },
    });

    while (!this.stopping) {
      const admin = kafka.admin();
      const producer = kafka.producer();
      const consumer = kafka.consumer({
        groupId: process.env.KAFKA_GROUP_ID || 'chaincore-audit-consumer-v2',
        // Leaving waits for the running fetch. Who leaves too late blocks the group for the next 30 seconds.
        maxWaitTimeInMs: 1_000,
      });
      try {
        await admin.connect();
        await admin.createTopics({
          waitForLeaders: true,
          topics: TOPICS.map((t) => ({ topic: this.prefix + t, numPartitions: 1, replicationFactor: 1 })),
        });
        await producer.connect();
        // Sending does not wait for the consumer, which may have to wait for its group.
        [this.admin, this.producer, this.consumer] = [admin, producer, consumer];
        this.wake();
        await consumer.connect();
        // From the beginning, so that events sent before the group existed are not lost.
        await consumer.subscribe({ topics: TOPICS.map((t) => this.prefix + t), fromBeginning: true });
        consumer.on(consumer.events.CRASH, ({ payload }) => {
          this.setConnected(false, `Consumer stopped: ${payload.error.message}`);
          if (payload.restart || this.stopping) return;
          void this.close(admin, producer, consumer).then(() => this.connect());
        });
        await consumer.run({
          eachMessage: ({ topic, message }) =>
            this.consume(topic.slice(this.prefix.length), message.key?.toString() || 'event', message.value?.toString() || ''),
        });
        if (this.stopping) return void (await this.close(admin, producer, consumer));
        this.setConnected(true, `Connected to Redpanda/Kafka broker(s): ${brokers.join(', ')}`);
        return;
      } catch (err) {
        this.admin = this.producer = this.consumer = null;
        this.setConnected(false, `Redpanda/Kafka unavailable: ${err instanceof Error ? err.message : err}`);
        await this.close(admin, producer, consumer);
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
  }

  private async consume(topic: string, key: string, raw: string): Promise<void> {
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // handled below
    }
    if (typeof parsed !== 'object' || parsed === null) {
      this.logger.error(`Skipped a message on ${topic} that is not a JSON object`);
      return;
    }
    const { eventId, partnerId, storeId } = parsed;
    const id = (v: unknown) => (typeof v === 'number' ? v : null);
    try {
      await this.db.withTenant(SYSTEM, (client) =>
        this.log(client, 'redpanda', {
          eventId: typeof eventId === 'string' && UUID.test(eventId) ? eventId : null,
          topic,
          key,
          partnerId: id(partnerId),
          storeId: id(storeId),
          payload: raw,
        }),
      );
    } catch (err) {
      // 22 and 23: values the table can never take. Everything else, such as a lost database, passes: throwing
      // makes kafkajs deliver the message again instead of moving on.
      if (!/^2[23]/.test((err as { code?: string }).code ?? '')) throw err;
      this.logger.error(`Skipped a message on ${topic} that cannot be stored: ${(err as Error).message}`);
    }
  }

  private async probe(): Promise<void> {
    if (!this.admin || this.stopping) return;
    try {
      await within(5_000, this.admin.describeCluster());
      this.setConnected(true);
    } catch (err) {
      this.setConnected(false, `Redpanda/Kafka does not answer: ${err instanceof Error ? err.message : err}`);
    }
  }

  private setConnected(up: boolean, message?: string): void {
    if (this.connected !== up || (!up && !this.producer)) {
      if (up) this.logger.log(message ?? 'Redpanda/Kafka answers again');
      else this.logger.warn(message ?? 'Redpanda/Kafka is gone');
    }
    this.connected = up;
  }

  private async close(...clients: Array<Admin | Producer | Consumer | null>): Promise<void> {
    // A broker that hangs must not keep the API from stopping.
    await Promise.all(clients.map((c) => c && within(2_000, c.disconnect()).catch(() => {})));
  }

  // Nest stops accepting requests between these two: consume nothing more first, send until the last request is done.
  async onModuleDestroy() {
    await this.close(this.consumer);
  }

  async onApplicationShutdown() {
    this.stopping = true;
    this.timers.forEach(clearInterval);
    // Whatever is not sent by then waits in the outbox for the next start.
    const timer = setTimeout(() => this.giveUp(), 2_000);
    await this.relaying;
    clearTimeout(timer);
    await this.close(this.admin, this.producer);
  }
}

function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} seconds`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
