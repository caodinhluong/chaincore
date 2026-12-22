export interface BomRecipeLine {
  menuItemId: number;
  ingredientId: number;
  ingredientCode: string;
  ingredientName: string;
  unit: string;
  unitCostVnd: number;
  qtyPerUnit: number;
}

export interface PosSaleRecord {
  menuItemId: number;
  qtySold: number;
}

export interface PhysicalAuditRecord {
  ingredientId: number;
  openingQty: number;
  receivedQty: number;
  closingQty: number;
}

export interface BomVarianceRow {
  ingredientId: number;
  ingredientCode: string;
  ingredientName: string;
  unit: string;
  theoreticalConsumed: number;
  actualConsumed: number;
  varianceQty: number;
  variancePct: number;
  varianceCostVnd: number;
  status: 'SHRINKAGE_ALERT' | 'UNDER_PORTION_ALERT' | 'NORMAL';
}

export interface BomExplosionSummary {
  rows: BomVarianceRow[];
  totalTheoreticalCostVnd: number;
  totalActualCostVnd: number;
  totalVarianceCostVnd: number;
  maxShrinkagePct: number;
  shrinkageAlertsCount: number;
  brandCompliant: boolean;
}

/**
 * Explodes menu-level POS sales through HQ BOM recipes to compute theoretical raw-material consumption,
 * then reconciles against physical inventory audits (opening + received - closing) to detect
 * shrinkage (> +8% over-usage) or under-portioning (< -8% skimping).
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
    { code: string; name: string; unit: string; unitCostVnd: number; theoretical: number }
  >();

  for (const line of recipeLines) {
    const sold = soldByMenu.get(line.menuItemId) ?? 0;
    const prev = ingredientMeta.get(line.ingredientId) ?? {
      code: line.ingredientCode,
      name: line.ingredientName,
      unit: line.unit,
      unitCostVnd: line.unitCostVnd,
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
  let maxShrinkagePct = 0;
  let shrinkageAlertsCount = 0;

  for (const [ingredientId, meta] of ingredientMeta.entries()) {
    const audit = auditByIngredient.get(ingredientId);
    const theoretical = Math.round(meta.theoretical * 100) / 100;
    const actual = audit
      ? Math.round(Math.max(0, audit.openingQty + audit.receivedQty - audit.closingQty) * 100) / 100
      : theoretical;

    const varianceQty = Math.round((actual - theoretical) * 100) / 100;
    const variancePct =
      theoretical > 0 ? Math.round((varianceQty / theoretical) * 1000) / 10 : 0;

    const theoCost = Math.round(theoretical * meta.unitCostVnd);
    const actCost = Math.round(actual * meta.unitCostVnd);
    const varCost = actCost - theoCost;

    totalTheoreticalCostVnd += theoCost;
    totalActualCostVnd += actCost;

    let status: BomVarianceRow['status'] = 'NORMAL';
    if (variancePct > 8.0) {
      status = 'SHRINKAGE_ALERT';
      shrinkageAlertsCount++;
    } else if (variancePct < -8.0) {
      status = 'UNDER_PORTION_ALERT';
    }
    if (variancePct > maxShrinkagePct) {
      maxShrinkagePct = variancePct;
    }

    rows.push({
      ingredientId,
      ingredientCode: meta.code,
      ingredientName: meta.name,
      unit: meta.unit,
      theoreticalConsumed: theoretical,
      actualConsumed: actual,
      varianceQty,
      variancePct,
      varianceCostVnd: varCost,
      status,
    });
  }

  rows.sort((a, b) => Math.abs(b.variancePct) - Math.abs(a.variancePct));

  return {
    rows,
    totalTheoreticalCostVnd,
    totalActualCostVnd,
    totalVarianceCostVnd: totalActualCostVnd - totalTheoreticalCostVnd,
    maxShrinkagePct: Math.round(maxShrinkagePct * 10) / 10,
    shrinkageAlertsCount,
    brandCompliant: maxShrinkagePct <= 5.0 && rows.every((r) => r.status === 'NORMAL'),
  };
}
