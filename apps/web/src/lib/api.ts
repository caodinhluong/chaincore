export interface TenantPreset {
  id: string;
  label: string;
  role: "HQ" | "PARTNER" | "STORE";
  partnerId?: number;
  storeId?: number;
  badge: string;
}

export const TENANT_PRESETS: TenantPreset[] = [
  { id: "hq", label: "Franchisor HQ (All Tenants)", role: "HQ", badge: "TIER 1 • HQ" },
  { id: "p1", label: "Partner 1: Saigon F&B (2 Stores)", role: "PARTNER", partnerId: 1, badge: "TIER 2 • PARTNER #1" },
  { id: "p2", label: "Partner 2: Hanoi Craft Tea (1 Store)", role: "PARTNER", partnerId: 2, badge: "TIER 2 • PARTNER #2" },
  { id: "s1", label: "Store #1: District 1 Flagship", role: "STORE", partnerId: 1, storeId: 1, badge: "TIER 3 • STORE #1" },
  { id: "s3", label: "Store #3: Hoan Kiem Hub", role: "STORE", partnerId: 2, storeId: 3, badge: "TIER 3 • STORE #3" },
];

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8087";

function tenantHeaders(t: TenantPreset): Record<string, string> {
  const h: Record<string, string> = { "X-Tenant-Role": t.role };
  if (t.partnerId) h["X-Partner-Id"] = String(t.partnerId);
  if (t.storeId) h["X-Store-Id"] = String(t.storeId);
  return h;
}

async function apiFetch<T>(path: string, tenant: TenantPreset, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      ...tenantHeaders(tenant),
      ...(init?.headers || {}),
    },
    cache: "no-store",
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const d = await res.json();
      if (d?.message) msg = Array.isArray(d.message) ? d.message.join(", ") : d.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return res.json() as Promise<T>;
}

export interface StoreRow {
  id: number;
  partner_id: number;
  partner_name: string;
  code: string;
  name: string;
  city: string;
  manager_name: string;
}

export interface BomVarianceResponse {
  store: StoreRow & { royalty_rate: number; marketing_rate: number; min_royalty_floor_vnd: string };
  period: string;
  explosion: {
    rows: Array<{
      ingredientId: number;
      ingredientCode: string;
      ingredientName: string;
      unit: string;
      theoreticalConsumed: number;
      actualConsumed: number;
      varianceQty: number;
      variancePct: number;
      varianceCostVnd: number;
      status: "SHRINKAGE_ALERT" | "UNDER_PORTION_ALERT" | "NORMAL";
    }>;
    totalTheoreticalCostVnd: number;
    totalActualCostVnd: number;
    totalVarianceCostVnd: number;
    maxShrinkagePct: number;
    shrinkageAlertsCount: number;
    brandCompliant: boolean;
  };
  royaltyPreview: {
    grossSalesVnd: number;
    approvedPromoVnd: number;
    netSalesVnd: number;
    royaltyFeeVnd: number;
    marketingFundVnd: number;
    complianceRebateVnd: number;
    totalDueVnd: number;
    minimumFloorApplied: boolean;
  };
}

export interface RoyaltyInvoiceRow {
  id: number;
  invoice_code: string;
  store_code: string;
  store_name: string;
  period_ym: string;
  net_sales_vnd: string;
  royalty_fee_vnd: string;
  marketing_fund_vnd: string;
  compliance_rebate_vnd: string;
  total_due_vnd: string;
  brand_compliant: boolean;
  max_shrinkage_pct: number;
  settled_at: string;
}

export interface StreamEventRow {
  id: number;
  topic: string;
  event_key: string;
  payload_json: Record<string, unknown>;
  transport: string;
  consumed_at: string;
}

export const fetchStores = (t: TenantPreset) =>
  apiFetch<{ rlsProof: { db_user: string; rls_role: string }; stores: StoreRow[] }>("/v1/stores", t);

export const fetchBomVariance = (storeId: number, t: TenantPreset) =>
  apiFetch<BomVarianceResponse>(`/v1/stores/${storeId}/bom-variance?period=2026-12`, t);

export const settleStoreRoyalty = (storeId: number, t: TenantPreset) =>
  apiFetch<{ invoice: RoyaltyInvoiceRow; eventTransport: string }>(
    `/v1/stores/${storeId}/royalties/settle?period=2026-12`,
    t,
    { method: "POST" }
  );

export const fetchRoyalties = (t: TenantPreset) =>
  apiFetch<{ invoices: RoyaltyInvoiceRow[] }>("/v1/royalties", t);

export const fetchEvents = (t: TenantPreset) =>
  apiFetch<{ redpandaConnected: boolean; events: StreamEventRow[] }>("/v1/events", t);

export const recordPosSale = (
  t: TenantPreset,
  payload: { partnerId: number; storeId: number; menuItemId: number; qtySold: number }
) =>
  apiFetch<{ sale: unknown; eventTransport: string }>("/v1/pos-sales", t, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

export function fmtVND(v: number | string): string {
  const num = typeof v === "string" ? Number(v) : v;
  return `${num.toLocaleString("en-US")} ₫`;
}
