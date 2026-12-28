import type { ClientBase } from 'pg';
import { hashPassword, verifyPassword, type TenantRole } from '../engines/auth.engine';
import { currentPeriod, previousPeriod } from '../engines/period.engine';

/** Demo data. Only the migration step and the tests use it, both with the owner's connection. */
const DEMO_USERS: Array<{
  email: string;
  displayName: string;
  password: string;
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}> = [
  {
    email: 'hq@chaincore.dev',
    displayName: 'Franchisor HQ Director',
    password: 'HqAdmin@2026',
    role: 'HQ',
    partnerId: null,
    storeId: null,
  },
  {
    email: 'saigon@chaincore.dev',
    displayName: 'Saigon F&B Regional Partner',
    password: 'Partner@2026',
    role: 'PARTNER',
    partnerId: 1,
    storeId: null,
  },
  {
    email: 'hanoi@chaincore.dev',
    displayName: 'Hanoi Craft Tea Regional Partner',
    password: 'Partner@2026',
    role: 'PARTNER',
    partnerId: 2,
    storeId: null,
  },
  {
    email: 'sgn01@chaincore.dev',
    displayName: 'District 1 Flagship Manager',
    password: 'Store@2026',
    role: 'STORE',
    partnerId: 1,
    storeId: 1,
  },
  {
    email: 'han01@chaincore.dev',
    displayName: 'Hoan Kiem Hub Manager',
    password: 'Store@2026',
    role: 'STORE',
    partnerId: 2,
    storeId: 3,
  },
];

export async function seedDemoData(c: ClientBase): Promise<void> {
  const check = await c.query(
    `SELECT (SELECT COUNT(*) FROM partners)::int AS partners, (SELECT COUNT(*) FROM users)::int AS users`,
  );
  if (check.rows[0].partners === 0) {
    // 2 Regional Partners
    await c.query(`
      INSERT INTO partners (code, name, region, royalty_rate, marketing_rate, min_royalty_floor_vnd) VALUES
      ('PTN-SGN', 'Saigon F&B Master Franchise', 'South VN', 0.06, 0.02, 5000000),
      ('PTN-HAN', 'Hanoi Craft Tea Group', 'North VN', 0.06, 0.02, 5000000)
    `);

    // 3 Stores (Stores 1 & 2 -> Partner 1; Store 3 -> Partner 2)
    await c.query(`
      INSERT INTO stores (partner_id, code, name, city, manager_name) VALUES
      (1, 'STR-SGN-01', 'District 1 Nguyen Hue Flagship', 'Ho Chi Minh City', 'Tran Minh Quan'),
      (1, 'STR-SGN-02', 'District 7 Crescent Mall', 'Ho Chi Minh City', 'Le Ngoc Anh'),
      (2, 'STR-HAN-01', 'Hoan Kiem Old Quarter Hub', 'Hanoi', 'Nguyen Duc Hai')
    `);

    // 4 Core Raw Ingredients
    await c.query(`
      INSERT INTO ingredients (code, name, unit, unit_cost_vnd) VALUES
      ('ING-TEA', 'Roasted Oolong Tea Leaves', 'g', 450),
      ('ING-MILK', 'Condensed Creamy Milk', 'ml', 95),
      ('ING-PEARL', 'Brown Sugar Boba Pearls', 'g', 120),
      ('ING-MATCHA', 'Uji Ceremonial Matcha Powder', 'g', 1400)
    `);

    // 3 Signature Menu Items
    await c.query(`
      INSERT INTO menu_items (code, name, category) VALUES
      ('MNU-01', 'Signature Brown Sugar Oolong Milk Tea (L)', 'Milk Tea'),
      ('MNU-02', 'Uji Matcha Cream Cheese Latte (L)', 'Matcha'),
      ('MNU-03', 'Classic Cold-Brew Oolong (L)', 'Brewed Tea')
    `);
    await c.query(`INSERT INTO menu_item_prices (menu_item_id, retail_price_vnd) VALUES (1, 62000), (2, 68000), (3, 48000)`);

    // HQ BOM Recipes
    await c.query(`
      INSERT INTO bom_recipes (menu_item_id, ingredient_id, qty_per_unit) VALUES
      (1, 1, 20), (1, 2, 40), (1, 3, 60),
      (2, 4, 8),  (2, 2, 45),
      (3, 1, 25)
    `);

    // The finished month can be settled, the current one is still open for sales and counts.
    const ym = currentPeriod();
    for (const period of [previousPeriod(ym), ym]) await seedPeriod(c, period);

    // Seed 1 initial DISPATCHED Central Kitchen Supply Order for Store #1
    const supSeq = await c.query(`SELECT nextval('supply_order_seq') AS seq`);
    const supCode = `SUP-${ym.slice(0, 4)}-${String(supSeq.rows[0].seq).padStart(4, '0')}`;
    const supRes = await c.query(
      `INSERT INTO supply_orders (order_code, partner_id, store_id, period_ym, status, total_cost_vnd, notes, created_by, dispatched_at)
       VALUES ($1, 1, 1, $2, 'DISPATCHED', 600000, 'Weekly Central Kitchen boba replenishment batch', 'sgn01@chaincore.dev', NOW())
       RETURNING id`,
      [supCode, ym],
    );
    await c.query(
      `INSERT INTO supply_order_items (supply_order_id, ingredient_id, qty_ordered, unit_cost_vnd, subtotal_vnd)
       VALUES ($1, 3, 5000, 120, 600000)`,
      [supRes.rows[0].id],
    );
  } else if (check.rows[0].users > 0) {
    // Once there are accounts, a deleted one stays deleted.
    return;
  }

  for (const u of DEMO_USERS) {
    await c.query(
      `INSERT INTO users (email, display_name, password_hash, role, partner_id, store_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [u.email, u.displayName, await hashPassword(u.password), u.role, u.partnerId, u.storeId],
    );
  }
}

/** Empties the database and fills it with the demo data. For tests. */
export async function resetToDemoData(c: ClientBase): Promise<void> {
  await c.query('BEGIN');
  await c.query(`SELECT set_config('app.tenant_role', 'HQ', true)`);
  await c.query(`
    TRUNCATE TABLE
      event_outbox, stream_events_log, supply_order_items, supply_orders, royalty_invoices, inventory_audits,
      pos_sales, bom_recipes, menu_item_prices, menu_items, ingredients, users, stores, partners
    RESTART IDENTITY CASCADE
  `);
  await c.query(`ALTER SEQUENCE royalty_invoice_seq RESTART WITH 1`);
  await c.query(`ALTER SEQUENCE supply_order_seq RESTART WITH 1`);
  await seedDemoData(c);
  await c.query('COMMIT');
}

async function seedPeriod(c: ClientBase, period: string): Promise<void> {
  // POS Sales for all 3 stores
  await c.query(
    `INSERT INTO pos_sales (partner_id, store_id, period_ym, menu_item_id, qty_sold, gross_vnd, promo_discount_vnd) VALUES
    (1, 1, $1, 1, 1200, 74400000, 6000000),
    (1, 1, $1, 2, 600,  40800000, 3000000),
    (1, 1, $1, 3, 400,  19200000, 1000000),
    (1, 2, $1, 1, 900,  55800000, 2000000),
    (1, 2, $1, 2, 500,  34000000, 1500000),
    (1, 2, $1, 3, 300,  14400000, 500000),
    (2, 3, $1, 1, 1500, 93000000, 4000000),
    (2, 3, $1, 2, 800,  54400000, 2500000),
    (2, 3, $1, 3, 500,  24000000, 1000000)`,
    [period],
  );

  // Physical Audits:
  // Store 1 (SGN-01): +14.5% Boba Pearl shrinkage (actual 82,440g vs 72,000g theoretical -> SHRINKAGE_ALERT!)
  // Store 2 (SGN-02) & Store 3 (HAN-01): Brand compliant (<= 2.1% variance -> earns 1.5% Rebate!)
  await c.query(
    `INSERT INTO inventory_audits (partner_id, store_id, period_ym, ingredient_id, opening_qty, received_qty, closing_qty) VALUES
    (1, 1, $1, 1, 10000, 30000, 5200),
    (1, 1, $1, 2, 20000, 65000, 8200),
    (1, 1, $1, 3, 25000, 70000, 12560),
    (1, 1, $1, 4, 2000,  4000,  1120),

    (1, 2, $1, 1, 8000,  22000, 4000),
    (1, 2, $1, 2, 15000, 50000, 5600),
    (1, 2, $1, 3, 20000, 45000, 10200),
    (1, 2, $1, 4, 1500,  3500,  940),

    (2, 3, $1, 1, 12000, 38000, 6600),
    (2, 3, $1, 2, 25000, 80000, 7200),
    (2, 3, $1, 3, 30000, 75000, 13200),
    (2, 3, $1, 4, 2500,  5500,  1480)`,
    [period],
  );
}

/** Demo accounts that still have the password from the README. Outside a demo nobody should be able to use them. */
export async function openDemoAccounts(c: ClientBase): Promise<string[]> {
  const res = await c.query(`SELECT email, password_hash FROM users WHERE email = ANY($1)`, [
    DEMO_USERS.map((u) => u.email),
  ]);
  const open: string[] = [];
  for (const row of res.rows) {
    const demo = DEMO_USERS.find((u) => u.email === row.email)!;
    if (await verifyPassword(demo.password, row.password_hash)) open.push(row.email);
  }
  return open;
}
