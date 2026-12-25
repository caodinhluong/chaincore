export type SupplyOrderStatus = 'PENDING' | 'DISPATCHED' | 'DELIVERED' | 'CANCELLED';

export interface IngredientCatalogItem {
  id: number;
  code: string;
  name: string;
  unit: string;
  unitCostVnd: number;
}

export interface SupplyOrderLineInput {
  ingredientId: number;
  qtyOrdered: number;
}

export interface PricedSupplyOrderLine {
  ingredientId: number;
  ingredientCode: string;
  ingredientName: string;
  unit: string;
  qtyOrdered: number;
  unitCostVnd: number;
  subtotalVnd: number;
}

export interface CalculatedSupplyOrder {
  lines: PricedSupplyOrderLine[];
  totalUnits: number;
  totalCostVnd: number;
}

export const MIN_CENTRAL_KITCHEN_QTY = 100;

export function calculateSupplyOrder(
  inputs: SupplyOrderLineInput[],
  catalog: IngredientCatalogItem[],
): CalculatedSupplyOrder {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new Error('At least one supply order item is required');
  }

  const catalogById = new Map<number, IngredientCatalogItem>();
  for (const item of catalog) {
    catalogById.set(item.id, item);
  }

  const mergedQty = new Map<number, number>();
  for (const line of inputs) {
    const qty = Number(line.qtyOrdered);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error(`Invalid quantity for ingredient ${line.ingredientId}`);
    }
    mergedQty.set(line.ingredientId, (mergedQty.get(line.ingredientId) ?? 0) + qty);
  }

  const lines: PricedSupplyOrderLine[] = [];
  let totalUnits = 0;
  let totalCostVnd = 0;

  for (const [ingredientId, qty] of Array.from(mergedQty.entries()).sort((a, b) => a[0] - b[0])) {
    const ing = catalogById.get(ingredientId);
    if (!ing) {
      throw new Error(`Unknown ingredientId ${ingredientId}`);
    }
    if (qty < MIN_CENTRAL_KITCHEN_QTY) {
      throw new Error(
        `Ingredient ${ing.code} requires minimum Central Kitchen batch of ${MIN_CENTRAL_KITCHEN_QTY} ${ing.unit}`,
      );
    }
    const roundedQty = Math.round(qty * 100) / 100;
    const subtotalVnd = Math.round(roundedQty * ing.unitCostVnd);
    totalUnits += roundedQty;
    totalCostVnd += subtotalVnd;

    lines.push({
      ingredientId: ing.id,
      ingredientCode: ing.code,
      ingredientName: ing.name,
      unit: ing.unit,
      qtyOrdered: roundedQty,
      unitCostVnd: ing.unitCostVnd,
      subtotalVnd,
    });
  }

  return {
    lines,
    totalUnits: Math.round(totalUnits * 100) / 100,
    totalCostVnd,
  };
}

const ALLOWED_TRANSITIONS: Record<SupplyOrderStatus, SupplyOrderStatus[]> = {
  PENDING: ['DISPATCHED', 'CANCELLED'],
  DISPATCHED: ['DELIVERED', 'CANCELLED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function canTransitionSupplyOrder(
  current: SupplyOrderStatus,
  next: SupplyOrderStatus,
): boolean {
  return ALLOWED_TRANSITIONS[current]?.includes(next) ?? false;
}
