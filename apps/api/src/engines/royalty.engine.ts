export interface RoyaltyCalculationInput {
  grossSalesVnd: number;
  promoDiscountVnd: number;
  royaltyRate: number; // e.g., 0.06
  marketingFundRate: number; // e.g., 0.02
  minimumRoyaltyFloorVnd: number;
  brandCompliant: boolean; // true -> earns 1.5% central kitchen rebate
}

export interface RoyaltySettlementResult {
  grossSalesVnd: number;
  approvedPromoVnd: number;
  netSalesVnd: number;
  royaltyFeeVnd: number;
  marketingFundVnd: number;
  complianceRebateVnd: number;
  totalDueVnd: number;
  minimumFloorApplied: boolean;
}

/**
 * Calculates contractual franchise royalty settlement:
 * - Caps deductible promo discounts at 10% of gross sales (prevents royalty erosion via unauthorized discounting)
 * - Enforces contractual minimum royalty floor
 * - Grants 1.5% supply-chain rebate when BOM shrinkage stays brand-compliant (see bom.engine.ts)
 */
export function computeRoyaltySettlement(input: RoyaltyCalculationInput): RoyaltySettlementResult {
  const gross = Math.max(0, Math.round(input.grossSalesVnd));
  const maxAllowedPromo = Math.round(gross * 0.10);
  const approvedPromoVnd = Math.min(Math.max(0, Math.round(input.promoDiscountVnd)), maxAllowedPromo);
  const netSalesVnd = Math.max(0, gross - approvedPromoVnd);

  const rawRoyalty = Math.round(netSalesVnd * input.royaltyRate);
  const minimumFloorApplied = rawRoyalty < input.minimumRoyaltyFloorVnd;
  const royaltyFeeVnd = Math.max(rawRoyalty, input.minimumRoyaltyFloorVnd);
  const marketingFundVnd = Math.round(netSalesVnd * input.marketingFundRate);
  const complianceRebateVnd = input.brandCompliant ? Math.round(netSalesVnd * 0.015) : 0;
  const totalDueVnd = Math.max(0, royaltyFeeVnd + marketingFundVnd - complianceRebateVnd);

  return {
    grossSalesVnd: gross,
    approvedPromoVnd,
    netSalesVnd,
    royaltyFeeVnd,
    marketingFundVnd,
    complianceRebateVnd,
    totalDueVnd,
    minimumFloorApplied,
  };
}
