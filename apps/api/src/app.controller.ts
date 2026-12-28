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
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { PoolClient } from 'pg';
import { AuthService, toTenant } from './auth.service';
import { PRICES_IN_MONTH_SQL, RECIPES_IN_MONTH_SQL } from './db/recipes';
import { RlsDbService, SYSTEM } from './db/rls.service';
import { type AuthClaims, canSettleRoyalty, isHqRole } from './engines/auth.engine';
import { type BomExplosionSummary, type BomRecipeLine, computeBomVariance, type PhysicalAuditRecord } from './engines/bom.engine';
import { exportBomVarianceCsv } from './engines/csv.engine';
import { periodUpToNow, positiveInt, quantity, readBody, text } from './engines/input.engine';
import { currentPeriod, today } from './engines/period.engine';
import { computeRoyaltySettlement } from './engines/royalty.engine';
import {
  calculateSupplyOrder,
  canTransitionSupplyOrder,
  type ReceivedLine,
  receiveSupplyOrder,
  type SupplyOrderLineInput,
  type SupplyOrderStatus,
} from './engines/supply.engine';
import { SseEventService } from './events/sse.service';
import { KafkaStreamService } from './kafka/kafka.service';

/** What the numbers of a store say about a month. */
interface Analysis {
  rates: { royalty_rate: number; marketing_rate: number; min_royalty_floor_vnd: string };
  audits: PhysicalAuditRecord[];
  explosion: BomExplosionSummary;
  royaltyPreview: ReturnType<typeof computeRoyaltySettlement>;
}

/** One advisory lock per store: whoever settles a month holds it alone, whoever books into a month shares it. */
const storeLockKey = (storeId: number) => 77000 + storeId;

@Controller()
export class AppController {
  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(KafkaStreamService) private readonly kafka: KafkaStreamService,
    @Inject(SseEventService) private readonly sse: SseEventService,
  ) {}

  /** A change together with its events: both are saved or neither. Redpanda gets the events afterwards. */
  private async change<T>(claims: AuthClaims, work: (client: PoolClient) => Promise<T>): Promise<T> {
    const result = await this.db.withTenant(toTenant(claims), work);
    this.kafka.wake();
    return result;
  }

  /** The store as the tenant sees it. Its partner always comes from here, never from the request. */
  private async requireStore(client: PoolClient, storeId: number): Promise<{ partnerId: number; code: string }> {
    const res = await client.query(`SELECT partner_id, code FROM stores WHERE id = $1`, [storeId]);
    if (res.rows.length === 0) {
      throw new NotFoundException(`Store ${storeId} not found or hidden by PostgreSQL RLS`);
    }
    return { partnerId: Number(res.rows[0].partner_id), code: res.rows[0].code };
  }

  /**
   * An invoice is the result of the month's sales and counts, so neither may change underneath it.
   * The shared lock keeps the month from being settled before the transaction ends.
   */
  private async requireOpenPeriod(client: PoolClient, storeId: number, period: string): Promise<void> {
    await client.query(`SELECT pg_advisory_xact_lock_shared($1)`, [storeLockKey(storeId)]);
    const res = await client.query(
      `SELECT invoice_code FROM royalty_invoices WHERE store_id = $1 AND period_ym = $2 AND status <> 'VOIDED'`,
      [storeId, period],
    );
    if (res.rows.length > 0) {
      throw new ConflictException(
        `Period ${period} is closed by invoice ${res.rows[0].invoice_code}. HQ has to void the invoice before anything can change`,
      );
    }
  }

  private async computeStoreAnalysis(
    client: PoolClient,
    storeId: number,
    period: string,
  ): Promise<{ store: any; period: string; storedAtSettlement: boolean } & Analysis> {
    const storeRes = await client.query(
      `SELECT s.*, p.name AS partner_name, p.royalty_rate, p.marketing_rate, p.min_royalty_floor_vnd, p.payment_term_days
       FROM stores s JOIN partners p ON p.id = s.partner_id WHERE s.id = $1`,
      [storeId],
    );
    if (storeRes.rows.length === 0) {
      throw new NotFoundException(`Store ${storeId} not found or hidden by PostgreSQL RLS`);
    }

    // A settled month stays as it was settled. Invoices of earlier releases have no analysis.
    const settled = await client.query(
      `SELECT a.analysis FROM royalty_invoices i JOIN invoice_analyses a ON a.invoice_id = i.id
       WHERE i.store_id = $1 AND i.period_ym = $2 AND i.status <> 'VOIDED'`,
      [storeId, period],
    );
    if (settled.rows.length > 0) {
      const analysis: Analysis = settled.rows[0].analysis;
      return { ...analysis, store: { ...storeRes.rows[0], ...analysis.rates }, period, storedAtSettlement: true };
    }

    const salesRes = await client.query(
      `SELECT menu_item_id, SUM(qty_sold)::bigint AS qty_sold, SUM(gross_vnd)::bigint AS gross_vnd, SUM(promo_discount_vnd)::bigint AS promo_vnd
       FROM pos_sales WHERE store_id = $1 AND period_ym = $2 GROUP BY menu_item_id`,
      [storeId, period],
    );

    // An item that is not sold in that month does not make a store count its ingredients, unless there are sales.
    const recipeRes = await client.query(
      `SELECT r.menu_item_id, r.ingredient_id, i.code AS ingredient_code, i.name AS ingredient_name, i.unit, i.unit_cost_vnd, i.alert_pct, i.rebate_pct, r.qty_per_unit
       FROM (${RECIPES_IN_MONTH_SQL}) r
       JOIN ingredients i ON i.id = r.ingredient_id
       LEFT JOIN (${PRICES_IN_MONTH_SQL}) p ON p.menu_item_id = r.menu_item_id
       WHERE r.qty_per_unit > 0 AND (p.retail_price_vnd > 0 OR r.menu_item_id = ANY ($2::int[]))`,
      [period, salesRes.rows.map((s) => s.menu_item_id)],
    );

    const auditRes = await client.query(
      `SELECT ingredient_id, opening_qty, received_qty, closing_qty
       FROM inventory_audits WHERE store_id = $1 AND period_ym = $2 ORDER BY ingredient_id ASC`,
      [storeId, period],
    );

    const recipeLines: BomRecipeLine[] = recipeRes.rows.map((r) => ({
      menuItemId: Number(r.menu_item_id),
      ingredientId: Number(r.ingredient_id),
      ingredientCode: r.ingredient_code,
      ingredientName: r.ingredient_name,
      unit: r.unit,
      unitCostVnd: Number(r.unit_cost_vnd),
      qtyPerUnit: Number(r.qty_per_unit),
      alertPct: Number(r.alert_pct),
      rebatePct: Number(r.rebate_pct),
    }));

    const audits = auditRes.rows.map((a) => ({
      ingredientId: Number(a.ingredient_id),
      openingQty: Number(a.opening_qty),
      receivedQty: Number(a.received_qty),
      closingQty: a.closing_qty === null ? null : Number(a.closing_qty),
    }));

    const explosion = computeBomVariance(
      salesRes.rows.map((s) => ({ menuItemId: Number(s.menu_item_id), qtySold: Number(s.qty_sold) })),
      recipeLines,
      audits,
    );

    const grossSalesVnd = salesRes.rows.reduce((acc, s) => acc + Number(s.gross_vnd), 0);
    const promoDiscountVnd = salesRes.rows.reduce((acc, s) => acc + Number(s.promo_vnd), 0);

    const store = storeRes.rows[0];
    const royaltyPreview = computeRoyaltySettlement({
      grossSalesVnd,
      promoDiscountVnd,
      royaltyRate: Number(store.royalty_rate),
      marketingFundRate: Number(store.marketing_rate),
      minimumRoyaltyFloorVnd: Number(store.min_royalty_floor_vnd),
      brandCompliant: explosion.brandCompliant,
    });

    const { royalty_rate, marketing_rate, min_royalty_floor_vnd } = store;
    const rates = { royalty_rate, marketing_rate, min_royalty_floor_vnd };
    return { store, period, storedAtSettlement: false, rates, audits, explosion, royaltyPreview };
  }

  @Get('/health')
  async health() {
    const { rows } = await this.db.withTenant(SYSTEM, (c) =>
      c.query(`
        SELECT r.rolname, r.rolsuper, r.rolbypassrls,
          (SELECT COUNT(*) FROM pg_class
           WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relforcerowsecurity)::int AS protected,
          (SELECT COUNT(*) FROM stores)::int AS stores,
          (SELECT COUNT(*) FROM event_outbox)::int AS pending
        FROM pg_roles r WHERE r.rolname = current_user
      `),
    );
    return {
      status: 'ok',
      version: '2.0.0',
      database: 'connected',
      rlsProtectedTables: rows[0].protected,
      appRole: rows[0].rolname,
      appRoleIsSuperuser: rows[0].rolsuper,
      appRoleBypassRls: rows[0].rolbypassrls,
      redpandaConnected: this.kafka.connected,
      eventsPending: rows[0].pending,
      storesCount: rows[0].stores,
    };
  }

  @Get('/v1/stores')
  async listStores(@Headers() headers: Record<string, string | undefined>) {
    const claims = await this.auth.require(headers);
    const tenant = toTenant(claims);
    return this.db.withTenant(tenant, async (client) => {
      // Zero WHERE clauses — PostgreSQL FORCE RLS filters strictly by JWT tenant hierarchy!
      const storesRes = await client.query(`
        SELECT s.id, s.partner_id, p.name AS partner_name, s.code, s.name, s.city, s.manager_name
        FROM stores s
        JOIN partners p ON p.id = s.partner_id
        ORDER BY s.id ASC
      `);
      const roleCheck = await client.query(`
        SELECT current_user AS db_user,
               current_setting('app.tenant_role', true) AS rls_role,
               current_setting('app.partner_id', true) AS rls_partner_id,
               current_setting('app.store_id', true) AS rls_store_id
      `);
      return {
        tenantContext: tenant,
        rlsProof: roleCheck.rows[0],
        stores: storesRes.rows,
      };
    });
  }

  @Get('/v1/stores/:storeId/bom-variance')
  async getBomVariance(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') rawPeriod: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    const tenant = toTenant(claims);
    const period = periodUpToNow(rawPeriod);
    return this.db.withTenant(tenant, (client) => this.computeStoreAnalysis(client, storeId, period));
  }

  @Get('/v1/stores/:storeId/bom-variance/export.csv')
  async exportBomCsv(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') rawPeriod: unknown,
    @Headers() headers: Record<string, string | undefined>,
    @Res() res: Response,
  ) {
    const claims = await this.auth.require(headers);
    const period = periodUpToNow(rawPeriod);
    const analysis = await this.db.withTenant(toTenant(claims), (client) =>
      this.computeStoreAnalysis(client, storeId, period),
    );
    const csv = exportBomVarianceCsv(analysis.store.code, period, analysis.explosion.rows);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="chaincore-bom-${analysis.store.code}-${period}.csv"`,
    );
    res.send(csv);
  }

  @Post('/v1/pos-sales')
  async recordPosSale(
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    const body = readBody(rawBody, ['storeId', 'periodYm', 'menuItemId', 'qtySold', 'promoDiscountVnd']);
    const storeId = positiveInt(body, 'storeId');
    const menuItemId = positiveInt(body, 'menuItemId');
    const qtySold = positiveInt(body, 'qtySold');
    const promo = body.promoDiscountVnd === undefined ? 0 : quantity(body, 'promoDiscountVnd');
    if (!Number.isInteger(promo)) throw new BadRequestException('promoDiscountVnd must be a whole number');
    const periodYm = periodUpToNow(body.periodYm);

    const sale = await this.change(claims, async (client) => {
      const store = await this.requireStore(client, storeId);
      await this.requireOpenPeriod(client, storeId, periodYm);
      const menu = await client.query(
        `SELECT m.code, p.retail_price_vnd
         FROM menu_items m LEFT JOIN (${PRICES_IN_MONTH_SQL}) p ON p.menu_item_id = m.id WHERE m.id = $2`,
        [periodYm, menuItemId],
      );
      if (menu.rows.length === 0) {
        throw new NotFoundException(`Menu item ${menuItemId} not found`);
      }
      const { code, retail_price_vnd: price } = menu.rows[0];
      if (!price) throw new ConflictException(`${code} is not sold in ${periodYm}`);
      const res = await client.query(
        `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd, promo_discount_vnd)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [store.partnerId, storeId, periodYm, menuItemId, qtySold, Number(price) * qtySold, promo],
      );
      const inserted = res.rows[0];
      await this.kafka.enqueue(client, 'chaincore.pos.recorded', `store-${storeId}`, {
        saleId: inserted.id,
        partnerId: store.partnerId,
        storeId,
        menuItemId,
        qtySold,
        grossVnd: Number(inserted.gross_vnd),
        actor: claims.email,
      });
      return inserted;
    });

    return { sale };
  }

  @Put('/v1/stores/:storeId/inventory-audits')
  async upsertInventoryAudit(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    // Received goods are not part of a count: only a confirmed delivery changes them.
    const body = readBody(rawBody, ['periodYm', 'ingredientId', 'openingQty', 'closingQty']);
    const ingredientId = positiveInt(body, 'ingredientId');
    const opening = quantity(body, 'openingQty');
    const closing = quantity(body, 'closingQty');
    const periodYm = periodUpToNow(body.periodYm);

    return this.change(claims, async (client) => {
      const store = await this.requireStore(client, storeId);
      await this.requireOpenPeriod(client, storeId, periodYm);
      const auditRes = await client.query(
        `INSERT INTO inventory_audits (partner_id, store_id, period_ym, ingredient_id, opening_qty, received_qty, closing_qty, audited_at)
         VALUES ($1, $2, $3, $4, $5, 0, $6, NOW())
         ON CONFLICT (store_id, period_ym, ingredient_id)
         DO UPDATE SET opening_qty = EXCLUDED.opening_qty,
                       closing_qty = EXCLUDED.closing_qty,
                       audited_at = NOW()
         RETURNING *`,
        [store.partnerId, storeId, periodYm, ingredientId, opening, closing],
      );
      const analysis = await this.computeStoreAnalysis(client, storeId, periodYm);
      const { brandCompliant, maxShrinkagePct, shrinkageAlertsCount } = analysis.explosion;
      const scope = { partnerId: store.partnerId, storeId, storeCode: store.code };
      await this.kafka.enqueue(client, 'chaincore.audit.updated', `store-${storeId}`, {
        ...scope,
        ingredientId,
        brandCompliant,
        maxShrinkagePct,
        actor: claims.email,
      });
      if (shrinkageAlertsCount > 0) {
        await this.kafka.enqueue(client, 'chaincore.shrinkage.alert', `store-${storeId}`, {
          ...scope,
          period: periodYm,
          maxShrinkagePct,
          alertsCount: shrinkageAlertsCount,
        });
      }
      return { audit: auditRes.rows[0], analysis };
    });
  }

  @Post('/v1/stores/:storeId/royalties/settle')
  async settleRoyalty(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') rawPeriod: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    if (!canSettleRoyalty(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ or Regional Partner can settle monthly royalties');
    }
    const period = periodUpToNow(rawPeriod);
    if (rawPeriod === undefined || period === currentPeriod()) {
      throw new BadRequestException('Only a month that has ended can be settled, for example ?period=2026-11');
    }

    const invoice = await this.change(claims, async (client) => {
      // Serialize concurrent settle requests for the same store atomically
      await client.query(`SELECT pg_advisory_xact_lock($1)`, [storeLockKey(storeId)]);

      // Before the analysis, which is the stored one as long as there is an invoice: a void may commit in between.
      const existing = await client.query(
        `SELECT id, invoice_code FROM royalty_invoices
         WHERE store_id = $1 AND period_ym = $2 AND status <> 'VOIDED'`,
        [storeId, period],
      );
      if (existing.rows.length > 0) {
        throw new ConflictException(`Active royalty invoice ${existing.rows[0].invoice_code} already exists for ${period}`);
      }
      await this.requireCheckedDeliveries(client, storeId, period);
      const analysis = await this.computeStoreAnalysis(client, storeId, period);

      const seqRes = await client.query(`SELECT nextval('royalty_invoice_seq') AS seq`);
      const code = `ROY-${analysis.store.code}-${period}-${String(seqRes.rows[0].seq).padStart(4, '0')}`;
      const r = analysis.royaltyPreview;

      const res = await client.query(
        `INSERT INTO royalty_invoices (
          invoice_code, partner_id, store_id, period_ym, settled_by,
          gross_sales_vnd, approved_promo_vnd, net_sales_vnd,
          royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd,
          brand_compliant, max_shrinkage_pct, status, paid_at, due_on
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::date + $18::int)
        RETURNING *`,
        [
          code,
          Number(analysis.store.partner_id),
          storeId,
          period,
          claims.email,
          r.grossSalesVnd,
          r.approvedPromoVnd,
          r.netSalesVnd,
          r.royaltyFeeVnd,
          r.marketingFundVnd,
          r.complianceRebateVnd,
          r.totalDueVnd,
          analysis.explosion.brandCompliant,
          analysis.explosion.maxShrinkagePct,
          // Without any sales and minimum there is nothing to pay.
          r.totalDueVnd > 0 ? 'ISSUED' : 'PAID',
          r.totalDueVnd > 0 ? null : new Date(),
          today(),
          analysis.store.payment_term_days,
        ],
      );
      const { rates, audits, explosion, royaltyPreview } = analysis;
      await client.query(`INSERT INTO invoice_analyses (invoice_id, analysis) VALUES ($1, $2)`, [
        res.rows[0].id,
        JSON.stringify({ rates, audits, explosion, royaltyPreview }),
      ]);
      await this.kafka.enqueue(client, 'chaincore.royalty.settled', code, {
        action: 'ISSUED',
        invoiceCode: code,
        partnerId: Number(analysis.store.partner_id),
        storeId,
        storeCode: analysis.store.code,
        totalDueVnd: r.totalDueVnd,
        brandCompliant: analysis.explosion.brandCompliant,
        actor: claims.email,
      });
      return res.rows[0];
    });

    return { invoice };
  }

  @Get('/v1/supply-orders')
  async listSupplyOrders(@Headers() headers: Record<string, string | undefined>) {
    const claims = await this.auth.require(headers);
    const tenant = toTenant(claims);
    return this.db.withTenant(tenant, async (client) => {
      // Zero WHERE clauses — PostgreSQL FORCE RLS filters supply_orders by tenant!
      const ordersRes = await client.query(`
        SELECT so.*, s.code AS store_code, s.name AS store_name
        FROM supply_orders so
        JOIN stores s ON s.id = so.store_id
        ORDER BY so.created_at DESC, so.id DESC
      `);

      const orderIds = ordersRes.rows.map((r) => Number(r.id));
      const itemsByOrder = new Map<number, unknown[]>();
      if (orderIds.length > 0) {
        const itemsRes = await client.query(
          `SELECT soi.*, FLOOR(COALESCE(soi.qty_checked, soi.qty_received) * soi.unit_cost_vnd + 0.5)::bigint AS received_vnd,
             i.code AS ingredient_code, i.name AS ingredient_name, i.unit
           FROM supply_order_items soi
           JOIN ingredients i ON i.id = soi.ingredient_id
           WHERE soi.supply_order_id = ANY($1::int[])
           ORDER BY soi.ingredient_id ASC`,
          [orderIds],
        );
        for (const it of itemsRes.rows) {
          const oid = Number(it.supply_order_id);
          const arr = itemsByOrder.get(oid) ?? [];
          arr.push(it);
          itemsByOrder.set(oid, arr);
        }
      }

      return {
        tenantContext: tenant,
        orders: ordersRes.rows.map((o) => ({
          ...o,
          items: itemsByOrder.get(Number(o.id)) ?? [],
        })),
      };
    });
  }

  @Post('/v1/supply-orders')
  async createSupplyOrder(
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    const body = readBody(rawBody, ['storeId', 'periodYm', 'notes', 'items']);
    const storeId = positiveInt(body, 'storeId');
    const notes = text(body, 'notes', 0, 500);
    const periodYm = periodUpToNow(body.periodYm);
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
      throw new BadRequestException('items must be a list of 1 to 100 lines');
    }
    const items: SupplyOrderLineInput[] = body.items.map((raw) => {
      const line = readBody(raw, ['ingredientId', 'qtyOrdered']);
      return { ingredientId: positiveInt(line, 'ingredientId'), qtyOrdered: quantity(line, 'qtyOrdered') };
    });

    const catalogRes = await this.db.appPool.query(
      `SELECT id, code, name, unit, unit_cost_vnd, min_order_qty FROM ingredients WHERE active ORDER BY id`,
    );
    let calculated;
    try {
      calculated = calculateSupplyOrder(
        items,
        catalogRes.rows.map((r) => ({
          id: Number(r.id),
          code: r.code,
          name: r.name,
          unit: r.unit,
          unitCostVnd: Number(r.unit_cost_vnd),
          minOrderQty: Number(r.min_order_qty),
        })),
      );
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid supply order');
    }

    const order = await this.change(claims, async (client) => {
      const store = await this.requireStore(client, storeId);
      const seqRes = await client.query(`SELECT nextval('supply_order_seq') AS seq`);
      const orderCode = `SUP-${periodYm.slice(0, 4)}-${String(seqRes.rows[0].seq).padStart(4, '0')}`;
      const orderRes = await client.query(
        `INSERT INTO supply_orders (order_code, partner_id, store_id, period_ym, status, total_cost_vnd, notes, created_by)
         VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7)
         RETURNING *`,
        [orderCode, store.partnerId, storeId, periodYm, calculated.totalCostVnd, notes || null, claims.email],
      );
      const created = orderRes.rows[0];
      for (const line of calculated.lines) {
        await client.query(
          `INSERT INTO supply_order_items (supply_order_id, ingredient_id, qty_ordered, unit_cost_vnd, subtotal_vnd)
           VALUES ($1, $2, $3, $4, $5)`,
          [created.id, line.ingredientId, line.qtyOrdered, line.unitCostVnd, line.subtotalVnd],
        );
      }
      await this.kafka.enqueue(client, 'chaincore.supply.updated', orderCode, {
        action: 'CREATED',
        orderCode,
        partnerId: store.partnerId,
        storeId,
        totalCostVnd: calculated.totalCostVnd,
        actor: claims.email,
      });
      return { ...created, items: calculated.lines };
    });

    return { order };
  }

  @Post('/v1/supply-orders/:id/dispatch')
  @HttpCode(200)
  async dispatchSupplyOrder(
    @Param('id', ParseIntPipe) id: number,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    if (!isHqRole(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ Central Kitchen can dispatch supply orders');
    }

    const order = await this.change(claims, async (client) => {
      const lockRes = await client.query(
        `SELECT * FROM supply_orders WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Supply order ${id} not found`);
      }
      const current = lockRes.rows[0];
      if (!canTransitionSupplyOrder(current.status as SupplyOrderStatus, 'DISPATCHED')) {
        throw new ConflictException(`Cannot dispatch supply order ${current.order_code} from status ${current.status}`);
      }
      const res = await client.query(
        `UPDATE supply_orders SET status = 'DISPATCHED', dispatched_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id],
      );
      await this.kafka.enqueue(client, 'chaincore.supply.updated', current.order_code, {
        action: 'DISPATCHED',
        orderCode: current.order_code,
        partnerId: Number(current.partner_id),
        storeId: Number(current.store_id),
        actor: claims.email,
      });
      return res.rows[0];
    });

    return { order };
  }

  /** Whoever sees the order can cancel it until the kitchen sends it. After that HQ decides, who has the goods. */
  @Post('/v1/supply-orders/:id/cancel')
  @HttpCode(200)
  async cancelSupplyOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    const body = readBody(rawBody, ['reason', 'status']);
    const reason = text(body, 'reason', 3, 500);
    const order = await this.change(claims, async (client) => {
      const lockRes = await client.query(`SELECT * FROM supply_orders WHERE id = $1 FOR UPDATE`, [id]);
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Supply order ${id} not found or hidden by PostgreSQL RLS`);
      }
      const current = lockRes.rows[0];
      if (!canTransitionSupplyOrder(current.status as SupplyOrderStatus, 'CANCELLED')) {
        throw new ConflictException(`Cannot cancel supply order ${current.order_code} from status ${current.status}`);
      }
      // Optional: the status the sender saw. Goods that have left in the meantime are another matter.
      if (body.status !== undefined && body.status !== current.status) {
        throw new ConflictException(`Supply order ${current.order_code} is ${current.status} by now. Please check it again`);
      }
      if (current.status === 'DISPATCHED' && !isHqRole(claims.role)) {
        throw new ConflictException(`Supply order ${current.order_code} is on its way. Only HQ can still cancel it`);
      }
      const res = await client.query(
        `UPDATE supply_orders SET status = 'CANCELLED', cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3
         WHERE id = $1 RETURNING *`,
        [id, claims.email, reason],
      );
      await this.kafka.enqueue(client, 'chaincore.supply.updated', current.order_code, {
        action: 'CANCELLED',
        orderCode: current.order_code,
        partnerId: Number(current.partner_id),
        storeId: Number(current.store_id),
        actor: claims.email,
      });
      return res.rows[0];
    });

    return { order };
  }

  /** Books what arrived. Without `items` that is everything; a shortage needs a note. */
  @Post('/v1/supply-orders/:id/deliver')
  @HttpCode(200)
  async deliverSupplyOrder(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    const body = readBody(rawBody ?? {}, ['items', 'note']);
    const note = text(body, 'note', 0, 500);
    const received = body.items === undefined ? null : this.readReceived(body.items);

    return this.change(claims, async (client) => {
      const lockRes = await client.query(
        `SELECT * FROM supply_orders WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Supply order ${id} not found or hidden by PostgreSQL RLS`);
      }
      const current = lockRes.rows[0];
      if (!canTransitionSupplyOrder(current.status as SupplyOrderStatus, 'DELIVERED')) {
        throw new ConflictException(
          `Cannot deliver supply order ${current.order_code} from status ${current.status}`,
        );
      }

      // Goods count from the day they arrive: the month of the order may be over, with its stock counted.
      const storeId = Number(current.store_id);
      const period = currentPeriod();
      await this.requireOpenPeriod(client, storeId, period);

      const delivery = this.matchLines((await this.orderLines(client, id)).ordered, received);
      if (delivery.lines.every((l) => l.qtyReceived === 0)) {
        throw new BadRequestException('Nothing arrived: HQ can cancel the order');
      }
      if (delivery.short && note.length < 3) {
        throw new BadRequestException('note must say why less has arrived than was ordered');
      }

      for (const line of delivery.lines) {
        await client.query(`UPDATE supply_order_items SET qty_received = $3 WHERE supply_order_id = $1 AND ingredient_id = $2`, [
          id,
          line.ingredientId,
          line.qtyReceived,
        ]);
        await this.addToStock(client, current, period, line.ingredientId, line.qtyReceived);
      }

      const updRes = await client.query(
        `UPDATE supply_orders SET status = 'DELIVERED', delivered_at = NOW(), period_ym = $2, received_by = $3, delivery_note = $4,
           checked_by = CASE WHEN $5 THEN $3 END, checked_at = CASE WHEN $5 THEN NOW() END
         WHERE id = $1 RETURNING *`,
        [id, period, claims.email, note || null, isHqRole(claims.role)],
      );
      const order = updRes.rows[0];
      const creditedLines = delivery.lines.filter((l) => l.qtyReceived > 0).length;
      await this.kafka.enqueue(client, 'chaincore.supply.delivered', order.order_code, {
        orderCode: order.order_code,
        partnerId: Number(order.partner_id),
        storeId,
        periodYm: period,
        totalCostVnd: Number(order.total_cost_vnd),
        creditedLines,
        short: delivery.short,
        actor: claims.email,
      });
      return { order, creditedLines };
    });
  }

  /**
   * HQ says what a delivery really was. The stock follows, and the statement of the store stays next to it.
   * Less received looks like less used, which can earn a rebate, so a shortage waits for this before the month is settled.
   */
  @Post('/v1/supply-orders/:id/check')
  @HttpCode(200)
  async checkDelivery(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = await this.auth.require(headers);
    if (!isHqRole(claims.role)) throw new ForbiddenException('Only Franchisor HQ can check a delivery');
    const body = readBody(rawBody, ['items', 'note', 'checkedAt']);
    const note = text(body, 'note', 0, 500);
    if (body.checkedAt === undefined) throw new BadRequestException('checkedAt must be the time of the last check, or null');
    const checked = this.readReceived(body.items);

    const order = await this.change(claims, async (client) => {
      const lockRes = await client.query(`SELECT * FROM supply_orders WHERE id = $1 FOR UPDATE`, [id]);
      if (lockRes.rows.length === 0) throw new NotFoundException(`Supply order ${id} not found`);
      const current = lockRes.rows[0];
      if (current.status !== 'DELIVERED') {
        throw new ConflictException(`Supply order ${current.order_code} is ${current.status}, not DELIVERED`);
      }
      // The form may be older than the check of a colleague, and would take it back.
      if ((current.checked_at?.toISOString() ?? null) !== body.checkedAt) {
        throw new ConflictException(`Supply order ${current.order_code} has been checked in the meantime. Please look at it again`);
      }
      await this.requireOpenPeriod(client, Number(current.store_id), current.period_ym);

      const { ordered, counted } = await this.orderLines(client, id);
      const changes = this.matchLines(ordered, checked).lines.map((line) => {
        const before = counted.get(line.ingredientId)!;
        return { ingredientId: line.ingredientId, before, after: line.qtyReceived };
      });
      if (changes.some((l) => l.before !== l.after) && note.length < 3) {
        throw new BadRequestException('note must say why the quantity is corrected');
      }
      for (const { ingredientId, before, after } of changes) {
        await client.query(`UPDATE supply_order_items SET qty_checked = $3 WHERE supply_order_id = $1 AND ingredient_id = $2`, [
          id,
          ingredientId,
          after,
        ]);
        await this.addToStock(client, current, current.period_ym, ingredientId, after - before);
      }
      const res = await client.query(
        `UPDATE supply_orders SET checked_by = $2, checked_at = NOW(), check_note = COALESCE($3, check_note) WHERE id = $1 RETURNING *`,
        [id, claims.email, note || null],
      );
      await this.kafka.enqueue(client, 'chaincore.supply.updated', current.order_code, {
        action: 'CHECKED',
        orderCode: current.order_code,
        partnerId: Number(current.partner_id),
        storeId: Number(current.store_id),
        changes,
        actor: claims.email,
      });
      return res.rows[0];
    });

    return { order };
  }

  private readReceived(raw: unknown): ReceivedLine[] {
    if (!Array.isArray(raw) || raw.length > 100) throw new BadRequestException('items must be a list of at most 100 lines');
    return raw.map((item) => {
      const line = readBody(item, ['ingredientId', 'qtyReceived']);
      return { ingredientId: positiveInt(line, 'ingredientId'), qtyReceived: quantity(line, 'qtyReceived') };
    });
  }

  private matchLines(ordered: SupplyOrderLineInput[], received: ReceivedLine[] | null) {
    try {
      return receiveSupplyOrder(ordered, received);
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid delivery');
    }
  }

  /** The lines of an order, and what is in the stock for each of them so far. */
  private async orderLines(client: PoolClient, orderId: number) {
    const res = await client.query(
      `SELECT ingredient_id, qty_ordered, COALESCE(qty_checked, qty_received, 0) AS counted FROM supply_order_items
       WHERE supply_order_id = $1 ORDER BY ingredient_id ASC`,
      [orderId],
    );
    return {
      ordered: res.rows.map((i) => ({ ingredientId: Number(i.ingredient_id), qtyOrdered: Number(i.qty_ordered) })),
      counted: new Map<number, number>(res.rows.map((i) => [Number(i.ingredient_id), Number(i.counted)])),
    };
  }

  /** The caller has made sure that the month is open. */
  private async addToStock(client: PoolClient, order: any, period: string, ingredientId: number, qty: number): Promise<void> {
    if (qty === 0) return;
    const res = await client.query(
      `INSERT INTO inventory_audits (partner_id, store_id, period_ym, ingredient_id, opening_qty, received_qty, closing_qty, audited_at)
       VALUES ($1, $2, $3, $4, 0, $5, NULL, NOW())
       ON CONFLICT (store_id, period_ym, ingredient_id)
       DO UPDATE SET received_qty = inventory_audits.received_qty + EXCLUDED.received_qty, audited_at = NOW()
       RETURNING received_qty`,
      [Number(order.partner_id), Number(order.store_id), period, ingredientId, qty],
    );
    // In the first release a count could overwrite what had arrived.
    if (Number(res.rows[0].received_qty) < 0) {
      throw new ConflictException(`The stock of ingredient ${ingredientId} in ${period} does not contain this delivery`);
    }
  }

  private async requireCheckedDeliveries(client: PoolClient, storeId: number, period: string): Promise<void> {
    const res = await client.query(
      `SELECT order_code FROM supply_orders o
       WHERE store_id = $1 AND period_ym = $2 AND status = 'DELIVERED' AND checked_at IS NULL
         AND EXISTS (SELECT 1 FROM supply_order_items i WHERE i.supply_order_id = o.id AND i.qty_received < i.qty_ordered)
       ORDER BY id`,
      [storeId, period],
    );
    if (res.rows.length > 0) {
      const codes = res.rows.map((r) => r.order_code).join(', ');
      throw new ConflictException(`HQ has to check what is missing from ${codes} before ${period} can be settled`);
    }
  }

  @Get('/v1/events')
  async listStreamEvents(@Headers() headers: Record<string, string | undefined>) {
    const claims = await this.auth.require(headers);
    const tenant = toTenant(claims);
    const events = await this.db.withTenant(tenant, async (client) => {
      // Zero WHERE clauses — PostgreSQL FORCE RLS isolates stream_events_log per tenant!
      const res = await client.query(
        `SELECT id, topic, event_key, partner_id, store_id, payload_json, transport, consumed_at
         FROM stream_events_log ORDER BY id DESC LIMIT 40`,
      );
      return res.rows;
    });
    return { redpandaConnected: this.kafka.connected, tenantContext: tenant, events };
  }

  @Get('/v1/events/stream')
  async streamEvents(
    @Headers() headers: Record<string, string | undefined>,
    @Res() res: Response,
  ) {
    const claims = await this.auth.require(headers);
    this.sse.subscribe(claims, res);
  }
}
