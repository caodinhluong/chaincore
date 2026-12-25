import { describe, expect, it } from 'vitest';
import {
  canSettleOrPayRoyalty,
  extractBearerToken,
  hashPassword,
  isHqRole,
  signJwt,
  verifyJwt,
  verifyPassword,
} from './auth.engine';
import { computeBomVariance } from './bom.engine';
import { escapeCsvCell, exportBomVarianceCsv, exportRoyaltiesCsv } from './csv.engine';
import { computeRoyaltySettlement } from './royalty.engine';
import { calculateSupplyOrder, canTransitionSupplyOrder } from './supply.engine';

describe('ChainCore v2.0 Pure Domain Engines', () => {
  describe('BOM Recipe Explosion & Shrinkage Detection Engine', () => {
    const recipes = [
      {
        menuItemId: 1,
        ingredientId: 10,
        ingredientCode: 'ING-PEARL',
        ingredientName: 'Brown Sugar Boba Pearls',
        unit: 'g',
        unitCostVnd: 120,
        qtyPerUnit: 60,
      },
      {
        menuItemId: 1,
        ingredientId: 11,
        ingredientCode: 'ING-TEA',
        ingredientName: 'Roasted Oolong Tea Leaves',
        unit: 'g',
        unitCostVnd: 450,
        qtyPerUnit: 20,
      },
      {
        menuItemId: 2,
        ingredientId: 11,
        ingredientCode: 'ING-TEA',
        ingredientName: 'Roasted Oolong Tea Leaves',
        unit: 'g',
        unitCostVnd: 450,
        qtyPerUnit: 25,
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

    it('defaults missing audits to theoretical consumption and marks low-variance store compliant', () => {
      const res = computeBomVariance(
        [
          { menuItemId: 1, qtySold: 50 },
          { menuItemId: 2, qtySold: 40 },
        ],
        recipes,
        [{ ingredientId: 10, openingQty: 1000, receivedQty: 2500, closingQty: 440 }], // 3060 vs 3000 (+2%)
      );

      expect(res.brandCompliant).toBe(true);
      expect(res.maxShrinkagePct).toBe(2);
      expect(res.shrinkageAlertsCount).toBe(0);
      const tea = res.rows.find((r) => r.ingredientCode === 'ING-TEA')!;
      // 50*20 + 40*25 = 2000g theoretical, missing audit defaults to 2000g (0% variance)
      expect(tea.theoreticalConsumed).toBe(2000);
      expect(tea.actualConsumed).toBe(2000);
      expect(tea.variancePct).toBe(0);
    });

    it('handles zero POS sales cleanly without NaN division', () => {
      const res = computeBomVariance([], recipes, []);
      expect(res.totalTheoreticalCostVnd).toBe(0);
      expect(res.brandCompliant).toBe(true);
      expect(res.rows.every((r) => r.variancePct === 0)).toBe(true);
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
    it('hashes and verifies passwords with timing-safe PBKDF2-HMAC-SHA256', () => {
      const hash = hashPassword('HqAdmin@2026');
      expect(hash.startsWith('pbkdf2_sha256$10000$')).toBe(true);
      expect(verifyPassword('HqAdmin@2026', hash)).toBe(true);
      expect(verifyPassword('WrongPass', hash)).toBe(false);
      expect(verifyPassword('HqAdmin@2026', 'invalid_format')).toBe(false);
      expect(verifyPassword('HqAdmin@2026', 'pbkdf2_sha256$10$salt$abcd')).toBe(false);
    });

    it('signs, verifies, and rejects tampered or expired HS256 tenant JWTs', () => {
      const now = 1_750_000_000;
      const token = signJwt(
        {
          sub: 4,
          email: 'sgn01@chaincore.dev',
          displayName: 'District 1 Store Mgr',
          role: 'STORE',
          partnerId: 1,
          storeId: 1,
        },
        'unit-secret',
        3600,
        now,
      );

      const valid = verifyJwt(token, 'unit-secret', now + 100);
      expect(valid).not.toBeNull();
      expect(valid?.role).toBe('STORE');
      expect(valid?.partnerId).toBe(1);
      expect(valid?.storeId).toBe(1);

      // Expired token rejected
      expect(verifyJwt(token, 'unit-secret', now + 7200)).toBeNull();
      // Wrong secret rejected
      expect(verifyJwt(token, 'other-secret', now + 100)).toBeNull();
      // Tampered payload rejected
      const [h, , s] = token.split('.');
      const forgedPayload = Buffer.from(JSON.stringify({ sub: 1, email: 'x', role: 'HQ', exp: now + 9999 }))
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
      expect(canSettleOrPayRoyalty('HQ')).toBe(true);
      expect(canSettleOrPayRoyalty('PARTNER')).toBe(true);
      expect(canSettleOrPayRoyalty('STORE')).toBe(false);
    });
  });

  describe('Central Kitchen Supply Order Engine', () => {
    const catalog = [
      { id: 1, code: 'ING-TEA', name: 'Roasted Oolong Tea Leaves', unit: 'g', unitCostVnd: 450 },
      { id: 3, code: 'ING-PEARL', name: 'Brown Sugar Boba Pearls', unit: 'g', unitCostVnd: 120 },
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
        },
      ]);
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
        },
      ]);
      expect(bomCsv).toContain('STR-SGN-01,2026-12,ING-PEARL');
      expect(bomCsv).toContain('SHRINKAGE_ALERT');
    });
  });
});
