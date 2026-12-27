import crypto from 'node:crypto';
import http from 'node:http';
import { Kafka } from 'kafkajs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SseEventService } from '../src/events/sse.service';
import { KafkaStreamService } from '../src/kafka/kafka.service';
import { type Api, listen, login, startApp, waitFor } from './support';

describe('Events reach the log exactly once, whatever happens to Redpanda', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let token: string;
  let stream: any;

  const sell = async (call = api) => {
    const res = await call('/v1/pos-sales', { method: 'POST', token, body: { storeId: 1, menuItemId: 1, qtySold: 1 } });
    expect(res.status).toBe(201);
    return Number(res.data.sale.id);
  };
  /** How often each sale is in the log. */
  const logged = async (ids: number[]) => {
    const res = await ctx.admin.query(
      `SELECT (payload_json->>'saleId')::int AS id, COUNT(*)::int AS n FROM stream_events_log
       WHERE topic = 'chaincore.pos.recorded' AND (payload_json->>'saleId')::int = ANY($1) GROUP BY 1 ORDER BY MIN(id)`,
      [ids],
    );
    return res.rows;
  };
  const waiting = async () => (await ctx.admin.query('SELECT COUNT(*)::int AS n FROM event_outbox')).rows[0].n;
  const once = (ids: number[]) => ids.map((id) => ({ id, n: 1 }));

  beforeAll(async () => {
    ctx = await startApp('outbox');
    ({ api } = ctx);
    token = await login(api, 'hq');
    stream = ctx.app.get(KafkaStreamService);
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('answers at once while the broker hangs, and delivers in order when it is back', async () => {
    const real = stream.producer.sendBatch;
    stream.producer.sendBatch = () => new Promise(() => {});
    const ids: number[] = [];
    try {
      const start = Date.now();
      for (let i = 0; i < 5; i++) ids.push(await sell());
      expect(Date.now() - start).toBeLessThan(3_000);
      expect(await logged(ids)).toEqual([]);
      const health = await api('/health');
      expect(health.data.eventsPending).toBe(5);
      await waitFor(async () => !(await api('/health')).data.redpandaConnected);
    } finally {
      stream.producer.sendBatch = real;
    }
    await waitFor(async () => (await logged(ids)).length === 5);
    expect(await logged(ids)).toEqual(once(ids));
    await waitFor(async () => (await waiting()) === 0 && (await api('/health')).data.redpandaConnected);
  });

  it('logs an event once when it was sent but the answer of the broker got lost', async () => {
    const real = stream.producer.sendBatch;
    let sent = 0;
    stream.producer.sendBatch = async (batch: unknown) => {
      await real(batch);
      if (++sent < 3) throw new Error('connection lost after sending');
    };
    const id = await sell();
    await waitFor(async () => (await waiting()) === 0);
    stream.producer.sendBatch = real;
    expect(sent).toBe(3);
    // The sale after it is behind all copies.
    const next = await sell();
    await waitFor(async () => (await logged([next])).length === 1);
    expect(await logged([id, next])).toEqual(once([id, next]));
  });

  it('tries again when the log cannot be written, and passes over messages it can never store', async () => {
    const producer = new Kafka({ brokers: process.env.KAFKA_BROKERS!.split(',') }).producer();
    await producer.connect();
    const topic = `${process.env.KAFKA_TOPIC_PREFIX}chaincore.pos.recorded`;
    const eventId = crypto.randomUUID();
    await producer.send({
      topic,
      messages: [
        { value: 'not json' },
        { value: null },
        { value: 'null' },
        { value: '{"partnerId":999,"storeId":999}' },
        { value: '{"partnerId":1e30,"storeId":1.5}' },
        { value: '{"text":"\\u0000"}' },
        { value: JSON.stringify({ eventId, partnerId: 1, storeId: 1 }) },
      ],
    });
    await producer.disconnect();
    await waitFor(async () => (await ctx.admin.query('SELECT 1 FROM stream_events_log WHERE event_id = $1', [eventId])).rowCount);

    await ctx.admin.query('REVOKE INSERT ON stream_events_log FROM chaincore_app');
    let id: number;
    try {
      id = await sell();
      await waitFor(async () => (await waiting()) === 0);
      await new Promise((r) => setTimeout(r, 1_000));
      expect(await logged([id])).toEqual([]);
    } finally {
      await ctx.admin.query('GRANT INSERT ON stream_events_log TO chaincore_app');
    }
    await waitFor(async () => (await logged([id])).length === 1);
  }, 60_000);

  it('starts without Redpanda, and shows every event on the live streams of every instance', async () => {
    const brokers = process.env.KAFKA_BROKERS;
    process.env.KAFKA_BROKERS = '127.0.0.1:1';
    const second = await listen();
    process.env.KAFKA_BROKERS = brokers;
    const stop = new AbortController();
    try {
      expect((await second.api('/health')).data.redpandaConnected).toBe(false);
      const seen = await Promise.all(
        [ctx.baseUrl, second.baseUrl].map(async (url) => {
          const res = await fetch(`${url}/v1/events/stream`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: stop.signal,
          });
          const out = { text: '' };
          void (async () => {
            for await (const part of res.body as any) out.text += Buffer.from(part).toString();
          })().catch(() => {});
          return out;
        }),
      );
      // Written by the instance that has no broker, sent by the other one.
      const id = await sell(second.api);
      await waitFor(async () => seen.every((s) => s.text.includes(`"saleId":${id},`) || s.text.includes(`"saleId":${id}}`)));
      expect(await logged([id])).toEqual(once([id]));
    } finally {
      stop.abort();
      await second.app.close();
    }
  });

  it('catches up on the live streams, however much was logged while they were cut off', async () => {
    const sse: any = ctx.app.get(SseEventService);
    const last = Number((await ctx.admin.query('SELECT MAX(id) AS id FROM stream_events_log')).rows[0].id);
    const seen: string[] = [];
    const real = sse.publishToTenant;
    sse.publishToTenant = (topic: string) => seen.push(topic);
    try {
      await ctx.admin.query(
        `INSERT INTO stream_events_log (topic, event_key, payload_json) SELECT 'missed', 'x', '{}' FROM generate_series(1, 1200)`,
      );
      sse.forward('id > $1', last);
      await sse.forwarding;
      expect(seen.filter((topic) => topic === 'missed')).toHaveLength(1200);
    } finally {
      sse.publishToTenant = real;
    }
  });

  it('stops soon while a client keeps sending on one connection, and leaves the consumer group at once', async () => {
    const second = await listen();
    await waitFor(async () => (await second.api('/health')).data.redpandaConnected);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let running = true;
    const client = (async () => {
      while (running) {
        const ok = await new Promise((resolve) => {
          http
            .get(`${second.baseUrl}/health`, { agent }, (res) => res.resume().on('end', () => resolve(true)))
            .on('error', () => resolve(false));
        });
        if (!ok) await new Promise((r) => setTimeout(r, 20));
      }
    })();
    const start = Date.now();
    await second.app.close();
    const took = Date.now() - start;
    running = false;
    await client;
    agent.destroy();
    expect(took).toBeLessThan(5_000);

    const admin = new Kafka({ brokers: process.env.KAFKA_BROKERS!.split(',') }).admin();
    await admin.connect();
    const { groups } = await admin.describeGroups([process.env.KAFKA_GROUP_ID!]);
    await admin.disconnect();
    expect(groups[0].members).toHaveLength(1);
  }, 60_000);

  it('stops soon although the broker hangs, and leaves the event for the next start', async () => {
    const second = await listen();
    const theirs: any = second.app.get(KafkaStreamService);
    await waitFor(async () => (await second.api('/health')).data.redpandaConnected);
    const hang = () => new Promise(() => {});
    const real = stream.producer.sendBatch;
    stream.producer.sendBatch = theirs.producer.sendBatch = hang;
    theirs.producer.disconnect = theirs.admin.disconnect = theirs.consumer.disconnect = hang;
    const id = await sell(second.api);
    const start = Date.now();
    await second.app.close();
    expect(Date.now() - start).toBeLessThan(8_000);
    expect(await waiting()).toBe(1);
    stream.producer.sendBatch = real;
    await waitFor(async () => (await logged([id])).length === 1, 45_000);
    expect(await logged([id])).toEqual(once([id]));
  }, 90_000);
});
