import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Api, ENDED, login, OPEN, startApp } from './support';

const [year, month] = OPEN.split('-').map(Number);
const NEXT = new Date(Date.UTC(year, month)).toISOString().slice(0, 7);

describe('Catalog and recipes that count from a month on', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let hq: string;
  let store1: string;

  const post = (url: string, body: unknown = {}, token = hq) => api(url, { method: 'POST', token, body });
  const patch = (url: string, body: unknown, token = hq) => api(url, { method: 'PATCH', token, body });
  const recipe = (body: Record<string, unknown>) => patch('/v1/catalog/bom', body);
  const price = (id: number, retailPriceVnd: number | null, effectiveFrom?: string) =>
    patch(`/v1/admin/menu-items/${id}/price`, { retailPriceVnd, effectiveFrom });
  const analysis = async (storeId: number, period: string) =>
    (await api(`/v1/stores/${storeId}/bom-variance?period=${period}`, { token: hq })).data;
  const row = (a: any, code: string) => a.explosion.rows.find((r: any) => r.ingredientCode === code);

  beforeAll(async () => {
    ctx = await startApp('catalog');
    ({ api } = ctx);
    hq = await login(api, 'hq');
    store1 = await login(api, 'store1');
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('changes a recipe from the running month on and leaves ended months alone', async () => {
    const before = await analysis(1, ENDED);
    expect(row(before, 'ING-PEARL').theoreticalConsumed).toBe(72_000);
    const changed = await recipe({ menuItemId: 1, ingredientId: 3, qtyPerUnit: 50 });
    expect(changed.status).toBe(200);
    expect(changed.data.recipe.effective_from).toBe(OPEN);
    expect(row(await analysis(1, OPEN), 'ING-PEARL').theoreticalConsumed).toBe(60_000);
    expect(await analysis(1, ENDED)).toEqual(before);

    // A plan for next month shows as such and changes nothing yet.
    expect((await recipe({ menuItemId: 1, ingredientId: 3, qtyPerUnit: 40, effectiveFrom: NEXT })).status).toBe(200);
    const catalog = (await api('/v1/catalog', { token: store1 })).data;
    const pearl = (rows: any[]) => rows.filter((r) => r.menu_item_id === 1 && r.ingredient_id === 3).map((r) => r.qty_per_unit);
    expect(pearl(catalog.bomRecipes)).toEqual([50]);
    expect(pearl(catalog.plannedRecipes)).toEqual([40]);
    expect(row(await analysis(1, OPEN), 'ING-PEARL').theoreticalConsumed).toBe(60_000);

    // Ingredients that are taken out no longer have to be counted, from that month on.
    expect((await recipe({ menuItemId: 1, ingredientId: 3, qtyPerUnit: null })).status).toBe(200);
    expect(row(await analysis(1, OPEN), 'ING-PEARL')).toBeUndefined();
    expect(row(await analysis(1, ENDED), 'ING-PEARL').theoreticalConsumed).toBe(72_000);
    expect((await recipe({ menuItemId: 1, ingredientId: 3, qtyPerUnit: 60 })).status).toBe(200);
  });

  it('takes a new item from the catalog to a complete count without SQL', async () => {
    const milk = await post('/v1/admin/ingredients', { code: 'ing-oat', name: 'Oat Milk', unit: 'ml', unitCostVnd: 60 });
    expect(milk.status).toBe(201);
    const item = await post('/v1/admin/menu-items', { code: 'MNU-OAT', name: 'Oat Latte', category: 'Milk Tea', retailPriceVnd: 70_000 });
    expect(item.status).toBe(201);
    const [ingredientId, menuItemId] = [milk.data.ingredient.id, item.data.menuItem.id];
    expect((await recipe({ menuItemId, ingredientId, qtyPerUnit: 200 })).status).toBe(200);

    const sale = await post('/v1/pos-sales', { storeId: 2, periodYm: OPEN, menuItemId, qtySold: 10 });
    expect(Number(sale.data.sale.gross_vnd)).toBe(700_000);
    expect(row(await analysis(2, OPEN), 'ING-OAT')).toMatchObject({ theoreticalConsumed: 2_000, status: 'MISSING_AUDIT' });
    const count = await api('/v1/stores/2/inventory-audits', {
      method: 'PUT',
      token: hq,
      body: { periodYm: OPEN, ingredientId, openingQty: 5_000, closingQty: 3_000 },
    });
    expect(row(count.data.analysis, 'ING-OAT').status).toBe('NORMAL');
    expect(row(await analysis(2, ENDED), 'ING-OAT')).toBeUndefined();

    // It did not exist in ended months, so nobody can have sold it then.
    expect((await post('/v1/pos-sales', { storeId: 1, periodYm: ENDED, menuItemId, qtySold: 1 })).status).toBe(409);

    // No longer sold: only who sold it this month still has to count for it.
    expect((await price(menuItemId, null)).status).toBe(200);
    expect((await post('/v1/pos-sales', { storeId: 1, periodYm: OPEN, menuItemId, qtySold: 1 })).status).toBe(409);
    expect(row(await analysis(2, OPEN), 'ING-OAT')).toBeDefined();
    expect(row(await analysis(1, OPEN), 'ING-OAT')).toBeUndefined();

    expect((await patch(`/v1/admin/ingredients/${ingredientId}`, { active: false })).status).toBe(200);
    expect((await recipe({ menuItemId: 1, ingredientId, qtyPerUnit: 1 })).status).toBe(409);
    const order = await post('/v1/supply-orders', { storeId: 1, items: [{ ingredientId, qtyOrdered: 500 }] });
    expect(order.status).toBe(400);

    // It cannot be sold again with an ingredient that stores have to count and cannot order.
    const again = await price(menuItemId, 70_000);
    expect(again.status).toBe(409);
    expect(again.data.message).toContain('ING-OAT');
    expect((await patch(`/v1/admin/ingredients/${ingredientId}`, { active: true })).status).toBe(200);
    expect((await price(menuItemId, 70_000)).status).toBe(200);
  });

  it('keeps price and sale of ended months when an item is sold at another price, stopped or sold again', async () => {
    // As if HQ had stopped selling item 3 before the ended month, which store 2 has not settled yet.
    await ctx.admin.query(`INSERT INTO menu_item_prices VALUES (3, $1, 0)`, [ENDED]);
    await ctx.admin.query(`DELETE FROM pos_sales WHERE menu_item_id = 3 AND period_ym = $1`, [ENDED]);
    const before = await analysis(2, ENDED);
    expect((await price(3, 48_000)).status).toBe(200);
    expect(await analysis(2, ENDED)).toEqual(before);
    expect((await post('/v1/pos-sales', { storeId: 2, periodYm: ENDED, menuItemId: 3, qtySold: 1 })).status).toBe(409);
    expect((await post('/v1/pos-sales', { storeId: 2, periodYm: OPEN, menuItemId: 3, qtySold: 1 })).status).toBe(201);

    // A late sale is billed at the price of its month.
    expect((await price(2, 100_000)).status).toBe(200);
    const sale = (periodYm: string) => post('/v1/pos-sales', { storeId: 2, periodYm, menuItemId: 2, qtySold: 1 });
    expect(Number((await sale(ENDED)).data.sale.gross_vnd)).toBe(68_000);
    expect(Number((await sale(OPEN)).data.sale.gross_vnd)).toBe(100_000);
  });

  it('shows plans, keeps them when something changes before, and withdraws them', async () => {
    const plans = async () => {
      const { plannedRecipes, menuPrices } = (await api('/v1/catalog', { token: hq })).data;
      return [
        plannedRecipes.filter((r: any) => r.menu_item_id === 2).map((r: any) => r.qty_per_unit),
        menuPrices.filter((p: any) => p.menu_item_id === 2 && p.effective_from === NEXT).map((p: any) => p.retail_price_vnd),
      ];
    };
    const remove = (url: string) => api(url, { method: 'DELETE', token: hq });
    expect((await recipe({ menuItemId: 2, ingredientId: 4, qtyPerUnit: 6, effectiveFrom: NEXT })).status).toBe(200);
    expect((await price(2, null, NEXT)).status).toBe(200);
    expect((await recipe({ menuItemId: 2, ingredientId: 4, qtyPerUnit: 7 })).status).toBe(200);
    expect(await plans()).toEqual([[6], [0]]);
    for (const url of [`/v1/catalog/bom/2/4`, `/v1/admin/menu-items/2/price`]) {
      expect((await api(`${url}/${NEXT}`, { method: 'DELETE', token: store1 })).status).toBe(403);
      expect((await remove(`${url}/${NEXT}`)).status).toBe(204);
      expect((await remove(`${url}/${NEXT}`)).status).toBe(404);
      expect((await remove(`${url}/${OPEN}`)).status).toBe(409);
      expect((await remove(`${url}/${ENDED}`)).status).toBe(400);
    }
    expect(await plans()).toEqual([[], []]);
  });

  it('keeps the numbers of a settled month when costs, names and rates change, until the invoice is voided', async () => {
    const settled = await post(`/v1/stores/3/royalties/settle?period=${ENDED}`);
    expect(settled.status).toBe(201);
    const before = await analysis(3, ENDED);
    expect(before.explosion.rows.length).toBeGreaterThan(0);
    expect(before.storedAtSettlement).toBe(true);
    expect((await patch('/v1/admin/ingredients/1', { unitCostVnd: 9_000, name: 'Renamed Tea' })).status).toBe(200);
    expect((await patch('/v1/admin/partners/2', { royaltyRate: 0.3 })).status).toBe(200);
    // The rate next to the fee is the one that was used, too.
    expect(await analysis(3, ENDED)).toEqual(before);
    expect((await analysis(3, OPEN)).store.royalty_rate).toBe(0.3);
    expect(row(await analysis(3, OPEN), 'ING-TEA').ingredientName).toBe('Renamed Tea');

    // Nobody but the store, its partner and HQ sees the stored analysis.
    const seen = (storeId: number, partnerId: number) =>
      ctx.db.withTenant({ role: 'STORE', partnerId, storeId }, async (c) => (await c.query('SELECT 1 FROM invoice_analyses')).rowCount);
    expect([await seen(3, 2), await seen(1, 1)]).toEqual([1, 0]);

    expect((await post(`/v1/royalties/${settled.data.invoice.id}/void`, { reason: 'Test' })).status).toBe(200);
    expect(row(await analysis(3, ENDED), 'ING-TEA').ingredientName).toBe('Renamed Tea');

    // A store cannot write one for its own invoice.
    await ctx.admin.query(`DELETE FROM invoice_analyses`);
    const forged = ctx.db.withTenant({ role: 'STORE', partnerId: 2, storeId: 3 }, (c) =>
      c.query(`INSERT INTO invoice_analyses VALUES ($1, '{}')`, [settled.data.invoice.id]),
    );
    await expect(forged).rejects.toMatchObject({ code: '42501' });
  });

  it('refuses changes by others and input that makes no sense', async () => {
    const ingredient = { code: 'ING-NEW', name: 'New', unit: 'g', unitCostVnd: 1 };
    const item = { code: 'MNU-NEW', name: 'New', category: 'Tea', retailPriceVnd: 1 };
    const line = { menuItemId: 1, ingredientId: 1, qtyPerUnit: 20 };
    const cases: Array<[number, Promise<{ status: number }>]> = [
      [403, post('/v1/admin/ingredients', ingredient, store1)],
      [403, patch('/v1/admin/ingredients/1', { unitCostVnd: 0 }, store1)],
      [403, post('/v1/admin/menu-items', item, store1)],
      [403, patch('/v1/admin/menu-items/1', { name: 'Name' }, store1)],
      [403, patch('/v1/admin/menu-items/1/price', { retailPriceVnd: 1 }, store1)],
      [403, patch('/v1/catalog/bom', line, store1)],
      [409, post('/v1/admin/ingredients', { ...ingredient, code: 'ing-tea' })],
      [409, post('/v1/admin/menu-items', { ...item, code: 'MNU-01' })],
      [400, post('/v1/admin/ingredients', { ...ingredient, unitCostVnd: 0.5 })],
      [400, post('/v1/admin/ingredients', { ...ingredient, unitCostVnd: 3e9 })],
      [400, post('/v1/admin/menu-items', { ...item, retailPriceVnd: 0 })],
      [400, patch('/v1/admin/ingredients/1', { unit: 'kg' })],
      [400, patch('/v1/admin/ingredients/1', { active: 'no' })],
      [409, patch('/v1/admin/ingredients/1', { active: false })],
      [404, patch('/v1/admin/ingredients/999', { name: 'Name' })],
      [404, patch('/v1/admin/menu-items/999', { name: 'Name' })],
      [404, price(999, 1)],
      [400, price(1, 0)],
      [400, price(1, 1, ENDED)],
      [400, price(1, 1, '')],
      [400, patch('/v1/admin/menu-items/1/price', {})],
      [400, recipe({ ...line, effectiveFrom: ENDED })],
      [400, recipe({ ...line, effectiveFrom: '2206-01' })],
      [400, recipe({ ...line, qtyPerUnit: 0 })],
      [400, recipe({ ...line, qtyPerUnit: undefined })],
      [404, recipe({ ...line, menuItemId: 999 })],
      [404, recipe({ menuItemId: 3, ingredientId: 4, qtyPerUnit: null })],
    ];
    for (const [i, [status, call]] of cases.entries()) expect((await call).status, `case ${i}`).toBe(status);
  });
});
