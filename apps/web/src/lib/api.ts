import { fmtVND, type TenantRole, type VarianceStatus } from "./chaincore-helpers";

export { fmtVND };
export type { TenantRole };

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8087";
const SESSION_KEY = "chaincore_v2_session";

export interface AuthUser {
  id: number;
  email: string;
  displayName: string;
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
}

export interface AuthSession {
  token: string;
  user: AuthUser;
}

export function getStoredSession(): AuthSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AuthSession;
    return parsed?.token && parsed?.user ? parsed : null;
  } catch {
    return null;
  }
}

export function saveSession(session: AuthSession): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(SESSION_KEY);
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const session = getStoredSession();
  const headers: Record<string, string> = {
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (session?.token) {
    headers["Authorization"] = `Bearer ${session.token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers,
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

export async function login(email: string, password: string): Promise<AuthSession> {
  const res = await fetch(`${API_BASE}/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    let msg = `Login failed (HTTP ${res.status})`;
    try {
      const d = await res.json();
      if (d?.message) msg = d.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  const data = (await res.json()) as AuthSession;
  saveSession(data);
  return data;
}

export async function fetchMe(): Promise<AuthUser> {
  const data = await apiFetch<{ user: AuthUser }>("/v1/auth/me");
  return data.user;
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

export interface CatalogResponse {
  menuItems: Array<{ id: number; code: string; name: string; category: string; retail_price_vnd: number }>;
  ingredients: Array<{ id: number; code: string; name: string; unit: string; unit_cost_vnd: number }>;
  bomRecipes: Array<{
    menu_item_id: number;
    menu_name: string;
    ingredient_id: number;
    ingredient_code: string;
    ingredient_name: string;
    unit: string;
    unit_cost_vnd: number;
    qty_per_unit: number;
  }>;
}

export interface BomVarianceResponse {
  store: StoreRow & { royalty_rate: number; marketing_rate: number; min_royalty_floor_vnd: string };
  period: string;
  audits: Array<{
    ingredientId: number;
    openingQty: number;
    receivedQty: number;
    closingQty: number | null;
  }>;
  explosion: {
    rows: Array<{
      ingredientId: number;
      ingredientCode: string;
      ingredientName: string;
      unit: string;
      theoreticalConsumed: number;
      actualConsumed: number | null;
      varianceQty: number | null;
      variancePct: number | null;
      varianceCostVnd: number | null;
      status: VarianceStatus;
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
  store_id: number;
  store_code: string;
  store_name: string;
  period_ym: string;
  status: "ISSUED" | "PAID" | "DISPUTED" | "VOIDED";
  dispute_reason?: string | null;
  settled_by: string;
  net_sales_vnd: string;
  royalty_fee_vnd: string;
  marketing_fund_vnd: string;
  compliance_rebate_vnd: string;
  total_due_vnd: string;
  brand_compliant: boolean;
  max_shrinkage_pct: number;
  settled_at: string;
  /** Made before its month was over: HQ may void it even when paid. */
  settled_early: boolean;
}

export interface SupplyOrderRow {
  id: number;
  order_code: string;
  partner_id: number;
  store_id: number;
  store_code: string;
  store_name: string;
  period_ym: string;
  status: "PENDING" | "DISPATCHED" | "DELIVERED" | "CANCELLED";
  total_cost_vnd: string;
  notes?: string | null;
  created_by: string;
  created_at: string;
  items: Array<{
    id: number;
    ingredient_id: number;
    ingredient_code: string;
    ingredient_name: string;
    unit: string;
    qty_ordered: number;
    unit_cost_vnd: number;
    subtotal_vnd: string;
  }>;
}

export interface StreamEventRow {
  id: number;
  topic: string;
  event_key: string;
  partner_id: number | null;
  store_id: number | null;
  payload_json: Record<string, unknown>;
  transport: string;
  consumed_at: string;
}

export const fetchStores = () =>
  apiFetch<{ rlsProof: { db_user: string; rls_role: string }; stores: StoreRow[] }>("/v1/stores");

export const fetchCatalog = () => apiFetch<CatalogResponse>("/v1/catalog");

export const fetchBomVariance = (storeId: number, period: string) =>
  apiFetch<BomVarianceResponse>(`/v1/stores/${storeId}/bom-variance?period=${encodeURIComponent(period)}`);

export const recordPosSale = (payload: {
  storeId: number;
  periodYm?: string;
  menuItemId: number;
  qtySold: number;
  promoDiscountVnd?: number;
}) =>
  apiFetch<{ sale: unknown; eventTransport: string }>("/v1/pos-sales", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

export const upsertInventoryAudit = (
  storeId: number,
  payload: {
    periodYm: string;
    ingredientId: number;
    openingQty: number;
    closingQty: number;
  },
) =>
  apiFetch<{ analysis: BomVarianceResponse; eventTransport: string }>(
    `/v1/stores/${storeId}/inventory-audits`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

export const settleStoreRoyalty = (storeId: number, period: string) =>
  apiFetch<{ invoice: RoyaltyInvoiceRow; eventTransport: string }>(
    `/v1/stores/${storeId}/royalties/settle?period=${encodeURIComponent(period)}`,
    { method: "POST" },
  );

export const fetchRoyalties = () =>
  apiFetch<{ invoices: RoyaltyInvoiceRow[] }>("/v1/royalties");

export const payRoyaltyInvoice = (id: number) =>
  apiFetch<{ invoice: RoyaltyInvoiceRow; eventTransport: string }>(`/v1/royalties/${id}/pay`, {
    method: "POST",
  });

export const disputeRoyaltyInvoice = (id: number, reason: string) =>
  apiFetch<{ invoice: RoyaltyInvoiceRow }>(`/v1/royalties/${id}/dispute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
  });

export const voidRoyaltyInvoice = (id: number) =>
  apiFetch<{ invoice: RoyaltyInvoiceRow }>(`/v1/royalties/${id}/void`, {
    method: "POST",
  });

export const fetchSupplyOrders = () =>
  apiFetch<{ orders: SupplyOrderRow[] }>("/v1/supply-orders");

export const createSupplyOrder = (payload: {
  storeId: number;
  periodYm?: string;
  notes?: string;
  items: Array<{ ingredientId: number; qtyOrdered: number }>;
}) =>
  apiFetch<{ order: SupplyOrderRow }>("/v1/supply-orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

export const dispatchSupplyOrder = (id: number) =>
  apiFetch<{ order: SupplyOrderRow }>(`/v1/supply-orders/${id}/dispatch`, { method: "POST" });

export const deliverSupplyOrder = (id: number) =>
  apiFetch<{ order: SupplyOrderRow; creditedLines: number; eventTransport: string }>(
    `/v1/supply-orders/${id}/deliver`,
    { method: "POST" },
  );

export const fetchEvents = () =>
  apiFetch<{ redpandaConnected: boolean; events: StreamEventRow[] }>("/v1/events");

export async function downloadCsv(path: string, filename: string): Promise<void> {
  const session = getStoredSession();
  const res = await fetch(`${API_BASE}${path}`, {
    headers: session?.token ? { Authorization: `Bearer ${session.token}` } : {},
  });
  if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function buildSseUrl(token: string): string {
  return `${API_BASE}/v1/events/stream?token=${encodeURIComponent(token)}`;
}
