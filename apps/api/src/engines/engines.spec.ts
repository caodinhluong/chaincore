import { describe, expect, it } from 'vitest';
import { computeBomVariance } from './bom.engine';
import { computeRoyaltySettlement } from './royalty.engine';

describe('ChainCore BOM Explosion & Franchise Royalty Engines', () => {
  it('explodes POS sales via recipes and flags >8% shrinkage and <-8% under-portioning', () => {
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
    ];

    // 100 drinks sold -> theoretical: 6,000g pearls, 2,000g tea
    const posSales = [{ menuItemId: 1, qtySold: 100 }];

    // Actual: 6,900g pearls (+15% shrinkage!), 1,700g tea (-15% under-portioning!)
    const audits = [
      { ingredientId: 10, openingQty: 3000, receivedQty: 5000, closingQty: 1100 }, // 6900
      { ingredientId: 11, openingQty: 1000, receivedQty: 1500, closingQty: 800 }, // 1700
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

  it('caps promo deductions at 10%, applies minimum floor, and grants 1.5% rebate only when compliant', () => {
    // Store with excessive 25% discount -> capped to 10%
    const compliant = computeRoyaltySettlement({
      grossSalesVnd: 200_000_000,
      promoDiscountVnd: 50_000_000, // capped to 20,000,000 -> net 180,000,000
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

    // Low-revenue non-compliant store -> hits minimum royalty floor & loses rebate
    const floored = computeRoyaltySettlement({
      grossSalesVnd: 40_000_000,
      promoDiscountVnd: 0,
      royaltyRate: 0.06,
      marketingFundRate: 0.02,
      minimumRoyaltyFloorVnd: 5_000_000,
      brandCompliant: false,
    });
    expect(floored.minimumFloorApplied).toBe(true);
    expect(floored.royaltyFeeVnd).toBe(5_000_000);
    expect(floored.complianceRebateVnd).toBe(0);
    expect(floored.totalDueVnd).toBe(5_800_000);
  });
});
