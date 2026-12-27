import { Client } from 'pg';
import { hashPassword, temporaryPassword } from './engines/auth.engine';
import { email } from './engines/input.engine';

/**
 * `npm run admin -- you@example.com`: the first HQ account, or a new password for one that is locked out.
 * Needs the owner's connection, so only whoever runs the server can do it.
 */
async function main() {
  const { ADMIN_DATABASE_URL: adminUrl } = process.env;
  if (!adminUrl) throw new Error('ADMIN_DATABASE_URL is required');
  const address = email({ email: process.argv[2] }, 'email');
  const password = temporaryPassword();
  const hash = await hashPassword(password);
  const c = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 10_000 });
  await c.connect();
  try {
    const res = await c.query(
      `INSERT INTO users (email, display_name, password_hash, role, must_change_password)
       VALUES ($1, $1, $2, 'HQ', true)
       ON CONFLICT (lower(email)) DO UPDATE
         SET password_hash = EXCLUDED.password_hash, must_change_password = true, disabled_at = NULL
         WHERE users.role = 'HQ'
       RETURNING id`,
      [address, hash],
    );
    if (res.rows.length === 0) throw new Error(`${address} belongs to a partner or a store. Choose another email`);
    await c.query(`DELETE FROM sessions WHERE user_id = $1`, [res.rows[0].id]);
  } finally {
    await c.end();
  }
  console.log(`HQ account: ${address}\nTemporary password, to be changed at the first sign-in: ${password}`);
}

main().catch((err) => {
  console.error(`No account was changed: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
