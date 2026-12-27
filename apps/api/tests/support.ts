import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Kafka, logLevel } from 'kafkajs';
import { Client, Pool } from 'pg';
import { expect } from 'vitest';
import { AppModule } from '../src/app.module';
import { resetToDemoData } from '../src/db/demo-data';
import { migrate } from '../src/db/migrate';
import { RlsDbService } from '../src/db/rls.service';
import { currentPeriod, previousPeriod } from '../src/engines/period.engine';
import { TOPICS } from '../src/kafka/kafka.service';

/** The demo data covers the running month and the finished one before it. Only the latter can be settled. */
export const OPEN = currentPeriod();
export const ENDED = previousPeriod(OPEN);

export type Api = <T = any>(
  path: string,
  opts?: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; data: T; headers: Headers }>;

export const silent = { log: () => {}, warn: () => {} };

const ADMIN_URL = process.env.ADMIN_DATABASE_URL || 'postgresql://chaincore:chaincore_dev@127.0.0.1:5442/chaincore';
const inDatabase = (url: string, name: string) => Object.assign(new URL(url), { pathname: `/${name}` }).toString();

async function asOwner(work: (c: Client) => Promise<unknown>): Promise<void> {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  await work(c).finally(() => c.end());
}

/** An empty database of its own, so that no suite touches the data of another or of a running stack. */
export async function createDatabase(group: string) {
  if (!process.env.APP_DATABASE_URL) {
    throw new Error('Set APP_DATABASE_URL, or run "make test-integration": the role is shared with a running stack');
  }
  const name = `chaincore_test_${group}_${Date.now()}`;
  await asOwner((c) => c.query(`CREATE DATABASE ${name}`));
  return {
    name,
    adminUrl: inDatabase(ADMIN_URL, name),
    appUrl: inDatabase(process.env.APP_DATABASE_URL, name),
    drop: () => asOwner((c) => c.query(`DROP DATABASE ${name} WITH (FORCE)`)),
  };
}

export async function listen(): Promise<{ app: INestApplication; baseUrl: string; api: Api }> {
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  const api: Api = async (path, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers || {}) };
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    const raw = await res.text();
    let data: any = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // keep raw text (e.g. CSV)
    }
    return { status: res.status, data, headers: res.headers };
  };
  return { app, baseUrl, api };
}

export async function startApp(group: string) {
  const database = await createDatabase(group);
  await migrate(database, silent);
  const admin = new Pool({ connectionString: database.adminUrl });
  admin.on('error', () => {}); // dropping the database ends its connections
  const c = await admin.connect();
  await resetToDemoData(c).finally(() => c.release());

  const brokers = process.env.KAFKA_BROKERS || '127.0.0.1:19092';
  process.env.APP_DATABASE_URL = database.appUrl;
  process.env.KAFKA_BROKERS = brokers;
  process.env.KAFKA_TOPIC_PREFIX = `${database.name}.`;
  process.env.KAFKA_GROUP_ID = database.name;
  const started = await listen();
  await waitFor(async () => (await started.api('/health')).data.redpandaConnected);

  return {
    ...started,
    admin,
    adminUrl: database.adminUrl,
    db: started.app.get(RlsDbService),
    async stop() {
      await started.app.close();
      await admin.end();
      await database.drop();
      const kafka = new Kafka({ brokers: brokers.split(','), logLevel: logLevel.NOTHING }).admin();
      await kafka.connect();
      await kafka.deleteTopics({ topics: TOPICS.map((t) => `${database.name}.${t}`) }).catch(() => {});
      await kafka.disconnect();
    },
  };
}

export async function waitFor<T>(fn: () => Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

const DEMO = {
  hq: ['hq@chaincore.dev', 'HqAdmin@2026'],
  partner1: ['saigon@chaincore.dev', 'Partner@2026'],
  partner2: ['hanoi@chaincore.dev', 'Partner@2026'],
  store1: ['sgn01@chaincore.dev', 'Store@2026'],
  store3: ['han01@chaincore.dev', 'Store@2026'],
} as const;

export async function login(api: Api, who: keyof typeof DEMO): Promise<string> {
  const [email, password] = DEMO[who];
  const { status, data } = await api('/v1/auth/login', { method: 'POST', body: { email, password } });
  expect(status).toBe(200);
  return data.token;
}
