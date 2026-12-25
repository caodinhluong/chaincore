import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { RlsDbService } from '../src/db/rls.service';

async function apiReq(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {
    // raw text
  }
  return { status: res.status, data };
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const { status, data } = await apiReq(baseUrl, '/v1/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  expect(status).toBe(200);
  return data.token;
}

describe('Layer 4: ChainCore v2.0 High-Concurrency Race & Pooled-RLS Isolation Stress Suite', () => {
  let app: INestApplication;
  let baseUrl: string;
  let db: RlsDbService;
  let hqToken: string;
  let partner1Token: string;
  let partner2Token: string;
  let store1Token: string;
  let store3Token: string;

  beforeAll(async () => {
    process.env.ADMIN_DATABASE_URL =
      process.env.ADMIN_DATABASE_URL || 'postgresql://chaincore:chaincore_dev@127.0.0.1:5442/chaincore';
    process.env.APP_DATABASE_URL =
      process.env.APP_DATABASE_URL || 'postgresql://chaincore_app:chaincore_rls_pass@127.0.0.1:5442/chaincore';
    process.env.KAFKA_BROKERS = process.env.KAFKA_BROKERS || '127.0.0.1:19092';
    process.env.KAFKA_GROUP_ID = `chaincore-stress-${Date.now()}`;
    process.env.AUTO_SEED = 'true';

    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    const port = typeof addr === 'object' && addr ? addr.port : 8087;
    baseUrl = `http://127.0.0.1:${port}`;

    db = app.get(RlsDbService);
    await db.resetAndReseed();

    hqToken = await login(baseUrl, 'hq@chaincore.dev', 'HqAdmin@2026');
    partner1Token = await login(baseUrl, 'saigon@chaincore.dev', 'Partner@2026');
    partner2Token = await login(baseUrl, 'hanoi@chaincore.dev', 'Partner@2026');
    store1Token = await login(baseUrl, 'sgn01@chaincore.dev', 'Store@2026');
    store3Token = await login(baseUrl, 'han01@chaincore.dev', 'Store@2026');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  }, 30_000);

  it('1. 10-way concurrent royalty settlement storm produces strictly 1 invoice (1×201, 9×409)', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        apiReq(baseUrl, '/v1/stores/2/royalties/settle?period=2026-12', {
          method: 'POST',
          token: partner1Token,
        }),
      ),
    );

    const created = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(9);

    const list = await apiReq(baseUrl, '/v1/royalties', { token: hqToken });
    const store2Invs = list.data.invoices.filter((i: any) => Number(i.store_id) === 2);
    expect(store2Invs).toHaveLength(1);
  });

  it('2. 10-way concurrent invoice payment & 10-way concurrent supply delivery prevent double-payment and double stock credit', async () => {
    // Get the invoice created in stress test 1
    const list = await apiReq(baseUrl, '/v1/royalties', { token: partner1Token });
    const invId = list.data.invoices[0].id;

    // 10 simultaneous pay calls -> strictly 1×200, 9×409
    const payResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        apiReq(baseUrl, `/v1/royalties/${invId}/pay`, { method: 'POST', token: partner1Token }),
      ),
    );
    expect(payResults.filter((r) => r.status === 200)).toHaveLength(1);
    expect(payResults.filter((r) => r.status === 409)).toHaveLength(9);

    // Seeded DISPATCHED supply order #1 (SUP-2026-0001: +5000g ING-PEARL for Store #1, baseline received_qty = 70000)
    const deliverResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        apiReq(baseUrl, '/v1/supply-orders/1/deliver', { method: 'POST', token: store1Token }),
      ),
    );
    expect(deliverResults.filter((r) => r.status === 200)).toHaveLength(1);
    expect(deliverResults.filter((r) => r.status === 409)).toHaveLength(9);

    // Confirm received_qty incremented strictly ONCE: 70000 -> 75000 (never 120000!)
    const bom = await apiReq(baseUrl, '/v1/stores/1/bom-variance?period=2026-12', {
      token: store1Token,
    });
    const pearlAudit = bom.data.audits.find((a: any) => a.ingredientId === 3);
    expect(pearlAudit.receivedQty).toBe(75000);
  });

  it('3. 15-way mixed multi-tenant connection-pool storm exhibits ZERO cross-tenant leaks across shared pg.Pool', async () => {
    const tasks = [
      { token: hqToken, expectedCodes: ['STR-SGN-01', 'STR-SGN-02', 'STR-HAN-01'] },
      { token: partner1Token, expectedCodes: ['STR-SGN-01', 'STR-SGN-02'] },
      { token: partner2Token, expectedCodes: ['STR-HAN-01'] },
      { token: store1Token, expectedCodes: ['STR-SGN-01'] },
      { token: store3Token, expectedCodes: ['STR-HAN-01'] },
    ];

    // 3 waves × 5 distinct tenant identities = 15 simultaneous requests sharing appPool
    const storm = Array.from({ length: 15 }, (_, idx) => {
      const t = tasks[idx % tasks.length];
      return apiReq(baseUrl, '/v1/stores', { token: t.token }).then((res) => ({
        status: res.status,
        dbUser: res.data.rlsProof?.db_user,
        codes: (res.data.stores || []).map((s: any) => s.code),
        expectedCodes: t.expectedCodes,
      }));
    });

    const outcomes = await Promise.all(storm);
    for (const o of outcomes) {
      expect(o.status).toBe(200);
      expect(o.dbUser).toBe('chaincore_app');
      expect(o.codes).toEqual(o.expectedCodes);
    }
  });
});
