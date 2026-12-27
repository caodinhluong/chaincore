import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { RlsDbService, TenantContext, SETTLED_EARLY_SQL } from './db/rls.service';
import {
  AuthClaims,
  NO_USER_HASH,
  canSettleRoyalty,
  extractBearerToken,
  hashPassword,
  isHqRole,
  needsRehash,
  signJwt,
  verifyJwt,
  verifyPassword,
} from './engines/auth.engine';
import { BomRecipeLine, computeBomVariance } from './engines/bom.engine';
import { exportBomVarianceCsv, exportRoyaltiesCsv } from './engines/csv.engine';
import { periodUpToNow, positiveInt, quantity, readBody, text } from './engines/input.engine';
import { LoginThrottle } from './engines/login-throttle.engine';
import { currentPeriod } from './engines/period.engine';
import { computeRoyaltySettlement } from './engines/royalty.engine';
import {
  calculateSupplyOrder,
  canTransitionSupplyOrder,
  type SupplyOrderLineInput,
  type SupplyOrderStatus,
} from './engines/supply.engine';
import { SseEventService } from './events/sse.service';
import { KafkaStreamService } from './kafka/kafka.service';

/** One advisory lock per store: whoever settles a month holds it alone, whoever books into a month shares it. */
const storeLockKey = (storeId: number) => 77000 + storeId;

@Controller()
export class AppController {
  private readonly loginThrottle = new LoginThrottle();

  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(KafkaStreamService) private readonly kafka: KafkaStreamService,
    @Inject(SseEventService) private readonly sse: SseEventService,
  ) {}

  private requireAuth(headers: Record<string, string | undefined>, queryToken?: unknown): AuthClaims {
    const token = extractBearerToken(headers['authorization']) || (typeof queryToken === 'string' ? queryToken.trim() : null);
    if (!token) {
      throw new UnauthorizedException('Missing Bearer JWT token');
    }
    const claims = verifyJwt(token);
    if (!claims) {
      throw new UnauthorizedException('Invalid or expired JWT token');
    }
    return claims;
  }

  private toTenant(claims: AuthClaims): TenantContext {
    return {
      role: claims.role,
      partnerId: claims.partnerId,
      storeId: claims.storeId,
    };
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

  private async computeStoreAnalysis(client: PoolClient, storeId: number, period: string) {
    const storeRes = await client.query(
      `SELECT s.*, p.name AS partner_name, p.royalty_rate, p.marketing_rate, p.min_royalty_floor_vnd
       FROM stores s JOIN partners p ON p.id = s.partner_id WHERE s.id = $1`,
      [storeId],
    );
    if (storeRes.rows.length === 0) {
      throw new NotFoundException(`Store ${storeId} not found or hidden by PostgreSQL RLS`);
    }

    const salesRes = await client.query(
      `SELECT menu_item_id, SUM(qty_sold)::bigint AS qty_sold, SUM(gross_vnd)::bigint AS gross_vnd, SUM(promo_discount_vnd)::bigint AS promo_vnd
       FROM pos_sales WHERE store_id = $1 AND period_ym = $2 GROUP BY menu_item_id`,
      [storeId, period],
    );

    const recipeRes = await client.query(`
      SELECT r.menu_item_id, r.ingredient_id, i.code AS ingredient_code, i.name AS ingredient_name, i.unit, i.unit_cost_vnd, r.qty_per_unit
      FROM bom_recipes r JOIN ingredients i ON i.id = r.ingredient_id
    `);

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

    return { store, period, audits, explosion, royaltyPreview };
  }

  @Get('/health')
  async health() {
    const rlsRes = await this.db.adminPool.query(
      `SELECT COUNT(*)::int AS cnt FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename IN ('partners','stores','pos_sales','inventory_audits','royalty_invoices','supply_orders','stream_events_log')`,
    );
    const roleRes = await this.db.adminPool.query(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'chaincore_app'`,
    );
    const storesCnt = await this.db.withTenant({ role: 'HQ', partnerId: null, storeId: null }, (c) =>
      c.query('SELECT COUNT(*)::int AS cnt FROM stores'),
    );
    const roleMeta = roleRes.rows[0] || { rolname: 'chaincore_app', rolsuper: false, rolbypassrls: false };
    return {
      status: 'ok',
      version: '2.0.0',
      database: 'connected',
      rlsPoliciesActive: rlsRes.rows[0].cnt,
      appRole: roleMeta.rolname,
      appRoleIsSuperuser: Boolean(roleMeta.rolsuper),
      appRoleBypassRls: Boolean(roleMeta.rolbypassrls),
      redpandaConnected: this.kafka.connected,
      storesCount: storesCnt.rows[0].cnt,
    };
  }

  @Post('/v1/auth/login')
  @HttpCode(200)
  async login(@Body() rawBody: unknown, @Req() req: Request) {
    const body = readBody(rawBody, ['email', 'password']);
    const email = text(body, 'email', 1, 254).toLowerCase();
    const password = body.password;
    if (typeof password !== 'string' || password.length === 0 || password.length > 1024) {
      throw new BadRequestException('Email and password are required');
    }

    // Per address against trying many accounts; then per account and address, so a stranger cannot lock somebody out.
    const accountKey = `${req.ip} ${email}`;
    const wait = this.loginThrottle.take(`${req.ip}`, 30) || this.loginThrottle.take(accountKey, 5);
    if (wait > 0) {
      req.res?.setHeader('Retry-After', String(wait));
      throw new HttpException(`Too many sign-in attempts, please wait ${wait} seconds`, 429);
    }

    const res = await this.db.adminPool.query(
      `SELECT id, email, display_name, password_hash, role, partner_id, store_id FROM users WHERE LOWER(email) = $1`,
      [email],
    );
    const u = res.rows[0];
    const valid = await verifyPassword(password, u?.password_hash ?? NO_USER_HASH);
    if (!u || !valid) {
      throw new UnauthorizedException('Invalid email or password');
    }
    this.loginThrottle.clear(accountKey);
    if (needsRehash(u.password_hash)) {
      await this.db.adminPool.query(`UPDATE users SET password_hash = $2 WHERE id = $1 AND password_hash = $3`, [
        u.id,
        await hashPassword(password),
        u.password_hash,
      ]);
    }

    const userPayload = {
      sub: Number(u.id),
      email: u.email as string,
      displayName: u.display_name as string,
      role: u.role as 'HQ' | 'PARTNER' | 'STORE',
      partnerId: u.partner_id !== null ? Number(u.partner_id) : null,
      storeId: u.store_id !== null ? Number(u.store_id) : null,
    };
    const token = signJwt(userPayload);
    return {
      token,
      user: {
        id: userPayload.sub,
        email: userPayload.email,
        displayName: userPayload.displayName,
        role: userPayload.role,
        partnerId: userPayload.partnerId,
        storeId: userPayload.storeId,
      },
    };
  }

  @Get('/v1/auth/me')
  async me(@Headers() headers: Record<string, string | undefined>) {
    const claims = this.requireAuth(headers);
    return {
      user: {
        id: claims.sub,
        email: claims.email,
        displayName: claims.displayName,
        role: claims.role,
        partnerId: claims.partnerId,
        storeId: claims.storeId,
      },
    };
  }

  @Get('/v1/stores')
  async listStores(@Headers() headers: Record<string, string | undefined>) {
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);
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

  @Get('/v1/catalog')
  async getCatalog(@Headers() headers: Record<string, string | undefined>) {
    this.requireAuth(headers);
    const items = await this.db.appPool.query(`SELECT * FROM menu_items ORDER BY id`);
    const ings = await this.db.appPool.query(`SELECT * FROM ingredients ORDER BY id`);
    const recipes = await this.db.appPool.query(`
      SELECT r.menu_item_id, m.name AS menu_name, r.ingredient_id, i.code AS ingredient_code, i.name AS ingredient_name, i.unit, i.unit_cost_vnd, r.qty_per_unit
      FROM bom_recipes r
      JOIN menu_items m ON m.id = r.menu_item_id
      JOIN ingredients i ON i.id = r.ingredient_id
      ORDER BY r.menu_item_id, r.ingredient_id
    `);
    return {
      menuItems: items.rows,
      ingredients: ings.rows,
      bomRecipes: recipes.rows,
    };
  }

  @Patch('/v1/catalog/bom')
  async updateBomRecipe(
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    if (!isHqRole(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ can modify standardized BOM recipes');
    }
    const body = readBody(rawBody, ['menuItemId', 'ingredientId', 'qtyPerUnit']);
    const menuItemId = positiveInt(body, 'menuItemId');
    const ingredientId = positiveInt(body, 'ingredientId');
    const qty = quantity(body, 'qtyPerUnit');
    if (qty === 0) throw new BadRequestException('qtyPerUnit must be more than 0');
    const res = await this.db.withTenant(this.toTenant(claims), (client) =>
      client.query(
        `UPDATE bom_recipes SET qty_per_unit = $3
         WHERE menu_item_id = $1 AND ingredient_id = $2
         RETURNING *`,
        [menuItemId, ingredientId, qty],
      ),
    );
    if (res.rows.length === 0) {
      throw new NotFoundException('BOM recipe entry not found');
    }
    return { recipe: res.rows[0] };
  }

  @Get('/v1/stores/:storeId/bom-variance')
  async getBomVariance(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') rawPeriod: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);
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
    const claims = this.requireAuth(headers);
    const period = periodUpToNow(rawPeriod);
    const analysis = await this.db.withTenant(this.toTenant(claims), (client) =>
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
    const claims = this.requireAuth(headers);
    const body = readBody(rawBody, ['storeId', 'periodYm', 'menuItemId', 'qtySold', 'promoDiscountVnd']);
    const storeId = positiveInt(body, 'storeId');
    const menuItemId = positiveInt(body, 'menuItemId');
    const qtySold = positiveInt(body, 'qtySold');
    const promo = body.promoDiscountVnd === undefined ? 0 : quantity(body, 'promoDiscountVnd');
    if (!Number.isInteger(promo)) throw new BadRequestException('promoDiscountVnd must be a whole number');
    const periodYm = periodUpToNow(body.periodYm);

    const inserted = await this.db.withTenant(this.toTenant(claims), async (client) => {
      const store = await this.requireStore(client, storeId);
      await this.requireOpenPeriod(client, storeId, periodYm);
      const menu = await client.query(`SELECT retail_price_vnd FROM menu_items WHERE id = $1`, [menuItemId]);
      if (menu.rows.length === 0) {
        throw new NotFoundException(`Menu item ${menuItemId} not found`);
      }
      const res = await client.query(
        `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd, promo_discount_vnd)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [store.partnerId, storeId, periodYm, menuItemId, qtySold, Number(menu.rows[0].retail_price_vnd) * qtySold, promo],
      );
      return res.rows[0];
    });

    const scope = { partnerId: Number(inserted.partner_id), storeId };
    const transport = await this.kafka.publish(
      'chaincore.pos.recorded',
      `store-${storeId}`,
      {
        saleId: inserted.id,
        ...scope,
        menuItemId,
        qtySold,
        grossVnd: Number(inserted.gross_vnd),
        actor: claims.email,
      },
      scope,
    );

    return { sale: inserted, eventTransport: transport };
  }

  @Put('/v1/stores/:storeId/inventory-audits')
  async upsertInventoryAudit(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    // Received goods are not part of a count: only a confirmed delivery changes them.
    const body = readBody(rawBody, ['periodYm', 'ingredientId', 'openingQty', 'closingQty']);
    const ingredientId = positiveInt(body, 'ingredientId');
    const opening = quantity(body, 'openingQty');
    const closing = quantity(body, 'closingQty');
    const periodYm = periodUpToNow(body.periodYm);

    const { audit, analysis } = await this.db.withTenant(this.toTenant(claims), async (client) => {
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
      return { audit: auditRes.rows[0], analysis: await this.computeStoreAnalysis(client, storeId, periodYm) };
    });

    const { brandCompliant, maxShrinkagePct, shrinkageAlertsCount } = analysis.explosion;
    const scope = { partnerId: Number(audit.partner_id), storeId };
    const storeCode = analysis.store.code;
    const transport = await this.kafka.publish(
      'chaincore.audit.updated',
      `store-${storeId}`,
      { ...scope, storeCode, ingredientId, brandCompliant, maxShrinkagePct, actor: claims.email },
      scope,
    );
    if (shrinkageAlertsCount > 0) {
      await this.kafka.publish(
        'chaincore.shrinkage.alert',
        `store-${storeId}`,
        { ...scope, storeCode, period: periodYm, maxShrinkagePct, alertsCount: shrinkageAlertsCount },
        scope,
      );
    }

    return { audit, analysis, eventTransport: transport };
  }

  @Post('/v1/stores/:storeId/royalties/settle')
  async settleRoyalty(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') rawPeriod: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    if (!canSettleRoyalty(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ or Regional Partner can settle monthly royalties');
    }
    const tenant = this.toTenant(claims);
    const period = periodUpToNow(rawPeriod);
    if (rawPeriod === undefined || period === currentPeriod()) {
      throw new BadRequestException('Only a month that has ended can be settled, for example ?period=2026-11');
    }

    const { invoice, storeCode, partnerId, brandCompliant, totalDueVnd } =
      await this.db.withTenant(tenant, async (client) => {
        // Serialize concurrent settle requests for the same store atomically
        await client.query(`SELECT pg_advisory_xact_lock($1)`, [storeLockKey(storeId)]);

        const analysis = await this.computeStoreAnalysis(client, storeId, period);
        const existing = await client.query(
          `SELECT id, invoice_code FROM royalty_invoices
           WHERE store_id = $1 AND period_ym = $2 AND status <> 'VOIDED'`,
          [storeId, period],
        );
        if (existing.rows.length > 0) {
          throw new ConflictException(
            `Active royalty invoice ${existing.rows[0].invoice_code} already exists for store ${analysis.store.code} (${period})`,
          );
        }

        const seqRes = await client.query(`SELECT nextval('royalty_invoice_seq') AS seq`);
        const code = `ROY-${analysis.store.code}-${period}-${String(seqRes.rows[0].seq).padStart(4, '0')}`;
        const r = analysis.royaltyPreview;

        const res = await client.query(
          `INSERT INTO royalty_invoices (
            invoice_code, partner_id, store_id, period_ym, status, settled_by,
            gross_sales_vnd, approved_promo_vnd, net_sales_vnd,
            royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd,
            brand_compliant, max_shrinkage_pct
          )
          VALUES ($1,$2,$3,$4,'ISSUED',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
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
          ],
        );
        return {
          invoice: res.rows[0],
          storeCode: analysis.store.code as string,
          partnerId: Number(analysis.store.partner_id),
          brandCompliant: analysis.explosion.brandCompliant,
          totalDueVnd: r.totalDueVnd,
        };
      });

    const transport = await this.kafka.publish(
      'chaincore.royalty.settled',
      invoice.invoice_code,
      {
        action: 'ISSUED',
        invoiceCode: invoice.invoice_code,
        partnerId,
        storeId,
        storeCode,
        totalDueVnd,
        brandCompliant,
        actor: claims.email,
      },
      { partnerId, storeId },
    );

    return { invoice, eventTransport: transport };
  }

  @Get('/v1/royalties')
  async listRoyalties(@Headers() headers: Record<string, string | undefined>) {
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);
    return this.db.withTenant(tenant, async (client) => {
      // Zero WHERE clauses — PostgreSQL FORCE RLS filters strictly by tenant hierarchy!
      const res = await client.query(`
        SELECT ri.*, ${SETTLED_EARLY_SQL} AS settled_early, s.code AS store_code, s.name AS store_name
        FROM royalty_invoices ri
        JOIN stores s ON s.id = ri.store_id
        ORDER BY ri.settled_at DESC, ri.id DESC
      `);
      return { tenantContext: tenant, invoices: res.rows };
    });
  }

  @Get('/v1/royalties/export.csv')
  async exportRoyalties(
    @Headers() headers: Record<string, string | undefined>,
    @Res() res: Response,
  ) {
    const claims = this.requireAuth(headers);
    const { invoices } = await this.db.withTenant(this.toTenant(claims), async (client) => {
      const r = await client.query(`
        SELECT ri.*, s.code AS store_code, s.name AS store_name
        FROM royalty_invoices ri
        JOIN stores s ON s.id = ri.store_id
        ORDER BY ri.settled_at DESC, ri.id DESC
      `);
      return { invoices: r.rows };
    });
    const csv = exportRoyaltiesCsv(invoices);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="chaincore-royalty-invoices.csv"');
    res.send(csv);
  }

  @Post('/v1/royalties/:id/pay')
  @HttpCode(200)
  async payRoyaltyInvoice(
    @Param('id', ParseIntPipe) id: number,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    // The one who is owed the money confirms that it has arrived.
    if (!isHqRole(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ can confirm that a royalty invoice has been paid');
    }
    const tenant = this.toTenant(claims);

    const updated = await this.db.withTenant(tenant, async (client) => {
      const lockRes = await client.query(
        `SELECT * FROM royalty_invoices WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Royalty invoice ${id} not found or hidden by PostgreSQL RLS`);
      }
      const inv = lockRes.rows[0];
      if (inv.status !== 'ISSUED' && inv.status !== 'DISPUTED') {
        throw new ConflictException(`Invoice ${inv.invoice_code} is already ${inv.status}`);
      }
      const res = await client.query(
        `UPDATE royalty_invoices SET status = 'PAID', paid_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id],
      );
      return res.rows[0];
    });

    const transport = await this.kafka.publish(
      'chaincore.royalty.settled',
      updated.invoice_code,
      {
        action: 'PAID',
        invoiceCode: updated.invoice_code,
        partnerId: Number(updated.partner_id),
        storeId: Number(updated.store_id),
        totalDueVnd: Number(updated.total_due_vnd),
        actor: claims.email,
      },
      { partnerId: Number(updated.partner_id), storeId: Number(updated.store_id) },
    );

    return { invoice: updated, eventTransport: transport };
  }

  @Post('/v1/royalties/:id/dispute')
  @HttpCode(200)
  async disputeRoyaltyInvoice(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    const reason = text(readBody(rawBody, ['reason']), 'reason', 3, 500);

    const updated = await this.db.withTenant(this.toTenant(claims), async (client) => {
      const lockRes = await client.query(
        `SELECT * FROM royalty_invoices WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Royalty invoice ${id} not found or hidden by PostgreSQL RLS`);
      }
      const inv = lockRes.rows[0];
      if (inv.status !== 'ISSUED') {
        throw new ConflictException(`Only ISSUED invoices can be disputed (current: ${inv.status})`);
      }
      const res = await client.query(
        `UPDATE royalty_invoices SET status = 'DISPUTED', dispute_reason = $2
         WHERE id = $1 RETURNING *`,
        [id, reason],
      );
      return res.rows[0];
    });

    return { invoice: updated };
  }

  @Post('/v1/royalties/:id/void')
  @HttpCode(200)
  async voidRoyaltyInvoice(
    @Param('id', ParseIntPipe) id: number,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    if (!isHqRole(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ can void royalty invoices');
    }

    const updated = await this.db.withTenant(this.toTenant(claims), async (client) => {
      const lockRes = await client.query(
        `SELECT *, ${SETTLED_EARLY_SQL} AS settled_early FROM royalty_invoices WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Royalty invoice ${id} not found`);
      }
      const inv = lockRes.rows[0];
      // A paid invoice is final, unless it closes a month that was still going on when it was made.
      if (inv.status === 'VOIDED' || (inv.status === 'PAID' && !inv.settled_early)) {
        throw new ConflictException(`Cannot void invoice ${inv.invoice_code} with status ${inv.status}`);
      }
      const res = await client.query(
        `UPDATE royalty_invoices SET status = 'VOIDED' WHERE id = $1 RETURNING *`,
        [id],
      );
      return res.rows[0];
    });

    // The month is open again, which every console showing it has to learn.
    const scope = { partnerId: Number(updated.partner_id), storeId: Number(updated.store_id) };
    const transport = await this.kafka.publish(
      'chaincore.royalty.settled',
      updated.invoice_code,
      { action: 'VOIDED', invoiceCode: updated.invoice_code, ...scope, actor: claims.email },
      scope,
    );

    return { invoice: updated, eventTransport: transport };
  }

  @Get('/v1/supply-orders')
  async listSupplyOrders(@Headers() headers: Record<string, string | undefined>) {
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);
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
          `SELECT soi.*, i.code AS ingredient_code, i.name AS ingredient_name, i.unit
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
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);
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
      `SELECT id, code, name, unit, unit_cost_vnd FROM ingredients ORDER BY id`,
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
        })),
      );
    } catch (err) {
      throw new BadRequestException(err instanceof Error ? err.message : 'Invalid supply order');
    }

    const created = await this.db.withTenant(tenant, async (client) => {
      const store = await this.requireStore(client, storeId);
      const seqRes = await client.query(`SELECT nextval('supply_order_seq') AS seq`);
      const orderCode = `SUP-${periodYm.slice(0, 4)}-${String(seqRes.rows[0].seq).padStart(4, '0')}`;
      const orderRes = await client.query(
        `INSERT INTO supply_orders (order_code, partner_id, store_id, period_ym, status, total_cost_vnd, notes, created_by)
         VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7)
         RETURNING *`,
        [orderCode, store.partnerId, storeId, periodYm, calculated.totalCostVnd, notes || null, claims.email],
      );
      const order = orderRes.rows[0];
      for (const line of calculated.lines) {
        await client.query(
          `INSERT INTO supply_order_items (supply_order_id, ingredient_id, qty_ordered, unit_cost_vnd, subtotal_vnd)
           VALUES ($1, $2, $3, $4, $5)`,
          [order.id, line.ingredientId, line.qtyOrdered, line.unitCostVnd, line.subtotalVnd],
        );
      }
      return { ...order, items: calculated.lines };
    });

    return { order: created };
  }

  @Post('/v1/supply-orders/:id/dispatch')
  @HttpCode(200)
  async dispatchSupplyOrder(
    @Param('id', ParseIntPipe) id: number,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    if (!isHqRole(claims.role)) {
      throw new ForbiddenException('Only Franchisor HQ Central Kitchen can dispatch supply orders');
    }

    const updated = await this.db.withTenant(this.toTenant(claims), async (client) => {
      const lockRes = await client.query(
        `SELECT * FROM supply_orders WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (lockRes.rows.length === 0) {
        throw new NotFoundException(`Supply order ${id} not found`);
      }
      const order = lockRes.rows[0];
      if (!canTransitionSupplyOrder(order.status as SupplyOrderStatus, 'DISPATCHED')) {
        throw new ConflictException(`Cannot dispatch supply order ${order.order_code} from status ${order.status}`);
      }
      const res = await client.query(
        `UPDATE supply_orders SET status = 'DISPATCHED', dispatched_at = NOW()
         WHERE id = $1 RETURNING *`,
        [id],
      );
      return res.rows[0];
    });

    return { order: updated };
  }

  @Post('/v1/supply-orders/:id/deliver')
  @HttpCode(200)
  async deliverSupplyOrder(
    @Param('id', ParseIntPipe) id: number,
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);

    const { order, creditedLines } = await this.db.withTenant(tenant, async (client) => {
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

      const itemsRes = await client.query(
        `SELECT ingredient_id, qty_ordered FROM supply_order_items
         WHERE supply_order_id = $1 ORDER BY ingredient_id ASC`,
        [id],
      );

      for (const item of itemsRes.rows) {
        await client.query(
          `INSERT INTO inventory_audits (partner_id, store_id, period_ym, ingredient_id, opening_qty, received_qty, closing_qty, audited_at)
           VALUES ($1, $2, $3, $4, 0, $5, NULL, NOW())
           ON CONFLICT (store_id, period_ym, ingredient_id)
           DO UPDATE SET received_qty = inventory_audits.received_qty + EXCLUDED.received_qty,
                         audited_at = NOW()`,
          [
            Number(current.partner_id),
            storeId,
            period,
            Number(item.ingredient_id),
            Number(item.qty_ordered),
          ],
        );
      }

      const updRes = await client.query(
        `UPDATE supply_orders SET status = 'DELIVERED', delivered_at = NOW(), period_ym = $2
         WHERE id = $1 RETURNING *`,
        [id, period],
      );
      return { order: updRes.rows[0], creditedLines: itemsRes.rows.length };
    });

    const transport = await this.kafka.publish(
      'chaincore.supply.delivered',
      order.order_code,
      {
        orderCode: order.order_code,
        partnerId: Number(order.partner_id),
        storeId: Number(order.store_id),
        periodYm: order.period_ym,
        totalCostVnd: Number(order.total_cost_vnd),
        creditedLines,
        actor: claims.email,
      },
      { partnerId: Number(order.partner_id), storeId: Number(order.store_id) },
    );

    return { order, creditedLines, eventTransport: transport };
  }

  @Get('/v1/events')
  async listStreamEvents(@Headers() headers: Record<string, string | undefined>) {
    const claims = this.requireAuth(headers);
    const tenant = this.toTenant(claims);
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
  streamEvents(
    @Headers() headers: Record<string, string | undefined>,
    @Query('token') token: unknown,
    @Res() res: Response,
  ) {
    const claims = this.requireAuth(headers, token);
    this.sse.subscribe(this.toTenant(claims), res);
  }
}
