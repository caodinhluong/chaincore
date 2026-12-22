import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Param,
  ParseIntPipe,
  Post,
  Query,
} from '@nestjs/common';
import { RlsDbService, TenantContext, TenantRole } from './db/rls.service';
import { BomRecipeLine, computeBomVariance } from './engines/bom.engine';
import { computeRoyaltySettlement } from './engines/royalty.engine';
import { KafkaStreamService } from './kafka/kafka.service';

@Controller()
export class AppController {
  constructor(
    private readonly db: RlsDbService,
    private readonly kafka: KafkaStreamService,
  ) {}

  private parseTenant(headers: Record<string, string | undefined>): TenantContext {
    const rawRole = (headers['x-tenant-role'] || 'HQ').toUpperCase();
    const role: TenantRole =
      rawRole === 'PARTNER' || rawRole === 'STORE' ? rawRole : 'HQ';
    const partnerId = headers['x-partner-id'] ? Number(headers['x-partner-id']) : null;
    const storeId = headers['x-store-id'] ? Number(headers['x-store-id']) : null;
    return {
      role,
      partnerId: Number.isFinite(partnerId) ? partnerId : null,
      storeId: Number.isFinite(storeId) ? storeId : null,
    };
  }

  @Get('/health')
  async health() {
    const rlsRes = await this.db.adminPool.query(
      `SELECT COUNT(*)::int AS cnt FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('partners','stores','pos_sales','inventory_audits','royalty_invoices')`,
    );
    const storesCnt = await this.db.withTenant({ role: 'HQ', partnerId: null, storeId: null }, (c) =>
      c.query('SELECT COUNT(*)::int AS cnt FROM stores'),
    );
    return {
      status: 'ok',
      database: 'connected',
      rlsPoliciesActive: rlsRes.rows[0].cnt,
      appRole: 'chaincore_app (NOSUPERUSER)',
      redpandaConnected: this.kafka.connected,
      storesCount: storesCnt.rows[0].cnt,
    };
  }

  // Returns ONLY tenants/stores visible to the caller via PostgreSQL RLS (zero WHERE clauses!)
  @Get('/v1/stores')
  async listStores(@Headers() headers: Record<string, string | undefined>) {
    const tenant = this.parseTenant(headers);
    return this.db.withTenant(tenant, async (client) => {
      const storesRes = await client.query(`
        SELECT s.id, s.partner_id, p.name AS partner_name, s.code, s.name, s.city, s.manager_name
        FROM stores s
        JOIN partners p ON p.id = s.partner_id
        ORDER BY s.id ASC
      `);
      const roleCheck = await client.query(`SELECT current_user AS db_user, current_setting('app.tenant_role', true) AS rls_role`);
      return {
        tenantContext: tenant,
        rlsProof: roleCheck.rows[0],
        stores: storesRes.rows,
      };
    });
  }

  @Get('/v1/catalog')
  async getCatalog() {
    const items = await this.db.appPool.query(`SELECT * FROM menu_items ORDER BY id`);
    const ings = await this.db.appPool.query(`SELECT * FROM ingredients ORDER BY id`);
    const recipes = await this.db.appPool.query(`
      SELECT r.menu_item_id, m.name AS menu_name, r.ingredient_id, i.code AS ingredient_code, i.name AS ingredient_name, i.unit, r.qty_per_unit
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

  @Get('/v1/stores/:storeId/bom-variance')
  async getBomVariance(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') period = '2026-12',
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const tenant = this.parseTenant(headers);
    const data = await this.db.withTenant(tenant, async (client) => {
      // RLS automatically hides store if caller is from a different partner/store!
      const storeRes = await client.query(
        `SELECT s.*, p.name AS partner_name, p.royalty_rate, p.marketing_rate, p.min_royalty_floor_vnd
         FROM stores s JOIN partners p ON p.id = s.partner_id WHERE s.id = $1`,
        [storeId],
      );
      if (storeRes.rows.length === 0) {
        throw new NotFoundException(`Store ${storeId} not found or blocked by PostgreSQL RLS`);
      }

      const salesRes = await client.query(
        `SELECT menu_item_id, SUM(qty_sold)::int AS qty_sold, SUM(gross_vnd)::bigint AS gross_vnd, SUM(promo_discount_vnd)::bigint AS promo_vnd
         FROM pos_sales WHERE store_id = $1 AND period_ym = $2 GROUP BY menu_item_id`,
        [storeId, period],
      );

      const recipeRes = await client.query(`
        SELECT r.menu_item_id, r.ingredient_id, i.code AS ingredient_code, i.name AS ingredient_name, i.unit, i.unit_cost_vnd, r.qty_per_unit
        FROM bom_recipes r JOIN ingredients i ON i.id = r.ingredient_id
      `);

      const auditRes = await client.query(
        `SELECT ingredient_id, opening_qty, received_qty, closing_qty
         FROM inventory_audits WHERE store_id = $1 AND period_ym = $2`,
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

      const explosion = computeBomVariance(
        salesRes.rows.map((s) => ({ menuItemId: Number(s.menu_item_id), qtySold: Number(s.qty_sold) })),
        recipeLines,
        auditRes.rows.map((a) => ({
          ingredientId: Number(a.ingredient_id),
          openingQty: Number(a.opening_qty),
          receivedQty: Number(a.received_qty),
          closingQty: Number(a.closing_qty),
        })),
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

      return { store, period, explosion, royaltyPreview };
    });

    if (data.explosion.shrinkageAlertsCount > 0) {
      await this.kafka.publish('chaincore.shrinkage.alert', `store-${storeId}`, {
        storeId,
        storeCode: data.store.code,
        period,
        maxShrinkagePct: data.explosion.maxShrinkagePct,
        alertsCount: data.explosion.shrinkageAlertsCount,
      });
    }

    return data;
  }

  @Post('/v1/pos-sales')
  async recordPosSale(
    @Body()
    body: {
      partnerId: number;
      storeId: number;
      periodYm?: string;
      menuItemId: number;
      qtySold: number;
      promoDiscountVnd?: number;
    },
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const tenant = this.parseTenant(headers);
    if (!body.storeId || !body.menuItemId || !body.qtySold || body.qtySold <= 0) {
      throw new BadRequestException('storeId, menuItemId, and positive qtySold are required');
    }

    const periodYm = body.periodYm || '2026-12';
    try {
      const inserted = await this.db.withTenant(tenant, async (client) => {
        const menu = await client.query(`SELECT retail_price_vnd FROM menu_items WHERE id = $1`, [
          body.menuItemId,
        ]);
        if (menu.rows.length === 0) {
          throw new NotFoundException(`Menu item ${body.menuItemId} not found`);
        }
        const gross = Number(menu.rows[0].retail_price_vnd) * body.qtySold;
        const promo = Math.max(0, Number(body.promoDiscountVnd || 0));

        // PostgreSQL RLS WITH CHECK enforces that a Store/Partner CANNOT insert into another tenant's store!
        const res = await client.query(
          `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd, promo_discount_vnd)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [body.partnerId, body.storeId, periodYm, body.menuItemId, body.qtySold, gross, promo],
        );
        return res.rows[0];
      });

      const transport = await this.kafka.publish('chaincore.pos.recorded', `store-${body.storeId}`, {
        saleId: inserted.id,
        storeId: body.storeId,
        menuItemId: body.menuItemId,
        qtySold: body.qtySold,
        grossVnd: Number(inserted.gross_vnd),
      });

      return { sale: inserted, eventTransport: transport };
    } catch (err: unknown) {
      const pgCode = (err as { code?: string })?.code;
      if (pgCode === '42501') {
        throw new ForbiddenException(
          'Cross-tenant write blocked by PostgreSQL Row-Level Security (SQLSTATE 42501)',
        );
      }
      throw err;
    }
  }

  @Post('/v1/stores/:storeId/royalties/settle')
  async settleRoyalty(
    @Param('storeId', ParseIntPipe) storeId: number,
    @Query('period') period = '2026-12',
    @Headers() headers: Record<string, string | undefined>,
  ) {
    const tenant = this.parseTenant(headers);
    const analysis = await this.getBomVariance(storeId, period, headers);
    const r = analysis.royaltyPreview;
    const code = `ROY-${analysis.store.code}-${period}-${Date.now().toString().slice(-4)}`;

    const invoice = await this.db.withTenant(tenant, async (client) => {
      const res = await client.query(
        `INSERT INTO royalty_invoices (
          invoice_code, partner_id, store_id, period_ym,
          gross_sales_vnd, approved_promo_vnd, net_sales_vnd,
          royalty_fee_vnd, marketing_fund_vnd, compliance_rebate_vnd, total_due_vnd,
          brand_compliant, max_shrinkage_pct
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        RETURNING *`,
        [
          code,
          analysis.store.partner_id,
          storeId,
          period,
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
      return res.rows[0];
    });

    const transport = await this.kafka.publish('chaincore.royalty.settled', code, {
      invoiceCode: code,
      storeId,
      storeCode: analysis.store.code,
      totalDueVnd: r.totalDueVnd,
      brandCompliant: analysis.explosion.brandCompliant,
    });

    return { invoice, eventTransport: transport };
  }

  @Get('/v1/royalties')
  async listRoyalties(@Headers() headers: Record<string, string | undefined>) {
    const tenant = this.parseTenant(headers);
    return this.db.withTenant(tenant, async (client) => {
      // Zero WHERE clauses — PostgreSQL RLS filters strictly by tenant hierarchy!
      const res = await client.query(`
        SELECT ri.*, s.code AS store_code, s.name AS store_name
        FROM royalty_invoices ri
        JOIN stores s ON s.id = ri.store_id
        ORDER BY ri.settled_at DESC
      `);
      return { tenantContext: tenant, invoices: res.rows };
    });
  }

  @Get('/v1/events')
  async listStreamEvents() {
    const res = await this.db.adminPool.query(
      `SELECT id, topic, event_key, payload_json, transport, consumed_at
       FROM stream_events_log ORDER BY id DESC LIMIT 30`,
    );
    return { redpandaConnected: this.kafka.connected, events: res.rows };
  }
}
