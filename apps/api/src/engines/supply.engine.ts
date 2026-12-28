export type SupplyOrderStatus = 'PENDING' | 'DISPATCHED' | 'DELIVERED' | 'CANCELLED';

export interface IngredientCatalogItem {
  id: number;
  code: string;
  name: string;
  unit: string;
  unitCostVnd: number;
  minOrderQty: number;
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

  for (const [ingredientId, sum] of Array.from(mergedQty.entries()).sort((a, b) => a[0] - b[0])) {
    const ing = catalogById.get(ingredientId);
    if (!ing) {
      throw new Error(`Unknown ingredientId ${ingredientId}`);
    }
    const roundedQty = Math.round(sum * 100) / 100;
    if (roundedQty === 0) throw new Error(`Invalid quantity for ingredient ${ingredientId}`);
    if (roundedQty < ing.minOrderQty) {
      throw new Error(
        `Ingredient ${ing.code} requires minimum Central Kitchen batch of ${ing.minOrderQty} ${ing.unit}`,
      );
    }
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

export interface ReceivedLine {
  ingredientId: number;
  qtyReceived: number;
}

/**
 * What arrived for each line of an order. Without `received` everything did.
 * Otherwise every line has to be named once: a forgotten one must not count as delivered, nor as missing.
 */
export function receiveSupplyOrder(
  ordered: SupplyOrderLineInput[],
  received: ReceivedLine[] | null,
): { lines: ReceivedLine[]; short: boolean } {
  if (received === null) {
    return { lines: ordered.map((o) => ({ ingredientId: o.ingredientId, qtyReceived: o.qtyOrdered })), short: false };
  }
  const byIngredient = new Map(received.map((r) => [r.ingredientId, r.qtyReceived]));
  if (byIngredient.size !== received.length || received.length !== ordered.length) {
    throw new Error('Name every ingredient of the order once');
  }
  const lines = ordered.map((o) => {
    const qtyReceived = byIngredient.get(o.ingredientId);
    if (qtyReceived === undefined) throw new Error('Name every ingredient of the order once');
    if (qtyReceived > o.qtyOrdered) {
      throw new Error(`Only ${o.qtyOrdered} of ingredient ${o.ingredientId} were ordered. Order what came in addition`);
    }
    return {
      ingredientId: o.ingredientId,
      // Orders of earlier releases may have more decimals.
      qtyReceived: qtyReceived === o.qtyOrdered ? qtyReceived : Math.min(Math.round(qtyReceived * 100) / 100, o.qtyOrdered),
    };
  });
  return { lines, short: lines.some((l, i) => l.qtyReceived < ordered[i].qtyOrdered) };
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
