import { migrate } from './db/migrate';

/** `npm run migrate`: runs once before the API starts and is the only step with the owner's connection. */
async function main() {
  const { ADMIN_DATABASE_URL: adminUrl, APP_DATABASE_URL: appUrl, AUTO_SEED } = process.env;
  if (!adminUrl || !appUrl) throw new Error('ADMIN_DATABASE_URL and APP_DATABASE_URL are required');
  await migrate({ adminUrl, appUrl, seedDemo: (AUTO_SEED || 'false').toLowerCase() === 'true' }, console);
  console.log('Database is up to date');
}

main().catch((err) => {
  const detail = (err as { detail?: string }).detail;
  console.error(`Migration failed: ${err instanceof Error ? err.message : err}${detail ? ` (${detail})` : ''}`);
  process.exit(1);
});
