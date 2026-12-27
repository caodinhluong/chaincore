import crypto from 'node:crypto';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Inject,
  Logger,
  NotFoundException,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import { AuthService, toTenant } from './auth.service';
import { RlsDbService } from './db/rls.service';
import { type AuthClaims, hashPassword, isHqRole, temporaryPassword, type TenantRole } from './engines/auth.engine';
import { type Body as Fields, code, email, positiveInt, rate, readBody, text, wholeAmount } from './engines/input.engine';

type RequestHeaders = Record<string, string | undefined>;

const PARTNER = 'id, code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd';
const STORE = 'id, partner_id, code, name, city, manager_name';
const USER = 'id, email, display_name, role, partner_id, store_id, disabled_at, must_change_password, created_at';

/** The value of a field, or null when a PATCH leaves it out. */
const given = <T>(body: Fields, field: string, read: () => T): T | null => (body[field] === undefined ? null : read());

/** Partners, stores and accounts. All of it belongs to HQ, here and in the policies of the database. */
@Controller('/v1/admin')
export class AdminController {
  private readonly logger = new Logger(AdminController.name);

  constructor(
    @Inject(RlsDbService) private readonly db: RlsDbService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  private async requireHq(headers: RequestHeaders): Promise<AuthClaims> {
    const claims = await this.auth.require(headers);
    if (!isHqRole(claims.role)) throw new ForbiddenException('Only Franchisor HQ manages partners, stores and accounts');
    return claims;
  }

  private async change<T>(claims: AuthClaims, what: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
    try {
      const result = await this.db.withTenant(toTenant(claims), async (c) => {
        // One change at a time, and only while the session is still open: whoever was disabled a moment ago must not
        // finish a request, and two HQ accounts must not shut each other out.
        await c.query(`SELECT pg_advisory_xact_lock(76998)`);
        const self = await c.query(`SELECT 1 FROM auth_session($1) WHERE role = 'HQ'`, [claims.sid]);
        if (self.rows.length === 0) throw new UnauthorizedException('The session has ended, please sign in again');
        return work(c);
      });
      this.logger.log(`${claims.email} ${what}`);
      return result;
    } catch (err) {
      const { code: sqlState, constraint } = err as { code?: string; constraint?: string };
      if (constraint === 'users_scope_check') {
        throw new ConflictException('Give this account a role with its partner or store before enabling it');
      }
      if (sqlState !== '23505') throw err;
      throw new ConflictException(
        constraint?.includes('email') ? 'An account with this email already exists' : 'This code is already in use',
      );
    }
  }

  @Get()
  async overview(@Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers);
    return this.db.withTenant(toTenant(claims), async (c) => ({
      partners: (await c.query(`SELECT ${PARTNER} FROM partners ORDER BY id`)).rows,
      stores: (await c.query(`SELECT ${STORE} FROM stores ORDER BY id`)).rows,
      users: (await c.query(`SELECT ${USER} FROM users ORDER BY id`)).rows,
    }));
  }

  @Post('partners')
  async createPartner(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers);
    const body = readBody(rawBody, ['code', 'name', 'region', 'royaltyRate', 'marketingRate', 'minRoyaltyFloorVnd']);
    const values = [
      code(body, 'code'),
      text(body, 'name', 2, 120),
      text(body, 'region', 2, 120),
      rate(body, 'royaltyRate'),
      rate(body, 'marketingRate'),
      wholeAmount(body, 'minRoyaltyFloorVnd'),
    ];
    return this.change(claims, `added partner ${values[0]}`, async (c) => {
      const res = await c.query(
        `INSERT INTO partners (code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${PARTNER}`,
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
    const claims = await this.requireHq(headers);
    const body = readBody(rawBody, ['name', 'region', 'royaltyRate', 'marketingRate', 'minRoyaltyFloorVnd']);
    const values = [
      given(body, 'name', () => text(body, 'name', 2, 120)),
      given(body, 'region', () => text(body, 'region', 2, 120)),
      given(body, 'royaltyRate', () => rate(body, 'royaltyRate')),
      given(body, 'marketingRate', () => rate(body, 'marketingRate')),
      given(body, 'minRoyaltyFloorVnd', () => wholeAmount(body, 'minRoyaltyFloorVnd')),
    ];
    return this.change(claims, `changed partner ${id}: ${JSON.stringify(body)}`, async (c) => {
      const res = await c.query(
        `UPDATE partners SET name = COALESCE($2, name), region = COALESCE($3, region),
           royalty_rate = COALESCE($4, royalty_rate), marketing_rate = COALESCE($5, marketing_rate),
           min_royalty_floor_vnd = COALESCE($6, min_royalty_floor_vnd)
         WHERE id = $1 RETURNING ${PARTNER}`,
        [id, ...values],
      );
      if (res.rows.length === 0) throw new NotFoundException(`Partner ${id} not found`);
      return { partner: res.rows[0] };
    });
  }

  @Post('stores')
  async createStore(@Body() rawBody: unknown, @Headers() headers: RequestHeaders) {
    const claims = await this.requireHq(headers);
    const body = readBody(rawBody, ['partnerId', 'code', 'name', 'city', 'managerName']);
    const values = [
      positiveInt(body, 'partnerId'),
      code(body, 'code'),
      text(body, 'name', 2, 120),
      text(body, 'city', 2, 120),
      text(body, 'managerName', 2, 120),
    ];
    return this.change(claims, `added store ${values[1]}`, async (c) => {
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
    const claims = await this.requireHq(headers);
    const body = readBody(rawBody, ['name', 'city', 'managerName']);
    const values = ['name', 'city', 'managerName'].map((f) => given(body, f, () => text(body, f, 2, 120)));
    return this.change(claims, `changed store ${id}: ${JSON.stringify(body)}`, async (c) => {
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
    const claims = await this.requireHq(headers);
    const body = readBody(rawBody, ['email', 'displayName', 'role', 'partnerId', 'storeId']);
    const address = email(body, 'email');
    const displayName = text(body, 'displayName', 2, 120);
    const password = temporaryPassword();
    const hash = await hashPassword(password);
    return this.change(claims, `added account ${address}`, async (c) => {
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
    const claims = await this.requireHq(headers);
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
    return this.change(claims, `changed account ${id}: ${JSON.stringify(body)}`, async (c) => {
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
    const claims = await this.requireHq(headers);
    if (id === claims.sub) throw new ConflictException('Change the password of the own account instead');
    const password = temporaryPassword();
    const hash = await hashPassword(password);
    return this.change(claims, `reset the password of account ${id}`, async (c) => {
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
