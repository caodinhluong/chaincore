import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { AuthService, toTenant } from './auth.service';
import { addInvoiceEntry } from './db/invoice-entries';
import { RlsDbService } from './db/rls.service';
import { type AuthClaims, isHqRole } from './engines/auth.engine';
import { exportRoyaltiesCsv } from './engines/csv.engine';
import { dateUpToToday, given, money, positiveInt, readBody, text } from './engines/input.engine';
import { today } from './engines/period.engine';
import { KafkaStreamService } from './kafka/kafka.service';

type RequestHeaders = Record<string, string | undefined>;

const METHODS = ['BANK', 'CASH', 'OFFSET'];

/** Invoices with what has been received for them. RLS filters by tenant, so there is no WHERE for it. $1 is today. */
const INVOICES_SQL = `
  SELECT i.*, CASE WHEN i.status = 'VOIDED' THEN 0 ELSE i.total_due_vnd - i.received_vnd END AS outstanding_vnd,
    COALESCE(i.due_on < $1::date AND i.status IN ('ISSUED', 'DISPUTED'), false) AS overdue
  FROM (
    SELECT ri.*, s.code AS store_code, s.name AS store_name,
      (SELECT COALESCE(SUM(e.amount_vnd), 0)::bigint FROM invoice_entries e WHERE e.invoice_id = ri.id) AS received_vnd,
      (SELECT MAX(e.id) FROM invoice_entries e WHERE e.invoice_id = ri.id) AS last_entry_id
    FROM royalty_invoices ri JOIN stores s ON s.id = ri.store_id
  ) i`;

/** What happens to an invoice after the settlement. Each step locks the invoice and adds an entry to its history. */
@Controller('/v1/royalties')
export class RoyaltyController {
  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(KafkaStreamService) private readonly kafka: KafkaStreamService,
  ) {}

  @Get()
  async list(@Headers() headers: RequestHeaders) {
    const tenant = toTenant(await this.auth.require(headers));
    return { tenantContext: tenant, invoices: await this.invoices(tenant) };
  }

  @Get('export.csv')
  async exportCsv(@Headers() headers: RequestHeaders, @Res() res: Response) {
    const csv = exportRoyaltiesCsv(await this.invoices(toTenant(await this.auth.require(headers))));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="chaincore-royalty-invoices.csv"');
    res.send(csv);
  }

  private invoices(tenant: ReturnType<typeof toTenant>) {
    return this.db.withTenant(tenant, async (c) => {
      const res = await c.query(`${INVOICES_SQL} ORDER BY i.settled_at DESC, i.id DESC`, [today()]);
      return res.rows;
    });
  }

  @Get(':id/entries')
  async entries(@Param('id', ParseIntPipe) id: number, @Headers() headers: RequestHeaders) {
    const claims = await this.auth.require(headers);
    return this.db.withTenant(toTenant(claims), async (c) => {
      const res = await c.query(`SELECT * FROM invoice_entries WHERE invoice_id = $1 ORDER BY id`, [id]);
      // Every invoice has at least the entry of its settlement.
      if (res.rows.length === 0) throw new NotFoundException(`Royalty invoice ${id} not found or hidden by PostgreSQL RLS`);
      return { entries: res.rows };
    });
  }

  /** Money that has arrived, all of it or a part. The one who is owed it confirms it. */
  @Post(':id/payments')
  async addPayment(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers, 'record payments');
    const { amountVnd, seen, ...details } = this.readMoney(rawBody, 0);
    return this.step(claims, id, seen, async (c, inv) => {
      if (inv.status !== 'ISSUED' && inv.status !== 'DISPUTED') {
        throw new ConflictException(`Invoice ${inv.invoice_code} is already ${inv.status}`);
      }
      const open = Number(inv.outstanding_vnd);
      if (amountVnd > open) throw new ConflictException(`Only ${open} VND of invoice ${inv.invoice_code} are still open`);
      await addInvoiceEntry(c, id, 'PAYMENT', claims.email, { ...details, amountVnd });
      if (amountVnd < open) return 'PARTLY_PAID';
      await c.query(`UPDATE royalty_invoices SET status = 'PAID', paid_at = NOW() WHERE id = $1`, [id]);
      return 'PAID';
    }, amountVnd);
  }

  /** Money that went back, was moved to another invoice, or was never there because of a wrong entry. */
  @Post(':id/refunds')
  async addRefund(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers, 'record refunds');
    const { amountVnd, seen, ...details } = this.readMoney(rawBody, 3);
    return this.step(claims, id, seen, async (c, inv) => {
      const received = Number(inv.received_vnd);
      if (amountVnd > received) {
        throw new ConflictException(`Only ${received} VND have been received for invoice ${inv.invoice_code}`);
      }
      await addInvoiceEntry(c, id, 'REFUND', claims.email, { ...details, amountVnd: -amountVnd });
      // A dispute that HQ has not rejected goes on.
      await c.query(
        `UPDATE royalty_invoices SET status = CASE WHEN dispute_reason IS NULL THEN 'ISSUED' ELSE 'DISPUTED' END, paid_at = NULL
         WHERE id = $1 AND status = 'PAID'`,
        [id],
      );
      return 'REFUNDED';
    }, amountVnd);
  }

  @Post(':id/dispute')
  @HttpCode(200)
  async dispute(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.auth.require(headers);
    const { reason, seen } = this.readReason(rawBody);
    return this.step(claims, id, seen, async (c, inv) => {
      if (inv.status !== 'ISSUED') {
        throw new ConflictException(`Only ISSUED invoices can be disputed (current: ${inv.status})`);
      }
      await addInvoiceEntry(c, id, 'DISPUTED', claims.email, { note: reason });
      await c.query(`UPDATE royalty_invoices SET status = 'DISPUTED', dispute_reason = $2 WHERE id = $1`, [id, reason]);
      return 'DISPUTED';
    });
  }

  /** The invoice stands. If the dispute is right, HQ voids the invoice instead, and the month is settled again. */
  @Post(':id/reject-dispute')
  @HttpCode(200)
  async rejectDispute(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers, 'reject a dispute');
    const { reason, seen } = this.readReason(rawBody);
    return this.step(claims, id, seen, async (c, inv) => {
      if (inv.status !== 'DISPUTED') throw new ConflictException(`Invoice ${inv.invoice_code} is not disputed`);
      await addInvoiceEntry(c, id, 'DISPUTE_REJECTED', claims.email, { note: reason });
      await c.query(`UPDATE royalty_invoices SET status = 'ISSUED', dispute_reason = NULL WHERE id = $1`, [id]);
      return 'DISPUTE_REJECTED';
    });
  }

  /** Opens the month again. Money that was received has to be accounted for first, so that it cannot get lost. */
  @Post(':id/void')
  @HttpCode(200)
  async void(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers, 'void royalty invoices');
    const { reason, seen } = this.readReason(rawBody);
    return this.step(claims, id, seen, async (c, inv) => {
      if (inv.status === 'VOIDED') throw new ConflictException(`Invoice ${inv.invoice_code} is already VOIDED`);
      if (Number(inv.received_vnd) > 0) {
        throw new ConflictException(
          `${inv.received_vnd} VND have been received for invoice ${inv.invoice_code}. Record the refund before you void it`,
        );
      }
      await addInvoiceEntry(c, id, 'VOIDED', claims.email, { note: reason });
      await c.query(`UPDATE royalty_invoices SET status = 'VOIDED' WHERE id = $1`, [id]);
      return 'VOIDED';
    });
  }

  private async requireHq(headers: RequestHeaders, what: string): Promise<AuthClaims> {
    const claims = await this.auth.require(headers);
    if (!isHqRole(claims.role)) throw new ForbiddenException(`Only Franchisor HQ can ${what}`);
    return claims;
  }

  private readMoney(rawBody: unknown, minNote: number) {
    const body = readBody(rawBody, ['amountVnd', 'method', 'reference', 'paidOn', 'note', 'lastEntryId']);
    const method = body.method;
    if (typeof method !== 'string' || !METHODS.includes(method)) {
      throw new BadRequestException(`method must be one of ${METHODS.join(', ')}`);
    }
    return {
      amountVnd: money(body, 'amountVnd', 1),
      method,
      // The transfer at the bank, or the other invoice. Without it nobody can find the money again.
      reference: text(body, 'reference', method === 'CASH' ? 0 : 1, 100),
      paidOn: dateUpToToday(body, 'paidOn'),
      note: text(body, 'note', minNote, 500),
      seen: positiveInt(body, 'lastEntryId'),
    };
  }

  /** A dispute, its rejection and a void name only a reason. `lastEntryId` is up to the sender there: they cannot happen twice. */
  private readReason(rawBody: unknown) {
    const body = readBody(rawBody, ['reason', 'lastEntryId']);
    return { reason: text(body, 'reason', 3, 500), seen: given(body, 'lastEntryId', () => positiveInt(body, 'lastEntryId')) };
  }

  /**
   * One step of an invoice with its event. `work` checks, writes and names the step.
   * `seen` is the last entry the sender knows. If there is a later one, a second click or a colleague was faster.
   */
  private async step(
    claims: AuthClaims,
    id: number,
    seen: number | null,
    work: (c: PoolClient, invoice: any) => Promise<string>,
    amountVnd?: number,
  ) {
    const invoice = await this.db.withTenant(toTenant(claims), async (c) => {
      const locked = await c.query(`SELECT 1 FROM royalty_invoices WHERE id = $1 FOR UPDATE`, [id]);
      if (locked.rows.length === 0) {
        throw new NotFoundException(`Royalty invoice ${id} not found or hidden by PostgreSQL RLS`);
      }
      // A statement of its own: only now does it see what the one before has committed.
      const read = async () => (await c.query(`${INVOICES_SQL} WHERE i.id = $2`, [today(), id])).rows[0];
      const before = await read();
      if (seen !== null && seen !== before.last_entry_id) {
        throw new ConflictException(`Invoice ${before.invoice_code} has changed in the meantime. Check its history and try again`);
      }
      const action = await work(c, before);
      const inv = await read();
      await this.kafka.enqueue(c, 'chaincore.royalty.settled', inv.invoice_code, {
        action,
        invoiceCode: inv.invoice_code,
        partnerId: Number(inv.partner_id),
        storeId: Number(inv.store_id),
        totalDueVnd: Number(inv.total_due_vnd),
        receivedVnd: Number(inv.received_vnd),
        amountVnd,
        actor: claims.email,
      });
      return inv;
    });
    this.kafka.wake();
    return { invoice };
  }
}
