import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { openDemoAccounts, seedDemoData } from './demo-data';

const DIR = path.join(__dirname, '..', '..', 'migrations');
export const APP_ROLE = 'chaincore_app';

export interface MigrateLog {
  log(message: string): void;
  warn(message: string): void;
}

export function migrationFiles(): string[] {
  return fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
}

/**
 * Brings the database up to date with the owner's connection. The API itself never has these rights.
 * Several runs may overlap: one works, the others wait and find everything done.
 */
export async function migrate(
  opts: { adminUrl: string; appUrl: string; seedDemo?: boolean },
  out: MigrateLog,
): Promise<void> {
  const c = new Client({ connectionString: opts.adminUrl, connectionTimeoutMillis: 10_000 });
  c.on('notice', (n) => {
    if (n.severity === 'WARNING') out.warn(n.message ?? '');
  });
  await c.connect();
  try {
    await c.query('SELECT pg_advisory_lock(76999)');
    await ensureAppRole(c, opts.appUrl);
    await c.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    const done = new Map<string, string>(
      (await c.query(`SELECT name, checksum FROM schema_migrations`)).rows.map((r) => [r.name, r.checksum]),
    );

    for (const name of migrationFiles()) {
      const sql = fs.readFileSync(path.join(DIR, name), 'utf8');
      const checksum = crypto.createHash('sha256').update(sql).digest('hex');
      if (done.has(name)) {
        if (done.get(name) !== checksum) {
          throw new Error(`Migration ${name} was changed after it had been applied. Add a new one instead`);
        }
        continue;
      }
      await inTransaction(c, async () => {
        await c.query(sql);
        await c.query(`INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)`, [name, checksum]);
      });
      out.log(`Applied ${name}`);
    }

    if (opts.seedDemo) {
      await inTransaction(c, () => seedDemoData(c));
    } else {
      const open = await openDemoAccounts(c);
      if (open.length > 0) out.warn(`These accounts still have the published demo password: ${open.join(', ')}`);
    }
  } finally {
    await c.end();
  }
}

/** FORCE ROW LEVEL SECURITY holds for the owner too, unless it is a superuser, so the work is done as HQ. */
async function inTransaction(c: Client, work: () => Promise<void>): Promise<void> {
  await c.query('BEGIN');
  try {
    await c.query(`SELECT set_config('app.tenant_role', 'HQ', true)`);
    await work();
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * The role the API signs in with, with the password from its URL. Roles belong to the whole server, so another
 * database may be doing the same at this moment: nothing is written when it already works, and a clash is tried again.
 */
async function ensureAppRole(c: Client, appUrl: string): Promise<void> {
  const url = new URL(appUrl);
  if (decodeURIComponent(url.username) !== APP_ROLE || !url.password) {
    throw new Error(`APP_DATABASE_URL must name the role ${APP_ROLE} and its password`);
  }
  const password = c.escapeLiteral(decodeURIComponent(url.password));
  const attributes = 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';

  for (let attempt = 1; ; attempt++) {
    try {
      const role = await c.query(
        `SELECT rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication) AS plain
         FROM pg_roles WHERE rolname = $1`,
        [APP_ROLE],
      );
      if (role.rows.length === 0) {
        await c.query(`CREATE ROLE ${APP_ROLE} ${attributes} PASSWORD ${password}`);
      } else if (!role.rows[0].plain) {
        await c.query(`ALTER ROLE ${APP_ROLE} ${attributes} PASSWORD ${password}`);
      } else if (!(await canSignIn(appUrl))) {
        // Only a superuser may name the other attributes, and a hosted database gives its owner none.
        await c.query(`ALTER ROLE ${APP_ROLE} PASSWORD ${password}`);
      }
      return;
    } catch (err) {
      if (attempt === 5) throw err;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
}

async function canSignIn(url: string): Promise<boolean> {
  const probe = new Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  try {
    await probe.connect();
    return true;
  } catch (err) {
    // 28P01: wrong password, 28000: not allowed to sign in. Anything else is not the role's fault.
    if (['28P01', '28000'].includes((err as { code?: string }).code ?? '')) return false;
    throw err;
  } finally {
    await probe.end().catch(() => {});
  }
}
