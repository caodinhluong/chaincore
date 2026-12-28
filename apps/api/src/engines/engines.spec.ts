import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  canSettleRoyalty,
  extractBearerToken,
  getJwtSecret,
  hashPassword,
  isHqRole,
  needsRehash,
  NO_USER_HASH,
  signJwt,
  temporaryPassword,
  verifyJwt,
  verifyPassword,
} from './auth.engine';
import { computeBomVariance } from './bom.engine';
import { escapeCsvCell, exportBomVarianceCsv, exportRoyaltiesCsv } from './csv.engine';
import {
  code,
  email,
  dateUpToToday,
  days,
  given,
  money,
  newPassword,
  percent,
  periodFromNow,
  periodUpToNow,
  positiveInt,
  quantity,
  rate,
  readBody,
  text,
  wholeAmount,
} from './input.engine';
import { LoginThrottle } from './login-throttle.engine';
import { currentPeriod, isPeriod, previousPeriod } from './period.engine';
import { computeRoyaltySettlement } from './royalty.engine';
import { calculateSupplyOrder, canTransitionSupplyOrder, receiveSupplyOrder } from './supply.engine';

describe('ChainCore v2.0 Pure Domain Engines', () => {
  describe('BOM Recipe Explosion & Shrinkage Detection Engine', () => {
    const limits = { alertPct: 8, rebatePct: 5 };
    const recipes = [
      {
        menuItemId: 1,
        ingredientId: 10,
        ingredientCode: 'ING-PEARL',
        ingredientName: 'Brown Sugar Boba Pearls',
        unit: 'g',
        unitCostVnd: 120,
        qtyPerUnit: 60,
        ...limits,
      },
      {
        menuItemId: 1,
        ingredientId: 11,
        ingredientCode: 'ING-TEA',
        ingredientName: 'Roasted Oolong Tea Leaves',
        unit: 'g',
        unitCostVnd: 450,
        qtyPerUnit: 20,
        ...limits,
      },
      {
        menuItemId: 2,
        ingredientId: 11,
        ingredientCode: 'ING-TEA',
        ingredientName: 'Roasted Oolong Tea Leaves',
        unit: 'g',
        unitCostVnd: 450,
        qtyPerUnit: 25,
        ...limits,
      },
    ];

    it('explodes POS sales across menus and flags >8% shrinkage & <-8% under-portioning', () => {
      const posSales = [
        { menuItemId: 1, qtySold: 100 },
        { menuItemId: 1, qtySold: 0 },
      ];
      const audits = [
        { ingredientId: 10, openingQty: 3000, receivedQty: 5000, closingQty: 1100 }, // 6900 (+15%)
        { ingredientId: 11, openingQty: 1000, receivedQty: 1500, closingQty: 800 }, // 1700 (-15%)
      ];

      const res = computeBomVariance(posSales, recipes, audits);
      const pearl = res.rows.find((r) => r.ingredientCode === 'ING-PEARL')!;
      const tea = res.rows.find((r) => r.ingredientCode === 'ING-TEA')!;

      expect(pearl.theoreticalConsumed).toBe(6000);
      expect(pearl.actualConsumed).toBe(6900);
      expect(pearl.variancePct).toBe(15);
      expect(pearl.status).toBe('SHRINKAGE_ALERT');

      expect(tea.variancePct).toBe(-15);
      expect(tea.status).toBe('UNDER_PORTION_ALERT');
      expect(res.shrinkageAlertsCount).toBe(1);
      expect(res.brandCompliant).toBe(false);
    });

    const count = (ingredientId: number, consumed: number) => ({
      ingredientId,
      openingQty: consumed,
      receivedQty: 0,
      closingQty: 0,
    });

    it('is compliant only when every recipe ingredient was counted', () => {
      const sales = [
        { menuItemId: 1, qtySold: 50 },
        { menuItemId: 2, qtySold: 40 },
      ];
      const counted = computeBomVariance(sales, recipes, [count(10, 3060), count(11, 2000)]);
      expect(counted.brandCompliant).toBe(true);
      expect(counted.maxShrinkagePct).toBe(2);

      const arrived = { ingredientId: 11, openingQty: 0, receivedQty: 500, closingQty: null };
      for (const audits of [[count(10, 3060)], [count(10, 3060), arrived]]) {
        const res = computeBomVariance(sales, recipes, audits);
        expect(res.brandCompliant).toBe(false);
        // Listed first, and without invented numbers.
        expect(res.rows[0]).toMatchObject({
          ingredientCode: 'ING-TEA',
          theoreticalConsumed: 2000,
          actualConsumed: null,
          variancePct: null,
          varianceCostVnd: null,
          status: 'MISSING_AUDIT',
        });
        expect(res.totalVarianceCostVnd).toBe(60 * 120);
      }
      expect(computeBomVariance([], recipes, []).brandCompliant).toBe(false);
      expect(computeBomVariance([{ menuItemId: 1, qtySold: 1 }], [], []).brandCompliant).toBe(false);
    });

    it('measures each ingredient by its own tolerance, limits included', () => {
      const sales = [{ menuItemId: 1, qtySold: 50 }];
      // Pearls +12 %, tea +4 %
      const audits = [count(10, 3360), count(11, 1040)];
      const run = (alertPct: number, rebatePct: number) =>
        computeBomVariance(
          sales,
          recipes.map((r) => (r.ingredientId === 10 ? { ...r, alertPct, rebatePct } : r)),
          audits,
        );
      expect(run(8, 5)).toMatchObject({ shrinkageAlertsCount: 1, brandCompliant: false });
      expect(run(12, 5)).toMatchObject({ shrinkageAlertsCount: 0, brandCompliant: false });
      expect(run(12, 12)).toMatchObject({ shrinkageAlertsCount: 0, brandCompliant: true, maxShrinkagePct: 12 });
      expect(run(11.9, 11.9).shrinkageAlertsCount).toBe(1);
      const less = (alertPct: number) => computeBomVariance(sales, [{ ...recipes[0], alertPct, rebatePct: 0 }], [count(10, 2640)]).rows[0].status;
      expect([less(12), less(11)]).toEqual(['NORMAL', 'UNDER_PORTION_ALERT']);
    });

    it('raises an alert for stock that disappears without any sale', () => {
      const res = computeBomVariance([], recipes, [count(10, 95_000), count(11, 0)]);
      expect(res.rows[0]).toMatchObject({ status: 'UNEXPECTED_USAGE', variancePct: null, varianceCostVnd: 11_400_000 });
      expect(res.rows[1]).toMatchObject({ status: 'NORMAL', variancePct: 0 });
      expect(res.shrinkageAlertsCount).toBe(1);
      expect(res.brandCompliant).toBe(false);
    });
  });

  describe('Franchise Royalty & Compliance Rebate Engine', () => {
    it('caps promo deductions at 10%, applies minimum floor, and grants 1.5% rebate only when compliant', () => {
      const compliant = computeRoyaltySettlement({
        grossSalesVnd: 200_000_000,
        promoDiscountVnd: 50_000_000,
        royaltyRate: 0.06,
        marketingFundRate: 0.02,
        minimumRoyaltyFloorVnd: 5_000_000,
        brandCompliant: true,
      });
      expect(compliant.approvedPromoVnd).toBe(20_000_000);
      expect(compliant.netSalesVnd).toBe(180_000_000);
      expect(compliant.royaltyFeeVnd).toBe(10_800_000);
      expect(compliant.marketingFundVnd).toBe(3_600_000);
      expect(compliant.complianceRebateVnd).toBe(2_700_000);
      expect(compliant.totalDueVnd).toBe(11_700_000);
      expect(compliant.minimumFloorApplied).toBe(false);

      const floored = computeRoyaltySettlement({
        grossSalesVnd: 40_000_000,
        promoDiscountVnd: -500,
        royaltyRate: 0.06,
        marketingFundRate: 0.02,
        minimumRoyaltyFloorVnd: 5_000_000,
        brandCompliant: false,
      });
      expect(floored.approvedPromoVnd).toBe(0);
      expect(floored.minimumFloorApplied).toBe(true);
      expect(floored.royaltyFeeVnd).toBe(5_000_000);
      expect(floored.complianceRebateVnd).toBe(0);
      expect(floored.totalDueVnd).toBe(5_800_000);
    });
  });

  describe('Cryptographic Multi-Tenant Auth Engine (PBKDF2 + HS256 JWT)', () => {
    it('hashes and verifies passwords with timing-safe PBKDF2-HMAC-SHA256', async () => {
      const hash = await hashPassword('HqAdmin@2026');
      expect(hash.startsWith('pbkdf2_sha256$600000$')).toBe(true);
      expect(needsRehash(hash)).toBe(false);
      expect(await verifyPassword('HqAdmin@2026', hash)).toBe(true);
      expect(await verifyPassword('WrongPass', hash)).toBe(false);
      expect(await verifyPassword('', NO_USER_HASH)).toBe(false);
      expect(await verifyPassword('HqAdmin@2026', 'invalid_format')).toBe(false);
      expect(await verifyPassword('HqAdmin@2026', 'pbkdf2_sha256$10$salt$abcd')).toBe(false);

      // Made by an earlier release: still valid, to be replaced at the next sign-in.
      const old = `pbkdf2_sha256$10000$salt$${crypto.pbkdf2Sync('pw', 'salt', 10_000, 32, 'sha256').toString('hex')}`;
      expect(await verifyPassword('pw', old)).toBe(true);
      expect(needsRehash(old)).toBe(true);
    });

    it('has no default secret and refuses the one that earlier releases published', () => {
      const before = process.env.JWT_SECRET;
      try {
        for (const bad of ['', 'short', 'chaincore-v2-dev-jwt-secret-change-in-prod']) {
          process.env.JWT_SECRET = bad;
          expect(() => getJwtSecret()).toThrow(/JWT_SECRET/);
        }
        process.env.JWT_SECRET = 'x'.repeat(32);
        expect(getJwtSecret()).toBe('x'.repeat(32));
      } finally {
        process.env.JWT_SECRET = before;
      }
    });

    it('limits sign-in attempts per key and window', () => {
      const throttle = new LoginThrottle();
      for (let i = 0; i < 5; i++) expect(throttle.take('a', 5, 1000)).toBe(0);
      expect(throttle.take('a', 5, 31_000)).toBe(30);
      expect(throttle.take('b', 5, 31_000)).toBe(0);
      expect(throttle.take('a', 5, 61_000)).toBe(0);
      throttle.clear('a');
      for (let i = 0; i < 5; i++) expect(throttle.take('a', 5, 61_000)).toBe(0);
      // Many invented keys cannot grow the table without end.
      for (let i = 0; i < 10_050; i++) throttle.take(`k${i}`, 5, 61_000);
      expect((throttle as unknown as { attempts: Map<string, unknown> }).attempts.size).toBeLessThanOrEqual(10_000);
    });

    it('signs, verifies, and rejects tampered, expired or sessionless tokens', () => {
      const now = 1_750_000_000;
      const sid = '3f2a5c1e-7b1d-4c55-9d0a-2f6f3f1f9b11';
      const token = signJwt({ sub: 4, sid }, 3600, 'unit-secret', now);
      expect(verifyJwt(token, 'unit-secret', now + 100)).toEqual({ sub: 4, sid });

      // Without a session, as earlier releases made them
      expect(verifyJwt(signJwt({ sub: 4 } as never, 3600, 'unit-secret', now), 'unit-secret', now)).toBeNull();
      // Expired token rejected
      expect(verifyJwt(token, 'unit-secret', now + 7200)).toBeNull();
      // Wrong secret rejected
      expect(verifyJwt(token, 'other-secret', now + 100)).toBeNull();
      // Tampered payload rejected
      const [h, , s] = token.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ sub: 1, sid, exp: now + 9999 }))
        .toString('base64url');
      expect(verifyJwt(`${h}.${forgedPayload}.${s}`, 'unit-secret', now + 100)).toBeNull();
      expect(verifyJwt('not-a-jwt', 'unit-secret', now)).toBeNull();
    });

    it('extracts Bearer tokens and checks tenant role guards', () => {
      expect(extractBearerToken('Bearer abc.def.ghi')).toBe('abc.def.ghi');
      expect(extractBearerToken('bearer   xyz  ')).toBe('xyz');
      expect(extractBearerToken('Basic foo')).toBeNull();
      expect(extractBearerToken(undefined)).toBeNull();

      expect(isHqRole('HQ')).toBe(true);
      expect(isHqRole('PARTNER')).toBe(false);
      expect(canSettleRoyalty('HQ')).toBe(true);
      expect(canSettleRoyalty('PARTNER')).toBe(true);
      expect(canSettleRoyalty('STORE')).toBe(false);
    });
  });

  describe('Periods and request input', () => {
    it('counts months in the business time zone', () => {
      expect(currentPeriod(new Date('2026-12-31T16:59:00Z'))).toBe('2026-12');
      expect(currentPeriod(new Date('2026-12-31T17:00:00Z'))).toBe('2027-01');
      expect(previousPeriod('2027-01')).toBe('2026-12');
      expect(previousPeriod('2026-12')).toBe('2026-11');
      expect(['2026-12', '2026-13', '2026-00', 'abc', '2026-1', '2026-12\n', 202612].map(isPeriod)).toEqual([
        true, false, false, false, false, false, false,
      ]);
    });

    it('accepts months that have begun, by default the running one', () => {
      const now = new Date('2026-12-27T00:00:00Z');
      expect(periodUpToNow(undefined, now)).toBe('2026-12');
      expect(periodUpToNow('2026-11', now)).toBe('2026-11');
      for (const bad of ['2027-01', '2099-01', 'abc', '', ['2026-11', '2026-10']]) {
        expect(() => periodUpToNow(bad, now)).toThrow();
      }
    });

    it('takes days that exist and are not in the future, and amounts beyond a database INT', () => {
      const now = new Date('2026-12-31T17:00:00Z'); // 1 January in Vietnam
      expect(dateUpToToday({ d: '2027-01-01' }, 'd', now)).toBe('2027-01-01');
      expect(dateUpToToday({ d: '2024-02-29' }, 'd', now)).toBe('2024-02-29');
      for (const d of ['2027-01-02', '2026-02-29', '2026-13-01', '1026-01-01', '2026-1-1', '', null, 20261231]) {
        expect(() => dateUpToToday({ d }, 'd', now)).toThrow(/^d must/);
      }
      expect(money({ v: 5_000_000_000 }, 'v', 1)).toBe(5_000_000_000);
      for (const v of [0, 0.5, -1, 2e15, '5', null]) expect(() => money({ v }, 'v', 1)).toThrow(/v must/);
      expect(percent({ v: 5.2 }, 'v')).toBe(5.2);
      for (const v of [5.25, 50.1, -1]) expect(() => percent({ v }, 'v')).toThrow(/v must/);
      expect(days({ v: 0 }, 'v')).toBe(0);
      expect(() => days({ v: 366 }, 'v')).toThrow(/v must/);
    });

    it('lets the catalog change from the running month on, at most a year ahead', () => {
      const now = new Date('2026-12-27T00:00:00Z');
      expect(periodFromNow(undefined, 'from', now)).toBe('2026-12');
      expect(periodFromNow('2027-12', 'from', now)).toBe('2027-12');
      for (const bad of ['2026-11', '2028-01', '2206-01', 'abc', '', 202612]) {
        expect(() => periodFromNow(bad, 'from', now)).toThrow(/from must/);
      }
      expect(given({}, 'x', () => 1)).toBeNull();
      expect(given({ x: null }, 'x', () => 1)).toBe(1);
    });

    it('refuses what the database could not store, and fields it does not know', () => {
      expect(positiveInt({ n: 5 }, 'n')).toBe(5);
      for (const n of [0, -1, 1.5, '5', NaN, 3e9, null, undefined]) expect(() => positiveInt({ n }, 'n')).toThrow(/n must/);
      expect(quantity({ n: 0 }, 'n')).toBe(0);
      for (const n of [-1, '5', Infinity, 1e12, null]) expect(() => quantity({ n }, 'n')).toThrow(/n must/);
      expect(text({ t: '  ok ' }, 't', 1, 5)).toBe('ok');
      for (const t of ['', 'too long', 7, 'a\0b']) expect(() => text({ t }, 't', 1, 5)).toThrow(/t must/);
      expect(readBody({ a: 1 }, ['a'])).toEqual({ a: 1 });
      for (const body of [null, 'x', [], { a: 1, partnerId: 2 }]) expect(() => readBody(body, ['a'])).toThrow();
    });

    it('checks codes, addresses, shares and new passwords', () => {
      expect(code({ c: ' str-dad-01 ' }, 'c')).toBe('STR-DAD-01');
      for (const c of ['A', 'A B', '-AB', 'A--B', '=1+1', 'Đà', '../x']) expect(() => code({ c }, 'c')).toThrow(/c /);
      expect(email({ e: ' New@Example.com ' }, 'e')).toBe('new@example.com');
      for (const e of ['x', 'a@', '@b', 'a b@c', 'a@b@c', 7]) expect(() => email({ e }, 'e')).toThrow(/e must/);
      expect(rate({ r: 0.06 }, 'r')).toBe(0.06);
      for (const r of [6, 0.51, -0.1, '0.06']) expect(() => rate({ r }, 'r')).toThrow(/r must/);
      expect(wholeAmount({ n: 0 }, 'n')).toBe(0);
      expect(() => wholeAmount({ n: 0.5 }, 'n')).toThrow(/whole/);

      const next = (p: unknown) => newPassword({ p }, 'p', 'saigon@chaincore.dev');
      expect(next(' four random words ')).toBe(' four random words ');
      for (const p of ['short', 'aaaaaaaaaaaaaaaa', 'Saigon-2026-pass', '', null, 'x'.repeat(1025)]) expect(() => next(p)).toThrow();
      // A name of a few letters appears in many good passwords.
      expect(newPassword({ p: 'maple rocket 81' }, 'p', 'ma@x.dev')).toBe('maple rocket 81');
      const made = [temporaryPassword(), temporaryPassword()];
      expect(new Set(made).size).toBe(2);
      for (const p of made) expect(next(p)).toBe(p);
    });
  });

  describe('Central Kitchen Supply Order Engine', () => {
    const catalog = [
      { id: 1, code: 'ING-TEA', name: 'Roasted Oolong Tea Leaves', unit: 'g', unitCostVnd: 450, minOrderQty: 100 },
      { id: 3, code: 'ING-PEARL', name: 'Brown Sugar Boba Pearls', unit: 'g', unitCostVnd: 120, minOrderQty: 100 },
    ];

    it('merges duplicate ingredient lines, enforces MOQ >= 100, and calculates exact cost', () => {
      const order = calculateSupplyOrder(
        [
          { ingredientId: 3, qtyOrdered: 1500 },
          { ingredientId: 1, qtyOrdered: 500 },
          { ingredientId: 3, qtyOrdered: 500 },
        ],
        catalog,
      );

      expect(order.lines).toHaveLength(2);
      expect(order.lines[0].ingredientCode).toBe('ING-TEA');
      expect(order.lines[0].subtotalVnd).toBe(225_000);
      expect(order.lines[1].ingredientCode).toBe('ING-PEARL');
      expect(order.lines[1].qtyOrdered).toBe(2000);
      expect(order.lines[1].subtotalVnd).toBe(240_000);
      expect(order.totalCostVnd).toBe(465_000);
      expect(order.totalUnits).toBe(2500);
    });

    it('rejects invalid items, unknown ingredients, and sub-MOQ orders, and validates transitions', () => {
      expect(() => calculateSupplyOrder([], catalog)).toThrow(/At least one/);
      expect(() => calculateSupplyOrder([{ ingredientId: 1, qtyOrdered: -10 }], catalog)).toThrow(/Invalid quantity/);
      expect(() => calculateSupplyOrder([{ ingredientId: 99, qtyOrdered: 500 }], catalog)).toThrow(/Unknown ingredientId/);
      expect(() => calculateSupplyOrder([{ ingredientId: 1, qtyOrdered: 50 }], catalog)).toThrow(/minimum Central Kitchen batch/);

      const small = { ...catalog[0], minOrderQty: 0.8 };
      const parts = [0.7, 0.1].map((qtyOrdered) => ({ ingredientId: 1, qtyOrdered }));
      expect(calculateSupplyOrder(parts, [small]).totalUnits).toBe(0.8);
      expect(() => calculateSupplyOrder([{ ingredientId: 1, qtyOrdered: 0.004 }], [{ ...small, minOrderQty: 0 }])).toThrow(/Invalid quantity/);

      // Every line is named once, with no more than was ordered.
      const ordered = [{ ingredientId: 1, qtyOrdered: 500 }, { ingredientId: 3, qtyOrdered: 200 }];
      const receive = (...lines: Array<[number, number]>) =>
        receiveSupplyOrder(ordered, lines.map(([ingredientId, qtyReceived]) => ({ ingredientId, qtyReceived })));
      expect(receiveSupplyOrder(ordered, null).lines.map((l) => l.qtyReceived)).toEqual([500, 200]);
      expect(receive([3, 200], [1, 499.996])).toMatchObject({ short: false });
      expect(receive([3, 0], [1, 500])).toMatchObject({ short: true });
      expect(() => receive([1, 500])).toThrow(/every ingredient/);
      expect(() => receive([1, 500], [2, 200])).toThrow(/every ingredient/);
      expect(() => receive([1, 501], [3, 200])).toThrow(/Only 500/);

      // An old line with more decimals can still arrive completely.
      for (const qty of [500.004, 500.005]) {
        expect(receiveSupplyOrder([{ ingredientId: 1, qtyOrdered: qty }], [{ ingredientId: 1, qtyReceived: qty }])).toEqual({
          lines: [{ ingredientId: 1, qtyReceived: qty }],
          short: false,
        });
      }

      expect(canTransitionSupplyOrder('PENDING', 'DISPATCHED')).toBe(true);
      expect(canTransitionSupplyOrder('PENDING', 'DELIVERED')).toBe(false);
      expect(canTransitionSupplyOrder('DISPATCHED', 'DELIVERED')).toBe(true);
      expect(canTransitionSupplyOrder('DELIVERED', 'CANCELLED')).toBe(false);
    });
  });

  describe('RFC 4180 Formula-Safe CSV Export Engine', () => {
    it('neutralizes formula-injection prefixes while preserving negative numeric cells', () => {
      expect(escapeCsvCell('=CMD|"/C calc"!A0')).toBe(`"'=CMD|""/C calc""!A0"`);
      expect(escapeCsvCell('+SUM(A1:A5)')).toBe("'+SUM(A1:A5)");
      expect(escapeCsvCell('-14.5')).toBe('-14.5');
      expect(escapeCsvCell('District 1, "Flagship"')).toBe('"District 1, ""Flagship"""');
      expect(escapeCsvCell(null)).toBe('');
    });

    it('exports Royalty Invoices and BOM Variance tables in RFC 4180 format', () => {
      const royCsv = exportRoyaltiesCsv([
        {
          invoice_code: 'ROY-STR-SGN-01-2026-12',
          store_code: 'STR-SGN-01',
          store_name: '=Injected, Store',
          period_ym: '2026-12',
          status: 'ISSUED',
          gross_sales_vnd: 134400000,
          approved_promo_vnd: 10000000,
          net_sales_vnd: 124400000,
          royalty_fee_vnd: 7464000,
          marketing_fund_vnd: 2488000,
          compliance_rebate_vnd: 0,
          total_due_vnd: 9952000,
          brand_compliant: false,
          max_shrinkage_pct: 14.5,
          due_on: '2027-01-15',
          received_vnd: 9000000,
          outstanding_vnd: 952000,
        },
      ]);
      expect(royCsv).toContain('14.5,2027-01-15,9000000,952000');
      expect(royCsv).toContain('invoice_code,store_code,store_name');
      expect(royCsv).toContain(`"'=Injected, Store"`);

      const bomCsv = exportBomVarianceCsv('STR-SGN-01', '2026-12', [
        {
          ingredientId: 3,
          ingredientCode: 'ING-PEARL',
          ingredientName: 'Brown Sugar Boba Pearls',
          unit: 'g',
          theoreticalConsumed: 72000,
          actualConsumed: 82440,
          varianceQty: 10440,
          variancePct: 14.5,
          varianceCostVnd: 1252800,
          status: 'SHRINKAGE_ALERT',
          alertPct: 8,
          rebatePct: 5,
        },
      ]);
      expect(bomCsv).toContain('STR-SGN-01,2026-12,ING-PEARL');
      expect(bomCsv).toContain('SHRINKAGE_ALERT,8,5');
    });
  });
});
