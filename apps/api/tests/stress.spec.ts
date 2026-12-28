import { today } from '../src/engines/period.engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Api, ENDED, login, OPEN, startApp } from './support';

describe('Layer 4: ChainCore v2.0 High-Concurrency Race & Pooled-RLS Isolation Stress Suite', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let hqToken: string;
  let partner1Token: string;
  let partner2Token: string;
  let store1Token: string;
  let store3Token: string;

  beforeAll(async () => {
    ctx = await startApp('stress');
    ({ api } = ctx);
    hqToken = await login(api, 'hq');
    partner1Token = await login(api, 'partner1');
    partner2Token = await login(api, 'partner2');
    store1Token = await login(api, 'store1');
    store3Token = await login(api, 'store3');
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('1. 10-way concurrent royalty settlement storm produces strictly 1 invoice (1×201, 9×409)', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/v1/stores/2/royalties/settle?period=${ENDED}`, {
          method: 'POST',
          token: partner1Token,
        }),
      ),
    );

    const created = results.filter((r) => r.status === 201);
    const conflicts = results.filter((r) => r.status === 409);
    expect(created).toHaveLength(1);
    expect(conflicts).toHaveLength(9);

    const list = await api('/v1/royalties', { token: hqToken });
    const store2Invs = list.data.invoices.filter((i: any) => Number(i.store_id) === 2);
    expect(store2Invs).toHaveLength(1);
  });

  it('2. 10-way concurrent invoice payment & 10-way concurrent supply delivery prevent double-payment and double stock credit', async () => {
    // Get the invoice created in stress test 1
    const list = await api('/v1/royalties', { token: partner1Token });
    const { id: invId, total_due_vnd, last_entry_id } = list.data.invoices[0];
    // Half of it: the amount still open would allow a second one, so only the check of the last entry stops it.
    const body = { amountVnd: Math.floor(Number(total_due_vnd) / 2), lastEntryId: last_entry_id, method: 'BANK', reference: 'FT1', paidOn: today() };

    // 10 simultaneous pay calls -> strictly 1×201, 9×409
    const payResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/v1/royalties/${invId}/payments`, { method: 'POST', token: hqToken, body }),
      ),
    );
    expect(payResults.filter((r) => r.status === 201)).toHaveLength(1);
    expect(payResults.filter((r) => r.status === 409)).toHaveLength(9);

    // Seeded DISPATCHED supply order #1 (SUP-2026-0001: +5000g ING-PEARL for Store #1, baseline received_qty = 70000)
    const deliverResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        api('/v1/supply-orders/1/deliver', { method: 'POST', token: store1Token }),
      ),
    );
    expect(deliverResults.filter((r) => r.status === 200)).toHaveLength(1);
    expect(deliverResults.filter((r) => r.status === 409)).toHaveLength(9);

    // Confirm received_qty incremented strictly ONCE: 70000 -> 75000 (never 120000!)
    const bom = await api(`/v1/stores/1/bom-variance?period=${OPEN}`, {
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
      return api('/v1/stores', { token: t.token }).then((res) => ({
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

  it('4. a sale racing with the settlement is either part of the invoice or refused, never lost', async () => {
    const sales = Array.from({ length: 12 }, () =>
      api('/v1/pos-sales', {
        method: 'POST',
        token: store3Token,
        body: { storeId: 3, periodYm: ENDED, menuItemId: 1, qtySold: 1 },
      }),
    );
    const settled = await api(`/v1/stores/3/royalties/settle?period=${ENDED}`, { method: 'POST', token: hqToken });
    const statuses = (await Promise.all(sales)).map((r) => r.status);
    expect(settled.status).toBe(201);
    expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);

    const accepted = statuses.filter((s) => s === 201).length;
    expect(Number(settled.data.invoice.gross_sales_vnd)).toBe(171_400_000 + accepted * 62_000);
    const now = await api(`/v1/stores/3/bom-variance?period=${ENDED}`, { token: hqToken });
    expect(now.data.royaltyPreview.grossSalesVnd).toBe(Number(settled.data.invoice.gross_sales_vnd));
  });
});
