import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Api, ENDED, login, OPEN, startApp } from './support';

describe('Supply orders and what ingredients allow', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let hq: string;
  let partner1: string;
  let partner2: string;
  let store1: string;

  const post = (token: string, url: string, body?: unknown) => api(url, { method: 'POST', token, body });
  const ingredient = (id: number, body: unknown, token = hq) =>
    api(`/v1/admin/ingredients/${id}`, { method: 'PATCH', token, body });
  const order = async (items: object[], token = store1) =>
    (await post(token, '/v1/supply-orders', { storeId: 1, items })).data.order.id as number;
  const step = (id: number, name: string, token = hq, body?: unknown) => post(token, `/v1/supply-orders/${id}/${name}`, body);
  const cancel = (id: number, token: string, reason: unknown = 'Ordered twice') => step(id, 'cancel', token, { reason });
  const listed = async (id: number) =>
    (await api('/v1/supply-orders', { token: hq })).data.orders.find((o: any) => o.id === id);
  const stock = async (ingredientId: number) =>
    (await api(`/v1/stores/1/bom-variance?period=${OPEN}`, { token: hq })).data.audits.find((a: any) => a.ingredientId === ingredientId)
      .receivedQty;

  beforeAll(async () => {
    ctx = await startApp('supply');
    ({ api } = ctx);
    hq = await login(api, 'hq');
    partner1 = await login(api, 'partner1');
    partner2 = await login(api, 'partner2');
    store1 = await login(api, 'store1');
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('lets a store cancel until the kitchen has sent the order, and HQ also afterwards', async () => {
    const line = [{ ingredientId: 1, qtyOrdered: 500 }];
    const before = await stock(1);
    const first = await order(line);
    expect((await cancel(first, partner2)).status).toBe(404);
    expect((await cancel(first, store1, 'x')).status).toBe(400);
    const cancelled = await cancel(first, store1);
    expect(cancelled.data.order).toMatchObject({
      status: 'CANCELLED',
      cancelled_by: 'sgn01@chaincore.dev',
      cancel_reason: 'Ordered twice',
    });
    for (const again of ['dispatch', 'deliver']) expect((await step(first, again)).status).toBe(409);
    expect((await cancel(first, hq)).status).toBe(409);

    const second = await order(line);
    expect((await step(second, 'dispatch')).status).toBe(200);
    const late = await cancel(second, partner1);
    expect(late.status).toBe(409);
    expect(late.data.message).toContain('on its way');
    // HQ decided about an order that was still in the kitchen.
    expect((await step(second, 'cancel', hq, { reason: 'Ordered twice', status: 'PENDING' })).status).toBe(409);
    expect((await step(second, 'cancel', hq, { reason: 'The van broke down', status: 'DISPATCHED' })).status).toBe(200);
    expect((await step(second, 'deliver', store1)).status).toBe(409);
    expect(await stock(1)).toBe(before);
  });

  it('books what has arrived, and asks why something is missing', async () => {
    const id = await order([
      { ingredientId: 1, qtyOrdered: 1_000 },
      { ingredientId: 2, qtyOrdered: 800 },
      { ingredientId: 3, qtyOrdered: 500 },
    ]);
    await step(id, 'dispatch');
    const before = await Promise.all([1, 2, 3].map(stock));
    const deliver = (quantities: Array<[number, number]>, note?: string) =>
      step(id, 'deliver', store1, { note, items: quantities.map(([ingredientId, qtyReceived]) => ({ ingredientId, qtyReceived })) });

    const wrong: Array<Array<[number, number]>> = [
      [],
      [[1, 1_000], [2, 800]], // one line forgotten
      [[1, 1_000], [2, 800], [2, 800]],
      [[1, 1_000], [2, 800], [4, 500]],
      [[1, 1_001], [2, 800], [3, 500]], // more than ordered
      [[1, -1], [2, 800], [3, 500]],
      [[1, 0], [2, 0], [3, 0]],
    ];
    for (const [i, lines] of wrong.entries()) expect((await deliver(lines, 'Short')).status, `case ${i}`).toBe(400);
    const short: Array<[number, number]> = [[3, 500], [1, 800.5], [2, 0]];
    expect((await deliver(short)).status).toBe(400);
    expect(await Promise.all([1, 2, 3].map(stock))).toEqual(before);

    const done = await deliver(short, 'One bag was torn');
    expect(done.status).toBe(200);
    expect(done.data.creditedLines).toBe(2);
    expect(await Promise.all([1, 2, 3].map(stock))).toEqual([before[0] + 800.5, before[1], before[2] + 500]);
    const shown = await listed(id);
    expect(shown).toMatchObject({ status: 'DELIVERED', received_by: 'sgn01@chaincore.dev', delivery_note: 'One bag was torn' });
    expect(shown.items.map((i: any) => i.qty_received)).toEqual([800.5, 0, 500]);
    expect(Number(shown.items[0].received_vnd)).toBe(Math.round(800.5 * shown.items[0].unit_cost_vnd));
    expect((await cancel(id, hq)).status).toBe(409);
  });

  it('settles a month only after HQ has checked what was missing, and lets HQ correct a delivery', async () => {
    const id = await order([
      { ingredientId: 1, qtyOrdered: 1_000 },
      { ingredientId: 3, qtyOrdered: 10_000 },
    ]);
    await step(id, 'dispatch');
    const check = async (tea: number, pearls: number, note?: string, token = hq, more = {}) =>
      step(id, 'check', token, {
        note,
        checkedAt: (await listed(id)).checked_at,
        items: [{ ingredientId: 1, qtyReceived: tea }, { ingredientId: 3, qtyReceived: pearls }],
        ...more,
      });
    expect((await check(1_000, 10_000)).status).toBe(409);
    const before = await Promise.all([1, 3].map(stock));
    // The store hides 7,000 g of pearls that it cannot account for.
    const items = [{ ingredientId: 1, qtyReceived: 1_000 }, { ingredientId: 3, qtyReceived: 3_000 }];
    expect((await step(id, 'deliver', store1, { items, note: 'One pallet was missing' })).status).toBe(200);
    // As if that had been in the month that is over now.
    const move = (from: string, to: string) =>
      ctx.admin.query(`UPDATE supply_orders SET period_ym = $2 WHERE id = $1 AND period_ym = $3`, [id, to, from]);
    await move(OPEN, ENDED);
    const settle = () => post(partner1, `/v1/stores/1/royalties/settle?period=${ENDED}`);
    const refused = await settle();
    expect(refused.status).toBe(409);
    expect(refused.data.message).toContain((await listed(id)).order_code);
    await move(ENDED, OPEN);

    expect((await check(1_000, 10_000, 'x', partner1)).status).toBe(403);
    expect((await check(1_000, 10_000)).status).toBe(400);
    expect((await check(1_000, 10_000, 'Signed note', hq, { checkedAt: undefined })).status).toBe(400);
    const twice = [1, 2].map(() => check(1_000, 10_000, 'The driver has a signed note'));
    expect((await Promise.all(twice)).map((r) => r.status).sort()).toEqual([200, 409]);
    // A form from before that check would hide the pearls again.
    expect((await check(900, 3_000, 'Less tea', hq, { checkedAt: null })).status).toBe(409);
    // Confirming it once more keeps the reason.
    expect((await check(1_000, 10_000)).data.order.check_note).toBe('The driver has a signed note');
    expect(await Promise.all([1, 3].map(stock))).toEqual([before[0] + 1_000, before[1] + 10_000]);
    const shown = await listed(id);
    expect(shown).toMatchObject({ checked_by: 'hq@chaincore.dev', check_note: 'The driver has a signed note' });
    expect(shown.items.map((i: any) => [i.qty_received, i.qty_checked])).toEqual([[1_000, 1_000], [3_000, 10_000]]);
    // Down to nothing and up again: HQ can correct itself too.
    expect((await check(0, 0, 'Wrong store')).status).toBe(200);
    expect(await Promise.all([1, 3].map(stock))).toEqual(before);
    expect((await check(1_000, 9_999.5, 'It was the right one')).status).toBe(200);
    expect(await Promise.all([1, 3].map(stock))).toEqual([before[0] + 1_000, before[1] + 9_999.5]);

    // A count of the first release could overwrite what had arrived. Nothing is taken from a stock that does not have it.
    const lose = (qty: number) =>
      ctx.admin.query(`UPDATE inventory_audits SET received_qty = received_qty + $2 WHERE store_id = 1 AND period_ym = $1 AND ingredient_id = 3`, [OPEN, qty]);
    const kept = (await stock(3)) - 1;
    await lose(-kept);
    expect((await check(1_000, 0, 'Nothing came')).status).toBe(409);
    await lose(kept);

    // The month is not settled yet, now nothing is in the way. After that its deliveries are final.
    await move(OPEN, ENDED);
    const settled = await settle();
    expect(settled.status).toBe(201);
    expect((await check(1_000, 10_000, 'Too late')).status).toBe(409);
    expect((await post(hq, `/v1/royalties/${settled.data.invoice.id}/void`, { reason: 'Test' })).status).toBe(200);
  });

  it('gives an order one end when it is cancelled and delivered at the same time', async () => {
    const before = await stock(1);
    let delivered = 0;
    for (let i = 0; i < 6; i++) {
      const id = await order([{ ingredientId: 1, qtyOrdered: 100 }]);
      await step(id, 'dispatch');
      const calls = [() => step(id, 'deliver', store1), () => cancel(id, hq)];
      if (i % 2) calls.reverse();
      const both = await Promise.all([...calls, ...calls].map((call) => call()));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
      if ((await listed(id)).status === 'DELIVERED') delivered++;
    }
    expect(await stock(1)).toBe(before + delivered * 100);
  });

  it('keeps the steps of an order in the database too', async () => {
    const id = await order([{ ingredientId: 1, qtyOrdered: 100 }]);
    const as = (role: 'HQ' | 'STORE', sql: string) =>
      ctx.db
        .withTenant({ role, partnerId: role === 'HQ' ? null : 1, storeId: role === 'HQ' ? null : 1 }, (c) => c.query(sql))
        .then((r) => r.rowCount, (err) => err.code);
    const set = (status: string) => `UPDATE supply_orders SET status = '${status}' WHERE id = ${id}`;
    const receive = `UPDATE supply_order_items SET qty_received = 100 WHERE supply_order_id = ${id}`;
    expect(await as('STORE', set('DISPATCHED'))).toBe('42501');
    expect(await as('HQ', set('DELIVERED'))).toBe('23514');
    expect(await as('HQ', receive)).toBe(0);
    expect(await as('HQ', set('DISPATCHED'))).toBe(1);
    expect(await as('STORE', set('CANCELLED'))).toBe('42501');
    // An API of the release before does not say what has arrived.
    expect(await as('HQ', set('DELIVERED'))).toBe('23514');
    const check = `UPDATE supply_order_items SET qty_checked = 50 WHERE supply_order_id = ${id}`;
    const checkedOrder = `UPDATE supply_orders SET checked_at = NOW() WHERE id = ${id}`;
    expect(await as('STORE', receive)).toBe(1);
    expect(await as('STORE', check)).toBe('42501');
    expect(await as('STORE', set("DELIVERED', checked_at = NOW(), received_by = 'x"))).toBe('42501');
    expect(await as('STORE', set('DELIVERED'))).toBe(1);
    expect(await as('STORE', receive)).toBe(0);
    expect(await as('STORE', checkedOrder)).toBe('42501');
    expect([await as('HQ', check), await as('HQ', checkedOrder)]).toEqual([1, 1]);
    expect(await as('HQ', set('PENDING'))).toBe('23514');
    expect(await as('STORE', `UPDATE supply_orders SET period_ym = '2020-01' WHERE id = ${id}`)).toBe('42501');
  });

  it('gives each ingredient its own smallest order and tolerance', async () => {
    const ok = { alertPct: 8, rebatePct: 5 };
    for (const bad of [{ alertPct: 5 }, { alertPct: 5, rebatePct: 6 }, { alertPct: 51, rebatePct: 1 }, { alertPct: 8, rebatePct: 5.25 }, { ...ok, minOrderQty: -1 }, { minOrderQty: 33.333 }]) {
      expect((await ingredient(1, bad)).status).toBe(400);
    }
    expect((await ingredient(1, ok, partner1)).status).toBe(403);
    expect((await ingredient(1, { minOrderQty: 20 })).data.ingredient).toMatchObject({ min_order_qty: 20, ...{ alert_pct: 8, rebate_pct: 5 } });
    const place = (qtyOrdered: number) => post(store1, '/v1/supply-orders', { storeId: 1, items: [{ ingredientId: 1, qtyOrdered }] });
    expect((await place(19)).status).toBe(400);
    expect((await place(20)).status).toBe(201);

    // Store 1 used 14.5 % more pearls than the recipes explain.
    const analysis = async () => (await api(`/v1/stores/1/bom-variance?period=${ENDED}`, { token: hq })).data;
    const pearl = async () => (await analysis()).explosion.rows.find((r: any) => r.ingredientId === 3);
    expect(await pearl()).toMatchObject({ variancePct: 14.5, status: 'SHRINKAGE_ALERT', alertPct: 8, rebatePct: 5 });
    await ingredient(3, { alertPct: 20, rebatePct: 14 });
    expect(await pearl()).toMatchObject({ status: 'NORMAL', alertPct: 20 });
    expect((await analysis()).explosion.brandCompliant).toBe(false);
    await ingredient(3, { alertPct: 20, rebatePct: 14.5 });
    expect((await analysis()).explosion.brandCompliant).toBe(true);

    // A settled month keeps the tolerance it was settled with.
    const settled = await post(hq, `/v1/stores/1/royalties/settle?period=${ENDED}`);
    expect(Number(settled.data.invoice.compliance_rebate_vnd)).toBeGreaterThan(0);
    await ingredient(3, ok);
    expect(await pearl()).toMatchObject({ status: 'NORMAL', alertPct: 20 });
    const running = (await api(`/v1/stores/2/bom-variance?period=${OPEN}`, { token: hq })).data.explosion.rows;
    expect(running.find((r: any) => r.ingredientId === 3).alertPct).toBe(8);
  });
});
