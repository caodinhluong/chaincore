import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { expect } from 'vitest';
import { AppModule } from '../src/app.module';
import { RlsDbService } from '../src/db/rls.service';
import { currentPeriod, previousPeriod } from '../src/engines/period.engine';

/** The demo data covers the running month and the finished one before it. Only the latter can be settled. */
export const OPEN = currentPeriod();
export const ENDED = previousPeriod(OPEN);

export type Api = <T = any>(
  path: string,
  opts?: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; data: T; headers: Headers }>;

export async function startApp(group: string): Promise<{ app: INestApplication; baseUrl: string; db: RlsDbService; api: Api }> {
  process.env.ADMIN_DATABASE_URL ||= 'postgresql://chaincore:chaincore_dev@127.0.0.1:5442/chaincore';
  process.env.APP_DATABASE_URL ||= 'postgresql://chaincore_app:chaincore_rls_pass@127.0.0.1:5442/chaincore';
  process.env.KAFKA_BROKERS ||= '127.0.0.1:19092';
  process.env.KAFKA_GROUP_ID = `chaincore-${group}-${Date.now()}`;
  process.env.AUTO_SEED = 'true';

  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  const db = app.get(RlsDbService);
  await db.resetAndReseed();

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
  return { app, baseUrl, db, api };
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
