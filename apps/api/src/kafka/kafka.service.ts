import { Inject, Injectable, Logger, OnApplicationShutdown, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Consumer, Kafka, Producer } from 'kafkajs';
import { RlsDbService } from '../db/rls.service';
import { SseEventService } from '../events/sse.service';

export const TOPICS = [
  'chaincore.pos.recorded',
  'chaincore.audit.updated',
  'chaincore.shrinkage.alert',
  'chaincore.royalty.settled',
  'chaincore.supply.delivered',
] as const;

export type ChainCoreTopic = (typeof TOPICS)[number];

export interface EventTenantScope {
  partnerId?: number | null;
  storeId?: number | null;
}

@Injectable()
export class KafkaStreamService implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  private readonly logger = new Logger(KafkaStreamService.name);
  private producer: Producer | null = null;
  private consumer: Consumer | null = null;
  public connected = false;

  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(SseEventService) private readonly sse: SseEventService,
  ) {}

  async onModuleInit() {
    if ((process.env.KAFKA_DISABLED || 'false').toLowerCase() === 'true') {
      this.connected = false;
      this.logger.warn('Kafka disabled via KAFKA_DISABLED=true; using DB fallback.');
      return;
    }

    const brokers = (process.env.KAFKA_BROKERS || 'localhost:19092')
      .split(',')
      .map((b) => b.trim())
      .filter(Boolean);

    const kafka = new Kafka({
      clientId: 'chaincore-api-v2',
      brokers,
      retry: { initialRetryTime: 300, retries: 6 },
    });

    const groupId = process.env.KAFKA_GROUP_ID || 'chaincore-audit-consumer-v2';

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

      this.consumer = kafka.consumer({ groupId });
      await this.consumer.connect();
      for (const topic of TOPICS) {
        await this.consumer.subscribe({ topic, fromBeginning: false });
      }
      await this.consumer.run({
        eachMessage: async ({ topic, message }) => {
          const key = message.key?.toString() || 'event';
          const raw = message.value?.toString() || '{}';
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const partnerId =
              typeof parsed.partnerId === 'number' ? parsed.partnerId : null;
            const storeId =
              typeof parsed.storeId === 'number' ? parsed.storeId : null;

            await this.db.insertStreamEventAsSystem(
              topic,
              key,
              partnerId,
              storeId,
              raw,
              'redpanda',
            );
            this.sse.publishToTenant(topic, partnerId, storeId, parsed);
          } catch (err) {
            this.logger.warn(`Failed persisting consumed Redpanda event: ${err}`);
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

  // Nest stops accepting requests between these two: consume nothing more first, publish until the last request is done.
  async onModuleDestroy() {
    await this.consumer?.disconnect().catch(() => {});
  }

  async onApplicationShutdown() {
    await this.producer?.disconnect().catch(() => {});
  }

  async publish(
    topic: ChainCoreTopic,
    key: string,
    payload: Record<string, unknown>,
    scope: EventTenantScope = {},
  ): Promise<'redpanda' | 'local_fallback'> {
    const partnerId = scope.partnerId ?? (typeof payload.partnerId === 'number' ? payload.partnerId : null);
    const storeId = scope.storeId ?? (typeof payload.storeId === 'number' ? payload.storeId : null);
    const enriched = {
      ...payload,
      partnerId,
      storeId,
      emittedAt: new Date().toISOString(),
    };
    const serialized = JSON.stringify(enriched);

    if (this.connected && this.producer) {
      await this.producer.send({
        topic,
        messages: [{ key, value: serialized }],
      });
      return 'redpanda';
    }

    await this.db.insertStreamEventAsSystem(
      topic,
      key,
      partnerId,
      storeId,
      serialized,
      'local_fallback',
    );
    this.sse.publishToTenant(topic, partnerId, storeId, enriched);
    return 'local_fallback';
  }
}
