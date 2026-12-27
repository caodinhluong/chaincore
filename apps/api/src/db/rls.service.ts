import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import type { TenantRole } from '../engines/auth.engine';
import { migrationFiles } from './migrate';

export type { TenantRole };

export interface TenantContext {
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}

/** The API's own work, such as passing on events, sees all tenants. */
export const SYSTEM: TenantContext = { role: 'HQ', partnerId: null, storeId: null };

/** An invoice made before its month was over. Earlier releases allowed that; it locks a month that is still going on. */
export const SETTLED_EARLY_SQL = `to_char(settled_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM') <= period_ym`;

@Injectable()
export class RlsDbService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RlsDbService.name);
  public readonly appPool: Pool;

  constructor() {
    const connectionString = process.env.APP_DATABASE_URL;
    if (!connectionString) throw new Error('APP_DATABASE_URL is required');
    this.appPool = new Pool({
      connectionString,
      max: 25,
      keepAlive: true, // the connection that listens for events is idle for long
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      lock_timeout: 10_000,
    });
    // A connection that breaks, for example when PostgreSQL restarts, must not end the process.
    this.appPool.on('error', (err) => this.logger.warn(`Idle database connection lost: ${err.message}`));
    // The pool listens only to idle connections. For one in use the running query fails, which is all that is needed.
    this.appPool.on('connect', (client) => client.on('error', () => {}));
  }

  async onModuleInit() {
    for (let i = 1; ; i++) {
      try {
        await this.checkDatabase();
        return;
      } catch (err) {
        if (i === 20) throw err;
        this.logger.warn(`Database is not ready (${i}/20): ${err instanceof Error ? err.message : err}`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
  }

  private async checkDatabase(): Promise<void> {
    const role = await this.appPool.query(
      `SELECT current_user AS name, rolsuper OR rolbypassrls OR EXISTS (
         SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tableowner = current_user
       ) AS too_strong
       FROM pg_roles WHERE rolname = current_user`,
    );
    if (role.rows[0].too_strong) {
      throw new Error(`APP_DATABASE_URL must not use ${role.rows[0].name}: row level security would not hold for it`);
    }
    const done = await this.appPool
      .query(`SELECT name FROM schema_migrations`)
      .then((res) => new Set(res.rows.map((r) => r.name)))
      .catch(() => new Set());
    const missing = migrationFiles().filter((name) => !done.has(name));
    if (missing.length > 0) throw new Error(`run the migrations first, missing: ${missing.join(', ')}`);
  }

  async onApplicationShutdown() {
    await this.appPool.end();
  }

  async withTenant<T>(
    ctx: TenantContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.appPool.connect();
    let broken: Error | undefined;
    try {
      await client.query('BEGIN');
      await client.query(
        `SELECT
          set_config('app.tenant_role', $1, true),
          set_config('app.partner_id', $2, true),
          set_config('app.store_id', $3, true)`,
        [
          ctx.role,
          ctx.partnerId !== null ? String(ctx.partnerId) : '',
          ctx.storeId !== null ? String(ctx.storeId) : '',
        ],
      );
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch((e: Error) => (broken = e));
      throw err;
    } finally {
      client.release(broken);
    }
  }
}
