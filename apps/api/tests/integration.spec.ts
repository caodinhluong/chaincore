import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { RlsDbService } from '../src/db/rls.service';

async function apiJson<T = any>(
  baseUrl: string,
  path: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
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
    // keep raw text (e.g. CSV)
  }
  return { status: res.status, data };
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const { status, data } = await apiJson<{ token: string }>(baseUrl, '/v1/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  expect(status).toBe(200);
  return data.token;
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs = 10_000, intervalMs = 250): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Layer 3: ChainCore v2.0 Real PostgreSQL 16 FORCE RLS + Redpanda/Kafka Integration', () => {
  let app: INestApplication;
  let baseUrl: string;
  let db: RlsDbService;
  let hqToken: string;
  let partner1Token: string;
  let partner2Token: string;
  let store1Token: string;

  beforeAll(async () => {
    process.env.ADMIN_DATABASE_URL =
      process.env.ADMIN_DATABASE_URL || 'postgresql://chaincore:chaincore_dev@127.0.0.1:5442/chaincore';
    process.env.APP_DATABASE_URL =
      process.env.APP_DATABASE_URL || 'postgresql://chaincore_app:chaincore_rls_pass@127.0.0.1:5442/chaincore';
    process.env.KAFKA_BROKERS = process.env.KAFKA_BROKERS || '127.0.0.1:19092';
    process.env.KAFKA_GROUP_ID = `chaincore-int-${Date.now()}`;
    process.env.AUTO_SEED = 'true';

    app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    const port = typeof addr === 'object' && addr ? addr.port : 8087;
    baseUrl = `http://127.0.0.1:${port}`;

    db = app.get(RlsDbService);
    await db.resetAndReseed();

    // Give Redpanda consumer group brief settle time
    await new Promise((r) => setTimeout(r, 800));

    hqToken = await login(baseUrl, 'hq@chaincore.dev', 'HqAdmin@2026');
    partner1Token = await login(baseUrl, 'saigon@chaincore.dev', 'Partner@2026');
    partner2Token = await login(baseUrl, 'hanoi@chaincore.dev', 'Partner@2026');
    store1Token = await login(baseUrl, 'sgn01@chaincore.dev', 'Store@2026');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  }, 30_000);

  it('1. verifies PostgreSQL 16 FORCE RLS policies (7 tables), NOSUPERUSER app role, Redpanda connection & JWT auth', async () => {
    const health = await apiJson(baseUrl, '/health');
    expect(health.status).toBe(200);
    expect(health.data.rlsPoliciesActive).toBe(7);
    expect(health.data.appRole).toBe('chaincore_app');
    expect(health.data.appRoleIsSuperuser).toBe(false);
    expect(health.data.appRoleBypassRls).toBe(false);
    expect(health.data.redpandaConnected).toBe(true);
    expect(health.data.storesCount).toBe(3);

    // Unauthenticated request rejected even with spoofed X-Tenant-Role: HQ header!
    const spoof = await apiJson(baseUrl, '/v1/stores', {
      headers: { 'X-Tenant-Role': 'HQ' },
    });
    expect(spoof.status).toBe(401);

    // 3-tier hierarchy via real PostgreSQL FORCE RLS (zero WHERE clauses)
    const hqStores = await apiJson(baseUrl, '/v1/stores', { token: hqToken });
    expect(hqStores.data.rlsProof.db_user).toBe('chaincore_app');
    expect(hqStores.data.stores).toHaveLength(3);

    const p1Stores = await apiJson(baseUrl, '/v1/stores', { token: partner1Token });
    expect(p1Stores.data.stores.map((s: any) => s.code)).toEqual(['STR-SGN-01', 'STR-SGN-02']);

    const p2Stores = await apiJson(baseUrl, '/v1/stores', { token: partner2Token });
    expect(p2Stores.data.stores.map((s: any) => s.code)).toEqual(['STR-HAN-01']);

    const s1Stores = await apiJson(baseUrl, '/v1/stores', { token: store1Token });
    expect(s1Stores.data.stores.map((s: any) => s.code)).toEqual(['STR-SGN-01']);
  });

  it('2. blocks cross-tenant writes at PostgreSQL kernel level (SQLSTATE 42501 -> 403 Forbidden)', async () => {
    // Store #1 attempts cross-tenant POS sale into Store #3 (Partner 2)
    const crossPos = await apiJson(baseUrl, '/v1/pos-sales', {
      method: 'POST',
      token: store1Token,
      body: { partnerId: 2, storeId: 3, menuItemId: 1, qtySold: 10 },
    });
    expect(crossPos.status).toBe(403);
    expect(JSON.stringify(crossPos.data)).toContain('42501');

    // Store #1 attempts cross-tenant audit update into Store #3
    const crossAudit = await apiJson(baseUrl, '/v1/stores/3/inventory-audits', {
      method: 'PUT',
      token: store1Token,
      body: { partnerId: 2, ingredientId: 3, openingQty: 100, receivedQty: 100, closingQty: 50 },
    });
    expect(crossAudit.status).toBe(403);
    expect(JSON.stringify(crossAudit.data)).toContain('42501');

    // Store #1 attempts cross-tenant Central Kitchen supply order for Store #3
    const crossSupply = await apiJson(baseUrl, '/v1/supply-orders', {
      method: 'POST',
      token: store1Token,
      body: { partnerId: 2, storeId: 3, items: [{ ingredientId: 3, qtyOrdered: 1000 }] },
    });
    expect(crossSupply.status).toBe(403);
    expect(JSON.stringify(crossSupply.data)).toContain('42501');

    // Partner #1 cannot read Store #3 BOM variance (hidden by RLS -> 404)
    const crossRead = await apiJson(baseUrl, '/v1/stores/3/bom-variance', { token: partner1Token });
    expect(crossRead.status).toBe(404);
  });

  it('3. verifies BOM shrinkage remediation unlocking 1.5% rebate, royalty lifecycle (settle -> dispute -> pay), & CSV exports', async () => {
    // Store #1 starts non-compliant (+14.5% Boba Pearl shrinkage -> rebate = 0)
    const beforeBom = await apiJson(baseUrl, '/v1/stores/1/bom-variance?period=2026-12', {
      token: store1Token,
    });
    expect(beforeBom.status).toBe(200);
    expect(beforeBom.data.explosion.brandCompliant).toBe(false);
    expect(beforeBom.data.royaltyPreview.complianceRebateVnd).toBe(0);

    // Remediate Store #1 Boba Pearl physical closing count so actual = 73,440g (+2.0% vs 72,000g)
    // opening 25000 + received 70000 - closing 21560 = 73440 (+2.0%)
    const updAudit = await apiJson(baseUrl, '/v1/stores/1/inventory-audits', {
      method: 'PUT',
      token: store1Token,
      body: { ingredientId: 3, openingQty: 25000, receivedQty: 70000, closingQty: 21560 },
    });
    expect(updAudit.status).toBe(200);
    expect(updAudit.data.analysis.explosion.brandCompliant).toBe(true);
    expect(updAudit.data.analysis.royaltyPreview.complianceRebateVnd).toBeGreaterThan(0);

    // Store role forbidden from settling royalties
    const storeSettle = await apiJson(baseUrl, '/v1/stores/1/royalties/settle?period=2026-12', {
      method: 'POST',
      token: store1Token,
    });
    expect(storeSettle.status).toBe(403);

    // Partner #1 settles Store #1 royalty -> 201 Created, brand_compliant = true
    const settled = await apiJson(baseUrl, '/v1/stores/1/royalties/settle?period=2026-12', {
      method: 'POST',
      token: partner1Token,
    });
    expect(settled.status).toBe(201);
    expect(settled.data.eventTransport).toBe('redpanda');
    expect(settled.data.invoice.status).toBe('ISSUED');
    expect(settled.data.invoice.brand_compliant).toBe(true);
    const invId = settled.data.invoice.id;

    // Duplicate settle for same store & period blocked with 409
    const dupSettle = await apiJson(baseUrl, '/v1/stores/1/royalties/settle?period=2026-12', {
      method: 'POST',
      token: hqToken,
    });
    expect(dupSettle.status).toBe(409);

    // Partner #2 CANNOT see Partner #1's royalty invoice (PostgreSQL FORCE RLS)
    const p2Royalties = await apiJson(baseUrl, '/v1/royalties', { token: partner2Token });
    expect(p2Royalties.data.invoices).toHaveLength(0);

    // Store #1 disputes invoice -> Partner #1 resolves & marks PAID
    const disputed = await apiJson(baseUrl, `/v1/royalties/${invId}/dispute`, {
      method: 'POST',
      token: store1Token,
      body: { reason: 'Confirming promo voucher deduction' },
    });
    expect(disputed.status).toBe(200);
    expect(disputed.data.invoice.status).toBe('DISPUTED');

    const paid = await apiJson(baseUrl, `/v1/royalties/${invId}/pay`, {
      method: 'POST',
      token: partner1Token,
    });
    expect(paid.status).toBe(200);
    expect(paid.data.invoice.status).toBe('PAID');

    // RFC 4180 CSV exports scoped by RLS
    const royCsv = await apiJson<string>(baseUrl, '/v1/royalties/export.csv', { token: partner1Token });
    expect(royCsv.status).toBe(200);
    expect(royCsv.data).toContain('ROY-STR-SGN-01-2026-12');
    expect(royCsv.data).toContain('PAID');

    const bomCsv = await apiJson<string>(baseUrl, '/v1/stores/1/bom-variance/export.csv', {
      token: store1Token,
    });
    expect(bomCsv.status).toBe(200);
    expect(bomCsv.data).toContain('ING-PEARL');
  });

  it('4. executes Central Kitchen supply order lifecycle -> received_qty atomic increment & verifies real Redpanda + RLS-scoped SSE', async () => {
    // Subscribe to Live SSE as Store #1 AND as Partner #2 (Partner #2 must NOT receive Store #1 events!)
    const s1Ctrl = new AbortController();
    const p2Ctrl = new AbortController();
    const s1Res = await fetch(`${baseUrl}/v1/events/stream?token=${encodeURIComponent(store1Token)}`, {
      signal: s1Ctrl.signal,
    });
    const p2Res = await fetch(`${baseUrl}/v1/events/stream?token=${encodeURIComponent(partner2Token)}`, {
      signal: p2Ctrl.signal,
    });
    expect(s1Res.status).toBe(200);
    expect(p2Res.status).toBe(200);

    const s1Chunks: string[] = [];
    const p2Chunks: string[] = [];
    const pump = async (reader: ReadableStreamDefaultReader<Uint8Array>, out: string[]) => {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          out.push(dec.decode(value, { stream: true }));
        }
      } catch {
        // aborted on cleanup
      }
    };
    const s1Reader = s1Res.body!.getReader();
    const p2Reader = p2Res.body!.getReader();
    const p1 = pump(s1Reader, s1Chunks);
    const p2 = pump(p2Reader, p2Chunks);

    try {
      // Create new supply order for Store #1 (1000g ING-TEA)
      const created = await apiJson(baseUrl, '/v1/supply-orders', {
        method: 'POST',
        token: store1Token,
        body: { storeId: 1, items: [{ ingredientId: 1, qtyOrdered: 1000 }], notes: 'Urgent Oolong restock' },
      });
      expect(created.status).toBe(201);
      const orderId = created.data.order.id;

      // Store #1 cannot dispatch its own order (HQ only)
      const badDispatch = await apiJson(baseUrl, `/v1/supply-orders/${orderId}/dispatch`, {
        method: 'POST',
        token: store1Token,
      });
      expect(badDispatch.status).toBe(403);

      // HQ dispatches -> Store #1 delivers -> received_qty for ING-TEA increases 30000 -> 31000
      const dispatched = await apiJson(baseUrl, `/v1/supply-orders/${orderId}/dispatch`, {
        method: 'POST',
        token: hqToken,
      });
      expect(dispatched.status).toBe(200);
      expect(dispatched.data.order.status).toBe('DISPATCHED');

      const delivered = await apiJson(baseUrl, `/v1/supply-orders/${orderId}/deliver`, {
        method: 'POST',
        token: store1Token,
      });
      expect(delivered.status).toBe(200);
      expect(delivered.data.eventTransport).toBe('redpanda');
      expect(delivered.data.order.status).toBe('DELIVERED');

      // Verify inventory_audits received_qty incremented atomically (30000 -> 31000)
      const bomAfter = await apiJson(baseUrl, '/v1/stores/1/bom-variance?period=2026-12', {
        token: store1Token,
      });
      const teaAudit = bomAfter.data.audits.find((a: any) => a.ingredientId === 1);
      expect(teaAudit.receivedQty).toBe(31000);

      // Wait for Redpanda consumer to persist event into RLS-scoped stream_events_log & push SSE to Store #1
      const store1Event = await waitFor(async () => {
        const ev = await apiJson(baseUrl, '/v1/events', { token: store1Token });
        return ev.data.events.find(
          (e: any) => e.topic === 'chaincore.supply.delivered' && e.transport === 'redpanda',
        );
      });
      expect(store1Event.store_id).toBe(1);

      // Verify Store #1 received SSE event, while Partner #2 received ZERO Store #1 events!
      await waitFor(async () =>
        s1Chunks.join('').includes('chaincore.supply.delivered') ? true : null,
      );
      expect(p2Chunks.join('')).not.toContain('chaincore.supply.delivered');

      // Partner #2's /v1/events also isolated at PostgreSQL FORCE RLS layer (sees zero Store #1 events)
      const p2Events = await apiJson(baseUrl, '/v1/events', { token: partner2Token });
      expect(p2Events.data.events.every((e: any) => e.partner_id === 2)).toBe(true);
    } finally {
      s1Ctrl.abort();
      p2Ctrl.abort();
      await Promise.allSettled([p1, p2]);
    }
  });
});
