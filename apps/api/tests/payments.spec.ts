import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { currentPeriod, today } from '../src/engines/period.engine';
import { type Api, ENDED, login, startApp } from './support';

describe('Payments and the history of an invoice', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;
  let api: Api;
  let hq: string;
  let partner1: string;
  let store1: string;

  const post = (url: string, body: unknown = {}, token = hq) => api(url, { method: 'POST', token, body });
  const settle = async (storeId: number) => (await post(`/v1/stores/${storeId}/royalties/settle?period=${ENDED}`)).data.invoice;
  const transfer = (amountVnd: number, lastEntryId: number, more: object = {}) => ({
    amountVnd,
    lastEntryId,
    method: 'BANK',
    reference: 'FT-1',
    paidOn: today(),
    ...more,
  });
  const last = async (id: number): Promise<number> => (await listed(id))?.last_entry_id ?? 1;
  const pay = async (id: number, amountVnd: number, more?: object, token = hq) =>
    post(`/v1/royalties/${id}/payments`, transfer(amountVnd, await last(id), more), token);
  const refund = async (id: number, amountVnd: number, more?: object) =>
    post(`/v1/royalties/${id}/refunds`, transfer(amountVnd, await last(id), { note: 'Sent back', ...more }));
  const entries = async (id: number, token = hq) => (await api(`/v1/royalties/${id}/entries`, { token })).data.entries;
  const listed = async (id: number) =>
    (await api('/v1/royalties', { token: hq })).data.invoices.find((i: any) => i.id === id);

  beforeAll(async () => {
    ctx = await startApp('payments');
    ({ api } = ctx);
    hq = await login(api, 'hq');
    partner1 = await login(api, 'partner1');
    store1 = await login(api, 'store1');
  }, 60_000);

  afterAll(async () => {
    await ctx?.stop();
  }, 30_000);

  it('takes payments in parts, and gives money back before an invoice can be voided', async () => {
    const { id, total_due_vnd } = await settle(1);
    const total = Number(total_due_vnd);

    const first = await pay(id, 1_000_000, { paidOn: `${currentPeriod()}-01` });
    expect(first.status).toBe(201);
    expect(first.data.invoice).toMatchObject({
      status: 'ISSUED',
      received_vnd: '1000000',
      outstanding_vnd: String(total - 1_000_000),
      paid_at: null,
    });
    // The same request again, as after a lost answer, is not a second payment. Not even when the first was corrected.
    const known = first.data.invoice.last_entry_id;
    expect((await refund(id, 1_000_000)).status).toBe(201);
    expect((await pay(id, 1_000_000, { lastEntryId: known - 1 })).status).toBe(409);
    expect((await pay(id, 1_000_000, { lastEntryId: known })).status).toBe(409);
    expect((await pay(id, 1_000_000)).status).toBe(201);
    expect((await pay(id, total)).status).toBe(409);
    expect((await post(`/v1/royalties/${id}/void`, { reason: 'Wrong count' })).status).toBe(409);

    const rest = await pay(id, total - 1_000_000, { method: 'CASH', reference: undefined });
    expect(rest.data.invoice).toMatchObject({ status: 'PAID', outstanding_vnd: '0' });
    expect(rest.data.invoice.paid_at).not.toBeNull();
    expect((await pay(id, 1)).status).toBe(409);

    // Money that goes back makes a paid invoice open again. All of it, and the invoice can be voided.
    expect((await refund(id, total + 1)).status).toBe(409);
    expect((await refund(id, 400_000)).data.invoice).toMatchObject({ status: 'ISSUED', outstanding_vnd: '400000', paid_at: null });
    expect((await refund(id, total - 400_000, { method: 'OFFSET', reference: 'ROY-NEXT' })).status).toBe(201);
    const voided = await post(`/v1/royalties/${id}/void`, { reason: 'Wrong count' });
    expect(voided.data.invoice).toMatchObject({ status: 'VOIDED', received_vnd: '0', outstanding_vnd: '0', overdue: false });
    expect((await pay(id, 1)).status).toBe(409);

    const history = await entries(id);
    expect(history.map((e: any) => [e.kind, e.amount_vnd])).toEqual([
      ['ISSUED', null],
      ['PAYMENT', '1000000'],
      ['REFUND', '-1000000'],
      ['PAYMENT', '1000000'],
      ['PAYMENT', String(total - 1_000_000)],
      ['REFUND', '-400000'],
      ['REFUND', String(400_000 - total)],
      ['VOIDED', null],
    ]);
    expect(history[1]).toMatchObject({
      actor: 'hq@chaincore.dev',
      method: 'BANK',
      reference: 'FT-1',
      paid_on: `${currentPeriod()}-01`,
    });
    expect(history[7].note).toBe('Wrong count');
  });

  it('gives a disputed invoice back to the partner when HQ rejects the dispute', async () => {
    const { id } = await settle(2);
    const dispute = (reason: string) => post(`/v1/royalties/${id}/dispute`, { reason }, partner1);
    const reject = (token = hq) => post(`/v1/royalties/${id}/reject-dispute`, { reason: 'The count is right' }, token);
    expect((await reject()).status).toBe(409);
    expect((await dispute('Promo is missing')).status).toBe(200);
    // Part of the money may arrive in the meantime. The dispute goes on.
    expect((await pay(id, 500_000)).data.invoice.status).toBe('DISPUTED');
    expect((await reject(partner1)).status).toBe(403);
    expect((await reject()).data.invoice).toMatchObject({ status: 'ISSUED', dispute_reason: null, received_vnd: '500000' });
    const old = await last(id);
    expect((await dispute('Still missing')).status).toBe(200);
    // Whoever has not seen the new dispute does not reject it.
    expect((await post(`/v1/royalties/${id}/reject-dispute`, { reason: 'No', lastEntryId: old })).status).toBe(400);
    expect((await post(`/v1/royalties/${id}/reject-dispute`, { reason: 'Nope', lastEntryId: old })).status).toBe(409);
    const history = await entries(id, partner1);
    expect(history.map((e: any) => [e.kind, e.actor, e.note]).filter(([k]: string[]) => k.startsWith('DISPUTE'))).toEqual([
      ['DISPUTED', 'saigon@chaincore.dev', 'Promo is missing'],
      ['DISPUTE_REJECTED', 'hq@chaincore.dev', 'The count is right'],
      ['DISPUTED', 'saigon@chaincore.dev', 'Still missing'],
    ]);
    // A payment recorded by mistake and taken back does not end the dispute.
    const open = Number((await listed(id)).outstanding_vnd);
    expect((await pay(id, open)).data.invoice.status).toBe('PAID');
    expect((await refund(id, open)).data.invoice).toMatchObject({ status: 'DISPUTED', dispute_reason: 'Still missing', paid_at: null });
    // Neither another store nor another partner sees it.
    expect((await api(`/v1/royalties/${id}/entries`, { token: store1 })).status).toBe(404);
  });

  it('sets the day until which a partner has to pay, and shows what is overdue', async () => {
    const term = (paymentTermDays: unknown) =>
      api('/v1/admin/partners/2', { method: 'PATCH', token: hq, body: { paymentTermDays } });
    for (const bad of [-1, 366, 1.5, '7']) expect((await term(bad)).status).toBe(400);
    expect((await term(7)).data.partner.payment_term_days).toBe(7);
    const { id, due_on } = await settle(3);
    expect(Date.parse(due_on) - Date.parse(today())).toBe(7 * 86_400_000);
    expect((await listed(id)).overdue).toBe(false);
    await ctx.admin.query(`UPDATE royalty_invoices SET due_on = $2::date - 1 WHERE id = $1`, [id, today()]);
    expect((await listed(id)).overdue).toBe(true);

    const total = Number((await listed(id)).total_due_vnd);
    expect((await pay(id, total)).data.invoice.overdue).toBe(false);
    const csv = (await api<string>('/v1/royalties/export.csv', { token: hq })).data.split('\r\n');
    expect(csv[0]).toMatch(/,due_on,received_vnd,outstanding_vnd$/);
    expect(csv.find((l) => l.includes('STR-HAN-01'))).toMatch(new RegExp(`,20\\d\\d-\\d\\d-\\d\\d,${total},0$`));
  });

  it('has nothing to collect for a month without any amount due', async () => {
    const partner = (
      await post('/v1/admin/partners', {
        code: 'PTN-NEW',
        name: 'New Partner',
        region: 'Central',
        royaltyRate: 0.05,
        marketingRate: 0.02,
        minRoyaltyFloorVnd: 0,
      })
    ).data.partner;
    expect(partner.payment_term_days).toBe(15);
    const store = await post('/v1/admin/stores', { partnerId: partner.id, code: 'STR-NEW', name: 'New Store', city: 'Hue', managerName: 'Lan' });
    const invoice = await settle(store.data.store.id);
    expect(invoice).toMatchObject({ status: 'PAID', total_due_vnd: '0' });
    expect((await post(`/v1/royalties/${invoice.id}/void`, { reason: 'Sales came late' })).status).toBe(200);
  });

  it('refuses payments by others and input that makes no sense', async () => {
    const { id } = await settle(1);
    const seen = await last(id);
    const cases: Array<[number, Promise<{ status: number }>]> = [
      [403, pay(id, 1, {}, partner1)],
      [403, pay(id, 1, {}, store1)],
      [403, post(`/v1/royalties/${id}/refunds`, transfer(1, seen, { note: 'abc' }), partner1)],
      [403, post(`/v1/royalties/${id}/void`, { reason: 'abc' }, partner1)],
      [400, pay(id, 0)],
      [400, pay(id, -5)],
      [400, pay(id, 1.5)],
      [400, pay(id, 1e16)],
      [400, pay(id, 1, { lastEntryId: undefined })],
      [400, pay(id, 1, { method: 'CARD' })],
      [400, pay(id, 1, { reference: ' ' })],
      [400, pay(id, 1, { paidOn: '2026-02-30' })],
      [400, pay(id, 1, { paidOn: '2099-01-01' })],
      [400, pay(id, 1, { paidOn: undefined })],
      [400, refund(id, 1, { note: '' })],
      [400, post(`/v1/royalties/${id}/void`)],
      [404, pay(999, 1)],
      [404, api('/v1/royalties/999/entries', { token: hq })],
    ];
    for (const [i, [status, call]] of cases.entries()) expect((await call).status, `case ${i}`).toBe(status);
    expect((await listed(id)).received_vnd).toBe('0');
  });

  it('keeps the history out of reach in the database too', async () => {
    const { id, partner_id } = (await api('/v1/royalties', { token: partner1 })).data.invoices.find((i: any) => i.status === 'ISSUED');
    const as = (role: 'HQ' | 'PARTNER', sql: string) =>
      ctx.db.withTenant({ role, partnerId: role === 'HQ' ? null : partner_id, storeId: null }, (c) => c.query(sql)).then(
        (r) => r.rowCount,
        (err) => err.code,
      );
    const add = (kind: string, amount = 'NULL') =>
      `INSERT INTO invoice_entries (invoice_id, kind, amount_vnd) VALUES (${id}, '${kind}', ${amount})`;
    expect(await as('PARTNER', add('PAYMENT', '1'))).toBe('42501');
    expect(await as('PARTNER', add('DISPUTE_REJECTED'))).toBe('42501');
    const set = (status: string, where = `id = ${id}`) => `UPDATE royalty_invoices SET status = '${status}' WHERE ${where}`;
    expect(await as('PARTNER', set('PAID'))).toBe('42501');
    expect(await as('PARTNER', set('DISPUTED', `status = 'VOIDED'`))).toBe('42501');
    // An API of the release before writes only the status. No invoice is paid without money.
    expect(await as('HQ', set('PAID'))).toBe('23514');
    expect(await as('HQ', set('VOIDED', `status = 'PAID' AND total_due_vnd > 0`))).toBe('23514');
    expect(await as('HQ', `UPDATE invoice_entries SET amount_vnd = 1`)).toBe('42501');
    expect(await as('HQ', `DELETE FROM invoice_entries`)).toBe('42501');
    expect(await as('HQ', add('PAYMENT'))).toBe('23514');
    expect(await as('HQ', add('REFUND', '5'))).toBe('23514');
  });
});
