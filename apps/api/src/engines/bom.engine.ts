export interface BomRecipeLine {
  menuItemId: number;
  ingredientId: number;
  ingredientCode: string;
  ingredientName: string;
  unit: string;
  unitCostVnd: number;
  qtyPerUnit: number;
  /** Above this difference, in both directions, there is an alert. */
  alertPct: number;
  /** Up to this one the store still earns the rebate. Never more than alertPct. */
  rebatePct: number;
}

export interface PosSaleRecord {
  menuItemId: number;
  qtySold: number;
}

export interface PhysicalAuditRecord {
  ingredientId: number;
  openingQty: number;
  receivedQty: number;
  /** null: goods arrived, but nobody has counted the stock yet. */
  closingQty: number | null;
}

export type VarianceStatus =
  | 'SHRINKAGE_ALERT'
  | 'UNDER_PORTION_ALERT'
  | 'MISSING_AUDIT' // no closing count, so consumption is unknown
  | 'UNEXPECTED_USAGE' // consumed although nothing was sold that contains it
  | 'NORMAL';

export interface BomVarianceRow {
  ingredientId: number;
  ingredientCode: string;
  ingredientName: string;
  unit: string;
  theoreticalConsumed: number;
  /** The next four are null when they cannot be known: without a count, or a percentage of nothing. */
  actualConsumed: number | null;
  varianceQty: number | null;
  variancePct: number | null;
  varianceCostVnd: number | null;
  status: VarianceStatus;
  /** Missing in analyses that were stored by an earlier release: 8 and 5. */
  alertPct: number;
  rebatePct: number;
}

export interface BomExplosionSummary {
  rows: BomVarianceRow[];
  totalTheoreticalCostVnd: number;
  /** Counted ingredients only, like the variance total. */
  totalActualCostVnd: number;
  totalVarianceCostVnd: number;
  maxShrinkagePct: number;
  shrinkageAlertsCount: number;
  brandCompliant: boolean;
}

/**
 * Explodes menu-level POS sales through HQ BOM recipes to compute theoretical raw-material consumption,
 * then reconciles against physical inventory audits (opening + received - closing) to detect
 * shrinkage or under-portioning beyond the tolerance of the ingredient.
 * A store is only compliant when every recipe ingredient has been counted: not counting must never pay off.
 */
export function computeBomVariance(
  posSales: PosSaleRecord[],
  recipeLines: BomRecipeLine[],
  audits: PhysicalAuditRecord[],
): BomExplosionSummary {
  const soldByMenu = new Map<number, number>();
  for (const s of posSales) {
    soldByMenu.set(s.menuItemId, (soldByMenu.get(s.menuItemId) ?? 0) + s.qtySold);
  }

  const ingredientMeta = new Map<
    number,
    { code: string; name: string; unit: string; unitCostVnd: number; alertPct: number; rebatePct: number; theoretical: number }
  >();

  for (const line of recipeLines) {
    const sold = soldByMenu.get(line.menuItemId) ?? 0;
    const prev = ingredientMeta.get(line.ingredientId) ?? {
      code: line.ingredientCode,
      name: line.ingredientName,
      unit: line.unit,
      unitCostVnd: line.unitCostVnd,
      alertPct: line.alertPct,
      rebatePct: line.rebatePct,
      theoretical: 0,
    };
    prev.theoretical += sold * line.qtyPerUnit;
    ingredientMeta.set(line.ingredientId, prev);
  }

  const auditByIngredient = new Map<number, PhysicalAuditRecord>();
  for (const a of audits) {
    auditByIngredient.set(a.ingredientId, a);
  }

  const rows: BomVarianceRow[] = [];
  let totalTheoreticalCostVnd = 0;
  let totalActualCostVnd = 0;
  let totalVarianceCostVnd = 0;
  let maxShrinkagePct = 0;
  let shrinkageAlertsCount = 0;

  for (const [ingredientId, meta] of ingredientMeta.entries()) {
    const audit = auditByIngredient.get(ingredientId);
    const theoretical = Math.round(meta.theoretical * 100) / 100;
    const theoCost = Math.round(theoretical * meta.unitCostVnd);
    totalTheoreticalCostVnd += theoCost;

    const base = {
      ingredientId,
      ingredientCode: meta.code,
      ingredientName: meta.name,
      unit: meta.unit,
      theoreticalConsumed: theoretical,
      alertPct: meta.alertPct,
      rebatePct: meta.rebatePct,
    };
    if (!audit || audit.closingQty === null) {
      rows.push({
        ...base,
        actualConsumed: null,
        varianceQty: null,
        variancePct: null,
        varianceCostVnd: null,
        status: 'MISSING_AUDIT',
      });
      continue;
    }

    const actual = Math.round(Math.max(0, audit.openingQty + audit.receivedQty - audit.closingQty) * 100) / 100;
    const varianceQty = Math.round((actual - theoretical) * 100) / 100;
    const unexpected = theoretical === 0 && actual > 0;
    const variancePct = theoretical > 0 ? Math.round((varianceQty / theoretical) * 1000) / 10 : 0;

    const actCost = Math.round(actual * meta.unitCostVnd);
    const varCost = actCost - theoCost;
    totalActualCostVnd += actCost;
    totalVarianceCostVnd += varCost;

    let status: VarianceStatus = 'NORMAL';
    if (unexpected) {
      status = 'UNEXPECTED_USAGE';
      shrinkageAlertsCount++;
    } else if (variancePct > meta.alertPct) {
      status = 'SHRINKAGE_ALERT';
      shrinkageAlertsCount++;
    } else if (variancePct < -meta.alertPct) {
      status = 'UNDER_PORTION_ALERT';
    }
    if (variancePct > maxShrinkagePct) {
      maxShrinkagePct = variancePct;
    }

    rows.push({
      ...base,
      actualConsumed: actual,
      varianceQty,
      variancePct: unexpected ? null : variancePct,
      varianceCostVnd: varCost,
      status,
    });
  }

  // What has no percentage needs attention first.
  const weight = (r: BomVarianceRow) => (r.variancePct === null ? Number.MAX_VALUE : Math.abs(r.variancePct));
  rows.sort((a, b) => weight(b) - weight(a));

  return {
    rows,
    totalTheoreticalCostVnd,
    totalActualCostVnd,
    totalVarianceCostVnd,
    maxShrinkagePct: Math.round(maxShrinkagePct * 10) / 10,
    shrinkageAlertsCount,
    // Sales without any recipe cannot be checked, so they earn nothing either.
    brandCompliant:
      (rows.length > 0 || posSales.length === 0) &&
      rows.every((r) => r.status === 'NORMAL' && r.variancePct !== null && r.variancePct <= r.rebatePct),
  };
}
