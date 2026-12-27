import type { INestApplication } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RlsDbService } from '../src/db/rls.service';
import { type Api, ENDED, login, OPEN, startApp } from './support';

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
  let api: Api;
  let hqToken: string;
  let partner1Token: string;
  let partner2Token: string;
  let store1Token: string;

  beforeAll(async () => {
    ({ app, baseUrl, db, api } = await startApp('int'));

    // Give Redpanda consumer group brief settle time
    await new Promise((r) => setTimeout(r, 800));

    hqToken = await login(api, 'hq');
    partner1Token = await login(api, 'partner1');
    partner2Token = await login(api, 'partner2');
    store1Token = await login(api, 'store1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
  }, 30_000);

  it('1. verifies PostgreSQL 16 FORCE RLS policies (7 tables), NOSUPERUSER app role, Redpanda connection & JWT auth', async () => {
    const health = await api('/health');
    expect(health.status).toBe(200);
    expect(health.data.rlsPoliciesActive).toBe(7);
    expect(health.data.appRole).toBe('chaincore_app');
    expect(health.data.appRoleIsSuperuser).toBe(false);
    expect(health.data.appRoleBypassRls).toBe(false);
    expect(health.data.redpandaConnected).toBe(true);
    expect(health.data.storesCount).toBe(3);

    // Unauthenticated request rejected even with spoofed X-Tenant-Role: HQ header!
    const spoof = await api('/v1/stores', {
      headers: { 'X-Tenant-Role': 'HQ' },
    });
    expect(spoof.status).toBe(401);

    // 3-tier hierarchy via real PostgreSQL FORCE RLS (zero WHERE clauses)
    const hqStores = await api('/v1/stores', { token: hqToken });
    expect(hqStores.data.rlsProof.db_user).toBe('chaincore_app');
    expect(hqStores.data.stores).toHaveLength(3);

    const p1Stores = await api('/v1/stores', { token: partner1Token });
    expect(p1Stores.data.stores.map((s: any) => s.code)).toEqual(['STR-SGN-01', 'STR-SGN-02']);

    const p2Stores = await api('/v1/stores', { token: partner2Token });
    expect(p2Stores.data.stores.map((s: any) => s.code)).toEqual(['STR-HAN-01']);

    const s1Stores = await api('/v1/stores', { token: store1Token });
    expect(s1Stores.data.stores.map((s: any) => s.code)).toEqual(['STR-SGN-01']);
  });

  it('2. blocks cross-tenant writes: hidden stores answer 404, and PostgreSQL itself refuses the rows', async () => {
    const sales = async () => (await db.adminPool.query('SELECT COUNT(*)::int AS n FROM pos_sales')).rows[0].n;
    const before = await sales();
    for (const token of [store1Token, partner1Token]) {
      const attempts = [
        await api('/v1/pos-sales', { method: 'POST', token, body: { storeId: 3, menuItemId: 1, qtySold: 10 } }),
        await api('/v1/stores/3/inventory-audits', {
          method: 'PUT',
          token,
          body: { ingredientId: 3, openingQty: 100, closingQty: 50 },
        }),
        await api('/v1/supply-orders', {
          method: 'POST',
          token,
          body: { storeId: 3, items: [{ ingredientId: 3, qtyOrdered: 1000 }] },
        }),
        await api('/v1/stores/3/bom-variance', { token }),
      ];
      expect(attempts.map((a) => a.status)).toEqual([404, 404, 404, 404]);
      expect(attempts[0].data.message).toContain('hidden by PostgreSQL RLS');
    }
    expect(await sales()).toBe(before);

    // The same without the API's own checks, straight through the runtime role.
    const insert = (role: 'PARTNER' | 'STORE', partnerId: number, storeId: number) =>
      db
        .withTenant({ role, partnerId: 1, storeId: role === 'STORE' ? 1 : null }, (c) =>
          c.query(
            `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd)
             VALUES ($1, $2, $3, 1, 1, 62000)`,
            [partnerId, storeId, OPEN],
          ),
        )
        .then(() => 'written', (err) => err.code);
    expect(await insert('STORE', 2, 3)).toBe('42501'); // another store
    expect(await insert('PARTNER', 2, 3)).toBe('42501'); // another partner
    expect(await insert('PARTNER', 1, 3)).toBe('23503'); // another partner's store under the own name
    expect(await insert('STORE', 2, 1)).toBe('23503'); // the own store under another partner's name
    expect(await sales()).toBe(before);
  });

  it('3. verifies BOM shrinkage remediation unlocking 1.5% rebate, royalty lifecycle (settle -> dispute -> pay), & CSV exports', async () => {
    // Store #1 starts non-compliant (+14.5% Boba Pearl shrinkage -> rebate = 0)
    const beforeBom = await api(`/v1/stores/1/bom-variance?period=${ENDED}`, {
      token: store1Token,
    });
    expect(beforeBom.status).toBe(200);
    expect(beforeBom.data.explosion.brandCompliant).toBe(false);
    expect(beforeBom.data.royaltyPreview.complianceRebateVnd).toBe(0);

    // Remediate Store #1 Boba Pearl physical closing count so actual = 73,440g (+2.0% vs 72,000g)
    // opening 25000 + received 70000 - closing 21560 = 73440 (+2.0%)
    const updAudit = await api('/v1/stores/1/inventory-audits', {
      method: 'PUT',
      token: store1Token,
      body: { periodYm: ENDED, ingredientId: 3, openingQty: 25000, closingQty: 21560 },
    });
    expect(updAudit.status).toBe(200);
    expect(updAudit.data.analysis.explosion.brandCompliant).toBe(true);
    expect(updAudit.data.analysis.royaltyPreview.complianceRebateVnd).toBeGreaterThan(0);

    // Store role forbidden from settling royalties
    const storeSettle = await api(`/v1/stores/1/royalties/settle?period=${ENDED}`, {
      method: 'POST',
      token: store1Token,
    });
    expect(storeSettle.status).toBe(403);

    // Partner #1 settles Store #1 royalty -> 201 Created, brand_compliant = true
    const settled = await api(`/v1/stores/1/royalties/settle?period=${ENDED}`, {
      method: 'POST',
      token: partner1Token,
    });
    expect(settled.status).toBe(201);
    expect(settled.data.eventTransport).toBe('redpanda');
    expect(settled.data.invoice.status).toBe('ISSUED');
    expect(settled.data.invoice.brand_compliant).toBe(true);
    const invId = settled.data.invoice.id;

    // Duplicate settle for same store & period blocked with 409
    const dupSettle = await api(`/v1/stores/1/royalties/settle?period=${ENDED}`, {
      method: 'POST',
      token: hqToken,
    });
    expect(dupSettle.status).toBe(409);

    // Partner #2 CANNOT see Partner #1's royalty invoice (PostgreSQL FORCE RLS)
    const p2Royalties = await api('/v1/royalties', { token: partner2Token });
    expect(p2Royalties.data.invoices).toHaveLength(0);

    // Store #1 disputes invoice -> HQ confirms the payment; the one who owes the money cannot
    const disputed = await api(`/v1/royalties/${invId}/dispute`, {
      method: 'POST',
      token: store1Token,
      body: { reason: 'Confirming promo voucher deduction' },
    });
    expect(disputed.status).toBe(200);
    expect(disputed.data.invoice.status).toBe('DISPUTED');

    const selfPaid = await api(`/v1/royalties/${invId}/pay`, { method: 'POST', token: partner1Token });
    expect(selfPaid.status).toBe(403);
    const paid = await api(`/v1/royalties/${invId}/pay`, { method: 'POST', token: hqToken });
    expect(paid.status).toBe(200);
    expect(paid.data.invoice.status).toBe('PAID');
    expect(paid.data.invoice.dispute_reason).toBe('Confirming promo voucher deduction');

    // RFC 4180 CSV exports scoped by RLS
    const royCsv = await api<string>('/v1/royalties/export.csv', { token: partner1Token });
    expect(royCsv.status).toBe(200);
    expect(royCsv.data).toContain(`ROY-STR-SGN-01-${ENDED}`);
    expect(royCsv.data).toContain('PAID');

    const bomCsv = await api<string>('/v1/stores/1/bom-variance/export.csv', {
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
      const created = await api('/v1/supply-orders', {
        method: 'POST',
        token: store1Token,
        body: { storeId: 1, items: [{ ingredientId: 1, qtyOrdered: 1000 }], notes: 'Urgent Oolong restock' },
      });
      expect(created.status).toBe(201);
      const orderId = created.data.order.id;

      // Store #1 cannot dispatch its own order (HQ only)
      const badDispatch = await api(`/v1/supply-orders/${orderId}/dispatch`, {
        method: 'POST',
        token: store1Token,
      });
      expect(badDispatch.status).toBe(403);

      // HQ dispatches -> Store #1 delivers -> received_qty for ING-TEA increases 30000 -> 31000
      const dispatched = await api(`/v1/supply-orders/${orderId}/dispatch`, {
        method: 'POST',
        token: hqToken,
      });
      expect(dispatched.status).toBe(200);
      expect(dispatched.data.order.status).toBe('DISPATCHED');

      const delivered = await api(`/v1/supply-orders/${orderId}/deliver`, {
        method: 'POST',
        token: store1Token,
      });
      expect(delivered.status).toBe(200);
      expect(delivered.data.eventTransport).toBe('redpanda');
      expect(delivered.data.order.status).toBe('DELIVERED');

      // Verify inventory_audits received_qty incremented atomically (30000 -> 31000)
      const bomAfter = await api(`/v1/stores/1/bom-variance?period=${OPEN}`, {
        token: store1Token,
      });
      const teaAudit = bomAfter.data.audits.find((a: any) => a.ingredientId === 1);
      expect(teaAudit.receivedQty).toBe(31000);

      // Wait for Redpanda consumer to persist event into RLS-scoped stream_events_log & push SSE to Store #1
      const store1Event = await waitFor(async () => {
        const ev = await api('/v1/events', { token: store1Token });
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
      const p2Events = await api('/v1/events', { token: partner2Token });
      expect(p2Events.data.events.every((e: any) => e.partner_id === 2)).toBe(true);
    } finally {
      s1Ctrl.abort();
      p2Ctrl.abort();
      await Promise.allSettled([p1, p2]);
    }
  });
});
