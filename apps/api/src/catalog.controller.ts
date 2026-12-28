import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { AdminService } from './admin.service';
import { AuthService } from './auth.service';
import { INGREDIENTS_IN_USE_SQL, PRICES_IN_MONTH_SQL, RECIPES_IN_MONTH_SQL } from './db/recipes';
import { RlsDbService } from './db/rls.service';
import { type Body as Fields, code, given, percent, periodFromNow, positiveInt, quantity, readBody, text, wholeAmount } from './engines/input.engine';
import { currentPeriod } from './engines/period.engine';

type RequestHeaders = Record<string, string | undefined>;

const LIMITS = ['minOrderQty', 'alertPct', 'rebatePct'];

/** Orders are rounded to two decimals, so the smallest one must not have more. */
function readMinOrder(body: Fields): number {
  const value = quantity(body, 'minOrderQty');
  if (Math.round(value * 100) / 100 !== value) throw new BadRequestException('minOrderQty must have at most two decimals');
  return value;
}

/** Both limits together, because one is only right next to the other. */
function readTolerance(body: Fields): [number, number] | null {
  if (body.alertPct === undefined && body.rebatePct === undefined) return null;
  const limits: [number, number] = [percent(body, 'alertPct'), percent(body, 'rebatePct')];
  if (limits[1] > limits[0]) throw new BadRequestException('rebatePct must not be more than alertPct');
  return limits;
}

/** Ingredients, menu items and recipes: read by everybody, written by HQ, here and in the policies of the database. */
@Controller()
export class CatalogController {
  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AdminService) private readonly admin: AdminService,
  ) {}

  /** The catalog as it is this month, all prices, and the changes of recipes that are planned for later months. */
  @Get('/v1/catalog')
  async getCatalog(@Headers() headers: RequestHeaders) {
    await this.auth.require(headers);
    const month = currentPeriod();
    const lines = (source: string, condition: string) =>
      this.db.appPool.query(
        `SELECT r.menu_item_id, m.name AS menu_name, r.ingredient_id, i.code AS ingredient_code, i.name AS ingredient_name,
           i.unit, i.unit_cost_vnd, r.qty_per_unit, r.effective_from
         FROM ${source} r
         JOIN menu_items m ON m.id = r.menu_item_id
         JOIN ingredients i ON i.id = r.ingredient_id
         WHERE ${condition}
         ORDER BY r.menu_item_id, r.ingredient_id, r.effective_from`,
        [month],
      );
    return {
      // retail_price_vnd is the one of this month, 0 when the item is not sold.
      menuItems: (
        await this.db.appPool.query(
          `SELECT m.*, COALESCE(p.retail_price_vnd, 0) AS retail_price_vnd
           FROM menu_items m LEFT JOIN (${PRICES_IN_MONTH_SQL}) p ON p.menu_item_id = m.id ORDER BY m.id`,
          [month],
        )
      ).rows,
      menuPrices: (await this.db.appPool.query(`SELECT * FROM menu_item_prices ORDER BY menu_item_id, effective_from`)).rows,
      ingredients: (await this.db.appPool.query(`SELECT * FROM ingredients ORDER BY id`)).rows,
      bomRecipes: (await lines(`(${RECIPES_IN_MONTH_SQL})`, 'r.qty_per_unit > 0')).rows,
      plannedRecipes: (await lines('bom_recipes', 'r.effective_from > $1')).rows,
    };
  }

  @Post('/v1/admin/ingredients')
  async createIngredient(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['code', 'name', 'unit', 'unitCostVnd', ...LIMITS]);
    const values = [
      code(body, 'code'),
      text(body, 'name', 2, 120),
      text(body, 'unit', 1, 20),
      wholeAmount(body, 'unitCostVnd'),
      given(body, 'minOrderQty', () => readMinOrder(body)) ?? 100,
      ...(readTolerance(body) ?? [8, 5]),
    ];
    return this.admin.change(claims, `added ingredient ${values[0]}`, async (c) => {
      const res = await c.query(
        `INSERT INTO ingredients (code, name, unit, unit_cost_vnd, min_order_qty, alert_pct, rebate_pct)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        values,
      );
      return { ingredient: res.rows[0] };
    });
  }

  /** The unit stays: recipes, counts and orders are in it. */
  @Patch('/v1/admin/ingredients/:id')
  async updateIngredient(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: RequestHeaders,
  ) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['name', 'unitCostVnd', 'active', ...LIMITS]);
    const name = given(body, 'name', () => text(body, 'name', 2, 120));
    const cost = given(body, 'unitCostVnd', () => wholeAmount(body, 'unitCostVnd'));
    const minOrderQty = given(body, 'minOrderQty', () => readMinOrder(body));
    const [alertPct, rebatePct] = readTolerance(body) ?? [null, null];
    const { active } = body;
    if (active !== undefined && typeof active !== 'boolean') throw new BadRequestException('active must be true or false');
    return this.admin.change(claims, `changed ingredient ${id}: ${JSON.stringify(body)}`, async (c) => {
      if (active === false) await this.requireUnused(c, id);
      const res = await c.query(
        `UPDATE ingredients SET name = COALESCE($2, name), unit_cost_vnd = COALESCE($3, unit_cost_vnd),
           active = COALESCE($4, active), min_order_qty = COALESCE($5, min_order_qty),
           alert_pct = COALESCE($6, alert_pct), rebate_pct = COALESCE($7, rebate_pct)
         WHERE id = $1 RETURNING *`,
        [id, name, cost, active ?? null, minOrderQty, alertPct, rebatePct],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Ingredient ${id} not found`);
      return { ingredient: res.rows[0] };
    });
  }

  /** Stores have to count what is in the recipe of an item they sell, so they must be able to order it. */
  private async requireUnused(c: PoolClient, ingredientId: number): Promise<void> {
    const res = await c.query(`SELECT DISTINCT menu_code FROM (${INGREDIENTS_IN_USE_SQL}) u WHERE ingredient_id = $2`, [
      currentPeriod(),
      ingredientId,
    ]);
    if (res.rows.length > 0) {
      throw new ConflictException(`Still in the recipe of ${res.rows.map((r) => r.menu_code).join(', ')}`);
    }
  }

  private async requireOrderable(c: PoolClient, menuItemId: number): Promise<void> {
    const res = await c.query(
      `SELECT DISTINCT ingredient_code FROM (${INGREDIENTS_IN_USE_SQL}) u WHERE menu_item_id = $2 AND NOT active`,
      [currentPeriod(), menuItemId],
    );
    if (res.rows.length > 0) {
      const codes = res.rows.map((r) => r.ingredient_code).join(', ');
      throw new ConflictException(`Its recipe has ingredients that are no longer in use: ${codes}`);
    }
  }

  /** The item is sold from the running month on. */
  @Post('/v1/admin/menu-items')
  async createMenuItem(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['code', 'name', 'category', 'retailPriceVnd']);
    const values = [
      code(body, 'code'),
      text(body, 'name', 2, 120),
      text(body, 'category', 2, 60),
    ];
    const price = positiveInt(body, 'retailPriceVnd');
    return this.admin.change(claims, `added menu item ${values[0]}`, async (c) => {
      const res = await c.query(
        `INSERT INTO menu_items (code, name, category) VALUES ($1, $2, $3) RETURNING *`,
        values,
      );
      await this.setPrice(c, res.rows[0].id, currentPeriod(), price);
      return { menuItem: res.rows[0] };
    });
  }

  @Patch('/v1/admin/menu-items/:id')
  async updateMenuItem(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: RequestHeaders,
  ) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['name', 'category']);
    const name = given(body, 'name', () => text(body, 'name', 2, 120));
    const category = given(body, 'category', () => text(body, 'category', 2, 60));
    return this.admin.change(claims, `changed menu item ${id}: ${JSON.stringify(body)}`, async (c) => {
      const res = await c.query(
        `UPDATE menu_items SET name = COALESCE($2, name), category = COALESCE($3, category) WHERE id = $1 RETURNING *`,
        [id, name, category],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Menu item ${id} not found`);
      return { menuItem: res.rows[0] };
    });
  }

  /** The price from a month on, or null to stop selling the item. Ended months keep theirs. */
  @Patch('/v1/admin/menu-items/:id/price')
  async updatePrice(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: RequestHeaders,
  ) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['retailPriceVnd', 'effectiveFrom']);
    const price = body.retailPriceVnd === null ? 0 : positiveInt(body, 'retailPriceVnd');
    const from = periodFromNow(body.effectiveFrom, 'effectiveFrom');
    return this.admin.change(claims, `changed the price of menu item ${id}: ${JSON.stringify(body)}`, async (c) => {
      const known = await c.query(`SELECT 1 FROM menu_items WHERE id = $1`, [id]);
      if (known.rows.length === 0) throw new NotFoundException(`Menu item ${id} not found`);
      const res = await this.setPrice(c, id, from, price);
      if (price > 0) await this.requireOrderable(c, id);
      return { price: res.rows[0] };
    });
  }

  private setPrice(c: PoolClient, id: number, from: string, price: number) {
    return c.query(
      `INSERT INTO menu_item_prices (menu_item_id, effective_from, retail_price_vnd) VALUES ($1, $2, $3)
       ON CONFLICT (menu_item_id, effective_from) DO UPDATE SET retail_price_vnd = EXCLUDED.retail_price_vnd
       RETURNING *`,
      [id, from, price],
    );
  }

  /** Withdraws a planned price. What applies already can only be changed. */
  @Delete('/v1/admin/menu-items/:id/price/:from')
  @HttpCode(204)
  async withdrawPrice(
    @Param('id', ParseIntPipe) id: number,
    @Param('from') from: string,
    @Headers() headers: RequestHeaders,
  ): Promise<void> {
    const claims = await this.admin.requireHq(headers);
    const month = periodFromNow(from, 'from');
    await this.admin.change(claims, `withdrew the price of menu item ${id} from ${month}`, async (c) => {
      const res = await c.query(`DELETE FROM menu_item_prices WHERE menu_item_id = $1 AND effective_from = $2`, [id, month]);
      if (res.rowCount === 0) throw new NotFoundException('There is no such plan');
    });
  }

  /** Withdraws a planned change of a recipe. What applies already can only be changed. */
  @Delete('/v1/catalog/bom/:menuItemId/:ingredientId/:from')
  @HttpCode(204)
  async withdrawRecipe(
    @Param('menuItemId', ParseIntPipe) menuItemId: number,
    @Param('ingredientId', ParseIntPipe) ingredientId: number,
    @Param('from') from: string,
    @Headers() headers: RequestHeaders,
  ): Promise<void> {
    const claims = await this.admin.requireHq(headers);
    const month = periodFromNow(from, 'from');
    const what = `withdrew ingredient ${ingredientId} of menu item ${menuItemId} from ${month}`;
    await this.admin.change(claims, what, async (c) => {
      const res = await c.query(
        `DELETE FROM bom_recipes WHERE menu_item_id = $1 AND ingredient_id = $2 AND effective_from = $3`,
        [menuItemId, ingredientId, month],
      );
      if (res.rowCount === 0) throw new NotFoundException('There is no such plan');
    });
  }

  /** Adds, changes or (with null) takes out an ingredient from a month on. Months that have ended keep their recipe. */
  @Patch('/v1/catalog/bom')
  async updateBomRecipe(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['menuItemId', 'ingredientId', 'qtyPerUnit', 'effectiveFrom']);
    const menuItemId = positiveInt(body, 'menuItemId');
    const ingredientId = positiveInt(body, 'ingredientId');
    const qty = body.qtyPerUnit === null ? 0 : quantity(body, 'qtyPerUnit');
    if (qty === 0 && body.qtyPerUnit !== null) {
      throw new BadRequestException('qtyPerUnit must be more than 0, or null to take the ingredient out');
    }
    const from = periodFromNow(body.effectiveFrom, 'effectiveFrom');
    return this.admin.change(claims, `changed a recipe: ${JSON.stringify(body)}`, async (c) => {
      const known = await c.query(
        `SELECT i.active, EXISTS (SELECT 1 FROM bom_recipes r WHERE r.menu_item_id = m.id AND r.ingredient_id = i.id) AS listed
         FROM menu_items m, ingredients i WHERE m.id = $1 AND i.id = $2`,
        [menuItemId, ingredientId],
      );
      if (known.rows.length === 0) throw new NotFoundException('Menu item or ingredient not found');
      if (qty === 0 && !known.rows[0].listed) throw new NotFoundException('The ingredient is not in this recipe');
      if (qty > 0 && !known.rows[0].active) throw new ConflictException('This ingredient is no longer in use');
      const res = await c.query(
        `INSERT INTO bom_recipes (menu_item_id, ingredient_id, effective_from, qty_per_unit) VALUES ($1, $2, $3, $4)
         ON CONFLICT (menu_item_id, ingredient_id, effective_from) DO UPDATE SET qty_per_unit = EXCLUDED.qty_per_unit
         RETURNING *`,
        [menuItemId, ingredientId, from, qty],
      );
      return { recipe: res.rows[0] };
    });
  }
}
