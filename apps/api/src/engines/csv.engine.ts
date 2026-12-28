import type { BomVarianceRow } from './bom.engine';

const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  // Guard spreadsheet formula injection while allowing plain numeric values like -15.5
  if (FORMULA_PREFIX_RE.test(str) && !/^-\d+(\.\d+)?$/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}

export interface RoyaltyCsvRow {
  invoice_code: string;
  store_code: string;
  store_name: string;
  period_ym: string;
  status: string;
  gross_sales_vnd: string | number;
  approved_promo_vnd: string | number;
  net_sales_vnd: string | number;
  royalty_fee_vnd: string | number;
  marketing_fund_vnd: string | number;
  compliance_rebate_vnd: string | number;
  total_due_vnd: string | number;
  brand_compliant: boolean;
  max_shrinkage_pct: number;
  due_on: string | null;
  received_vnd: string | number;
  outstanding_vnd: string | number;
}

export function exportRoyaltiesCsv(invoices: RoyaltyCsvRow[]): string {
  return buildCsv(
    [
      'invoice_code',
      'store_code',
      'store_name',
      'period_ym',
      'status',
      'gross_sales_vnd',
      'approved_promo_vnd',
      'net_sales_vnd',
      'royalty_fee_vnd',
      'marketing_fund_vnd',
      'compliance_rebate_vnd',
      'total_due_vnd',
      'brand_compliant',
      'max_shrinkage_pct',
      'due_on',
      'received_vnd',
      'outstanding_vnd',
    ],
    invoices.map((inv) => [
      inv.invoice_code,
      inv.store_code,
      inv.store_name,
      inv.period_ym,
      inv.status,
      inv.gross_sales_vnd,
      inv.approved_promo_vnd,
      inv.net_sales_vnd,
      inv.royalty_fee_vnd,
      inv.marketing_fund_vnd,
      inv.compliance_rebate_vnd,
      inv.total_due_vnd,
      inv.brand_compliant,
      inv.max_shrinkage_pct,
      inv.due_on,
      inv.received_vnd,
      inv.outstanding_vnd,
    ]),
  );
}

export function exportBomVarianceCsv(
  storeCode: string,
  period: string,
  rows: BomVarianceRow[],
): string {
  return buildCsv(
    [
      'store_code',
      'period_ym',
      'ingredient_code',
      'ingredient_name',
      'unit',
      'theoretical_consumed',
      'actual_consumed',
      'variance_qty',
      'variance_pct',
      'variance_cost_vnd',
      'status',
      'alert_pct',
      'rebate_pct',
    ],
    rows.map((r) => [
      storeCode,
      period,
      r.ingredientCode,
      r.ingredientName,
      r.unit,
      r.theoreticalConsumed,
      r.actualConsumed,
      r.varianceQty,
      r.variancePct,
      r.varianceCostVnd,
      r.status,
      r.alertPct,
      r.rebatePct,
    ]),
  );
}
