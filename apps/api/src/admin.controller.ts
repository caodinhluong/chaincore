import crypto from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Headers,
  Inject,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { AdminService } from './admin.service';
import { toTenant } from './auth.service';
import { RlsDbService } from './db/rls.service';
import { hashPassword, temporaryPassword, type TenantRole } from './engines/auth.engine';
import { type Body as Fields, code, days, email, given, positiveInt, rate, readBody, text, wholeAmount } from './engines/input.engine';

type RequestHeaders = Record<string, string | undefined>;

const PARTNER = 'id, code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd, payment_term_days';
const PARTNER_FIELDS = ['name', 'region', 'royaltyRate', 'marketingRate', 'minRoyaltyFloorVnd', 'paymentTermDays'];
const STORE = 'id, partner_id, code, name, city, manager_name';
const USER = 'id, email, display_name, role, partner_id, store_id, disabled_at, must_change_password, created_at';

/** Partners, stores and accounts. All of it belongs to HQ, here and in the policies of the database. */
@Controller('/v1/admin')
export class AdminController {
  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(AdminService) private readonly admin: AdminService,
  ) {}

  @Get()
  async overview(@Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    return this.db.withTenant(toTenant(claims), async (c) => ({
      partners: (await c.query(`SELECT ${PARTNER} FROM partners ORDER BY id`)).rows,
      stores: (await c.query(`SELECT ${STORE} FROM stores ORDER BY id`)).rows,
      users: (await c.query(`SELECT ${USER} FROM users ORDER BY id`)).rows,
    }));
  }

  @Post('partners')
  async createPartner(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['code', ...PARTNER_FIELDS]);
    const values = [
      code(body, 'code'),
      text(body, 'name', 2, 120),
      text(body, 'region', 2, 120),
      rate(body, 'royaltyRate'),
      rate(body, 'marketingRate'),
      wholeAmount(body, 'minRoyaltyFloorVnd'),
      given(body, 'paymentTermDays', () => days(body, 'paymentTermDays')) ?? 15,
    ];
    return this.admin.change(claims, `added partner ${values[0]}`, async (c) => {
      const res = await c.query(
        `INSERT INTO partners (code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd, payment_term_days)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${PARTNER}`,
        values,
      );
      return { partner: res.rows[0] };
    });
  }

  @Patch('partners/:id')
  async updatePartner(
    @Param('id', ParseIntPipe) id: number,
    @Body() rawBody: unknown,
    @Headers() headers: RequestHeaders,
  ) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, PARTNER_FIELDS);
    const values = [
      given(body, 'name', () => text(body, 'name', 2, 120)),
      given(body, 'region', () => text(body, 'region', 2, 120)),
      given(body, 'royaltyRate', () => rate(body, 'royaltyRate')),
      given(body, 'marketingRate', () => rate(body, 'marketingRate')),
      given(body, 'minRoyaltyFloorVnd', () => wholeAmount(body, 'minRoyaltyFloorVnd')),
      given(body, 'paymentTermDays', () => days(body, 'paymentTermDays')),
    ];
    return this.admin.change(claims, `changed partner ${id}: ${JSON.stringify(body)}`, async (c) => {
      const res = await c.query(
        `UPDATE partners SET name = COALESCE($2, name), region = COALESCE($3, region),
           royalty_rate = COALESCE($4, royalty_rate), marketing_rate = COALESCE($5, marketing_rate),
           min_royalty_floor_vnd = COALESCE($6, min_royalty_floor_vnd),
           payment_term_days = COALESCE($7, payment_term_days)
         WHERE id = $1 RETURNING ${PARTNER}`,
        [id, ...values],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Partner ${id} not found`);
      return { partner: res.rows[0] };
    });
  }

  @Post('stores')
  async createStore(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['partnerId', 'code', 'name', 'city', 'managerName']);
    const values = [
      positiveInt(body, 'partnerId'),
      code(body, 'code'),
      text(body, 'name', 2, 120),
      text(body, 'city', 2, 120),
      text(body, 'managerName', 2, 120),
    ];
    return this.admin.change(claims, `added store ${values[1]}`, async (c) => {
      const res = await c.query(
        `INSERT INTO stores (partner_id, code, name, city, manager_name) VALUES ($1, $2, $3, $4, $5) RETURNING ${STORE}`,
        values,
      );
      return { store: res.rows[0] };
    });
  }

  /** A store stays with its partner: its sales, counts and invoices belong to that partner. */
  @Patch('stores/:id')
  async updateStore(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['name', 'city', 'managerName']);
    const values = ['name', 'city', 'managerName'].map((f) => given(body, f, () => text(body, f, 2, 120)));
    return this.admin.change(claims, `changed store ${id}: ${JSON.stringify(body)}`, async (c) => {
      const res = await c.query(
        `UPDATE stores SET name = COALESCE($2, name), city = COALESCE($3, city), manager_name = COALESCE($4, manager_name)
         WHERE id = $1 RETURNING ${STORE}`,
        [id, ...values],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Store ${id} not found`);
      return { store: res.rows[0] };
    });
  }

  /** What an account may see. The partner of a store account is that of the store, never one from the request. */
  private async readScope(c: PoolClient, body: Fields): Promise<[TenantRole, number | null, number | null]> {
    const { role } = body;
    const refuse = (field: string) => {
      if (body[field] !== undefined && body[field] !== null) {
        throw new BadRequestException(`${field} does not belong to an account with the role ${role}`);
      }
    };
    if (role === 'HQ') {
      refuse('partnerId');
      refuse('storeId');
      return [role, null, null];
    }
    if (role === 'PARTNER') {
      refuse('storeId');
      const partnerId = positiveInt(body, 'partnerId');
      const res = await c.query(`SELECT 1 FROM partners WHERE id = $1`, [partnerId]);
      if (res.rows.length === 0) throw new NotFoundException(`Partner ${partnerId} not found`);
      return [role, partnerId, null];
    }
    if (role === 'STORE') {
      refuse('partnerId');
      const storeId = positiveInt(body, 'storeId');
      const res = await c.query(`SELECT partner_id FROM stores WHERE id = $1`, [storeId]);
      if (res.rows.length === 0) throw new NotFoundException(`Store ${storeId} not found`);
      return [role, res.rows[0].partner_id, storeId];
    }
    throw new BadRequestException('role must be HQ, PARTNER or STORE');
  }

  @Post('users')
  async createUser(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['email', 'displayName', 'role', 'partnerId', 'storeId']);
    const address = email(body, 'email');
    const displayName = text(body, 'displayName', 2, 120);
    const password = temporaryPassword();
    const hash = await hashPassword(password);
    return this.admin.change(claims, `added account ${address}`, async (c) => {
      const scope = await this.readScope(c, body);
      const res = await c.query(
        `INSERT INTO users (email, display_name, password_hash, must_change_password, role, partner_id, store_id)
         VALUES ($1, $2, $3, true, $4, $5, $6) RETURNING ${USER}`,
        [address, displayName, hash, ...scope],
      );
      // Shown this once. It opens nothing but the form for a new password.
      return { user: res.rows[0], temporaryPassword: password };
    });
  }

  /** A change of role, scope or state ends the sessions of the account, and with them its live streams. */
  @Patch('users/:id')
  async updateUser(@Param('id', ParseIntPipe) id: number, @Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    const body = readBody(rawBody, ['displayName', 'role', 'partnerId', 'storeId', 'disabled']);
    const displayName = given(body, 'displayName', () => text(body, 'displayName', 2, 120));
    const { disabled } = body;
    if (disabled !== undefined && typeof disabled !== 'boolean') {
      throw new BadRequestException('disabled must be true or false');
    }
    const rescope = ['role', 'partnerId', 'storeId'].some((field) => body[field] !== undefined);
    if (id === claims.sub && (rescope || disabled !== undefined)) {
      throw new ConflictException('Nobody can change the role of the own account or disable it. Ask another HQ account');
    }
    return this.admin.change(claims, `changed account ${id}: ${JSON.stringify(body)}`, async (c) => {
      const scope = rescope ? await this.readScope(c, body) : [null, null, null];
      const res = await c.query(
        `UPDATE users SET
           display_name = COALESCE($2, display_name),
           role = COALESCE($3, role),
           partner_id = CASE WHEN $3::text IS NULL THEN partner_id ELSE $4::int END,
           store_id = CASE WHEN $3::text IS NULL THEN store_id ELSE $5::int END,
           disabled_at = CASE WHEN $6::boolean IS NULL THEN disabled_at WHEN $6 THEN COALESCE(disabled_at, NOW()) END
         WHERE id = $1 RETURNING ${USER}`,
        [id, displayName, ...scope, disabled ?? null],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Account ${id} not found`);
      if (rescope || disabled !== undefined) await c.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);
      return { user: res.rows[0] };
    });
  }

  @Post('users/:id/reset-password')
  async resetPassword(@Param('id', ParseIntPipe) id: number, @Headers() headers: RequestHeaders) {
    const claims = await this.admin.requireHq(headers);
    if (id === claims.sub) throw new ConflictException('Change the password of the own account instead');
    const password = temporaryPassword();
    const hash = await hashPassword(password);
    return this.admin.change(claims, `reset the password of account ${id}`, async (c) => {
      const res = await c.query(
        `UPDATE users SET password_hash = $2, must_change_password = true WHERE id = $1 RETURNING ${USER}`,
        [id, hash],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Account ${id} not found`);
      await c.query(`DELETE FROM sessions WHERE user_id = $1`, [id]);
      return { user: res.rows[0], temporaryPassword: password };
    });
  }
}
