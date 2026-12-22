import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Consumer, Kafka, Producer } from 'kafkajs';
import { RlsDbService } from '../db/rls.service';

export const TOPICS = [
  'chaincore.pos.recorded',
  'chaincore.shrinkage.alert',
  'chaincore.royalty.settled',
] as const;

@Injectable()
export class KafkaStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(KafkaStreamService.name);
  private producer: Producer | null = null;
  private consumer: Consumer | null = null;
  public connected = false;

  constructor(private readonly db: RlsDbService) {}

  async onModuleInit() {
    const brokers = (process.env.KAFKA_BROKERS || 'localhost:19092')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);

    const kafka = new Kafka({
      clientId: 'chaincore-api',
      brokers,
      retry: { initialRetryTime: 300, retries: 6 },
    });

    try {
      const admin = kafka.admin();
      await admin.connect();
      await admin.createTopics({
        waitForLeaders: true,
        topics: TOPICS.map((t) => ({ topic: t, numPartitions: 1, replicationFactor: 1 })),
      });
      await admin.disconnect();

      this.producer = kafka.producer();
      await this.producer.connect();

      this.consumer = kafka.consumer({ groupId: 'chaincore-audit-consumer' });
      await this.consumer.connect();
      for (const topic of TOPICS) {
        await this.consumer.subscribe({ topic, fromBeginning: true });
      }
      await this.consumer.run({
        eachMessage: async ({ topic, message }) => {
          const key = message.key?.toString() || 'event';
          const raw = message.value?.toString() || '{}';
          try {
            await this.db.adminPool.query(
              `INSERT INTO stream_events_log (topic, event_key, payload_json, transport)
               VALUES ($1, $2, $3::jsonb, 'redpanda')`,
              [topic, key, raw],
            );
          } catch (err) {
            this.logger.warn(`Failed persisting consumed event: ${err}`);
          }
        },
      });

      this.connected = true;
      this.logger.log(`Connected to Redpanda/Kafka broker(s): ${brokers.join(', ')}`);
    } catch (err) {
      this.connected = false;
      this.logger.warn(`Redpanda/Kafka unavailable (${err}); falling back to DB event log.`);
    }
  }

  async onModuleDestroy() {
    await this.consumer?.disconnect().catch(() => {});
    await this.producer?.disconnect().catch(() => {});
  }

  async publish(topic: (typeof TOPICS)[number], key: string, payload: Record<string, unknown>) {
    const serialized = JSON.stringify({ ...payload, emittedAt: new Date().toISOString() });
    if (this.connected && this.producer) {
      await this.producer.send({
        topic,
        messages: [{ key, value: serialized }],
      });
      return 'redpanda';
    }

    await this.db.adminPool.query(
      `INSERT INTO stream_events_log (topic, event_key, payload_json, transport)
       VALUES ($1, $2, $3::jsonb, 'local_fallback')`,
      [topic, key, serialized],
    );
    return 'local_fallback';
  }
}
