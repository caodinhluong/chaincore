import { fmtVND, type TenantRole, type VarianceStatus } from "./chaincore-helpers";
import { createSseParser, type SseMessage } from "./sse";

export { fmtVND };
export type { TenantRole };

const API_BASE = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8087";
const SESSION_KEY = "chaincore_v2_session";
/** Whether a storage event means that another tab signed out or signed in as somebody else. */
export const isOtherSession = (e: StorageEvent, token: string) =>
  (e.key === SESSION_KEY || e.key === null) && getStoredSession()?.token !== token;

/** Sent on window when the API no longer accepts the session. */
export const SESSION_ENDED = "chaincore-session-ended";

export interface AuthUser {
  id: number;
  email: string;
  displayName: string;
  role: TenantRole;
  partnerId: number | null;
  storeId: number | null;
  /** Set after somebody else chose the password. The API answers nothing else until it is changed. */
  mustChangePassword: boolean;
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

/** An answer to a session that is no longer the stored one, say after switching accounts, ends nothing. */
function endSession(token: string | undefined): void {
  if (!token || getStoredSession()?.token !== token) return;
  clearSession();
  window.dispatchEvent(new Event(SESSION_ENDED));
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
  if (res.status === 401) endSession(session?.token);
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
  return (res.status === 204 ? undefined : await res.json()) as T;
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

/** Ends the session on the server too. The browser forgets it in any case. */
export async function logout(): Promise<void> {
  const token = getStoredSession()?.token;
  clearSession();
  if (!token) return;
  await fetch(`${API_BASE}/v1/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${token}` } }).catch(
    () => {},
  );
}

const send = <T>(method: string, path: string, body: unknown = {}) =>
  apiFetch<T>(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const changePassword = (currentPassword: string, newPassword: string) =>
  send<void>("POST", "/v1/auth/password", { currentPassword, newPassword });

export interface AdminPartner {
  id: number;
  code: string;
  name: string;
  region: string;
  royalty_rate: number;
  marketing_rate: number;
  min_royalty_floor_vnd: string;
  payment_term_days: number;
}

export interface AdminUser {
  id: number;
  email: string;
  display_name: string;
  role: TenantRole;
  partner_id: number | null;
  store_id: number | null;
  disabled_at: string | null;
  must_change_password: boolean;
}

export interface AdminData {
  partners: AdminPartner[];
  stores: Array<Omit<StoreRow, "partner_name">>;
  users: AdminUser[];
}

export type AdminKind = "partners" | "stores" | "users" | "ingredients" | "menu-items";

export const fetchAdmin = () => apiFetch<AdminData>("/v1/admin");

/** Adds a row, or changes the one with the id. A new account comes with a password that is shown once. */
export const saveAdmin = (kind: AdminKind, id: number | null, body: Record<string, unknown>) =>
  send<{ temporaryPassword?: string }>(id ? "PATCH" : "POST", `/v1/admin/${kind}${id ? `/${id}` : ""}`, body);

/** null takes the ingredient out of the recipe. */
export const setRecipeLine = (line: {
  menuItemId: number;
  ingredientId: number;
  qtyPerUnit: number | null;
  effectiveFrom: string;
}) => send<unknown>("PATCH", "/v1/catalog/bom", line);

/** null stops the sale. */
export const setPrice = (menuItemId: number, retailPriceVnd: number | null, effectiveFrom: string) =>
  send<unknown>("PATCH", `/v1/admin/menu-items/${menuItemId}/price`, { retailPriceVnd, effectiveFrom });

/** Withdraws what is planned from a month on: the price of an item, or one ingredient of its recipe. */
export const withdrawPlan = (menuItemId: number, ingredientId: number | null, from: string) =>
  send<void>(
    "DELETE",
    ingredientId ? `/v1/catalog/bom/${menuItemId}/${ingredientId}/${from}` : `/v1/admin/menu-items/${menuItemId}/price/${from}`,
  );

export const resetPassword = (id: number) =>
  send<{ temporaryPassword: string }>("POST", `/v1/admin/users/${id}/reset-password`);

export interface StoreRow {
  id: number;
  partner_id: number;
  partner_name: string;
  code: string;
  name: string;
  city: string;
  manager_name: string;
}

export interface RecipeRow {
  menu_item_id: number;
  menu_name: string;
  ingredient_id: number;
  ingredient_code: string;
  ingredient_name: string;
  unit: string;
  unit_cost_vnd: number;
  /** 0: taken out of the recipe */
  qty_per_unit: number;
  effective_from: string;
}

/** From a month on, until a newer one. 0: not sold */
export interface MenuPrice {
  menu_item_id: number;
  effective_from: string;
  retail_price_vnd: number;
}

export interface CatalogResponse {
  menuItems: Array<{
    id: number;
    code: string;
    name: string;
    category: string;
    /** This month, 0 when it is not sold. */
    retail_price_vnd: number;
  }>;
  menuPrices: MenuPrice[];
  ingredients: Array<{
    id: number;
    code: string;
    name: string;
    unit: string;
    unit_cost_vnd: number;
    active: boolean;
    min_order_qty: number;
    /** Above this difference there is an alert; up to rebate_pct a store earns the rebate. */
    alert_pct: number;
    rebate_pct: number;
  }>;
  bomRecipes: RecipeRow[];
  plannedRecipes: RecipeRow[];
}

export interface BomVarianceResponse {
  store: StoreRow & { royalty_rate: number; marketing_rate: number; min_royalty_floor_vnd: string };
  period: string;
  /** The numbers of the settlement, not of today's costs, names and rates. */
  storedAtSettlement: boolean;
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
      /** Missing in months that an earlier release has settled. */
      alertPct?: number;
      rebatePct?: number;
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
  /** Null for invoices of earlier releases. */
  due_on: string | null;
  overdue: boolean;
  received_vnd: string;
  outstanding_vnd: string;
  /** Sent back with every step, so that nobody decides about an invoice that has changed. */
  last_entry_id: number;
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
  received_by: string | null;
  delivery_note: string | null;
  checked_by: string | null;
  checked_at: string | null;
  check_note: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  created_at: string;
  items: Array<{
    id: number;
    ingredient_id: number;
    ingredient_code: string;
    ingredient_name: string;
    unit: string;
    qty_ordered: number;
    /** Null until the order is delivered. */
    qty_received: number | null;
    /** What HQ found. It counts instead. */
    qty_checked: number | null;
    received_vnd: string | null;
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
  apiFetch<{ sale: unknown }>("/v1/pos-sales", {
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
  apiFetch<{ analysis: BomVarianceResponse }>(
    `/v1/stores/${storeId}/inventory-audits`,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );

export const settleStoreRoyalty = (storeId: number, period: string) =>
  apiFetch<{ invoice: RoyaltyInvoiceRow }>(
    `/v1/stores/${storeId}/royalties/settle?period=${encodeURIComponent(period)}`,
    { method: "POST" },
  );

export const fetchRoyalties = () =>
  apiFetch<{ invoices: RoyaltyInvoiceRow[] }>("/v1/royalties");

/** Everything that happened to an invoice. Fields an earlier release did not record are null. */
export interface InvoiceEntry {
  id: number;
  kind: "ISSUED" | "PAYMENT" | "REFUND" | "DISPUTED" | "DISPUTE_REJECTED" | "VOIDED";
  /** Negative when money went back. */
  amount_vnd: string | null;
  method: "BANK" | "CASH" | "OFFSET" | null;
  reference: string | null;
  paid_on: string | null;
  note: string | null;
  actor: string | null;
  recorded_at: string | null;
}

export const fetchInvoiceEntries = (id: number) => apiFetch<{ entries: InvoiceEntry[] }>(`/v1/royalties/${id}/entries`);

export const addInvoiceMoney = (
  id: number,
  kind: "payments" | "refunds",
  body: { amountVnd: number; method: string; reference: string; paidOn: string; note: string; lastEntryId: number },
) => send<{ invoice: RoyaltyInvoiceRow }>("POST", `/v1/royalties/${id}/${kind}`, body);

export const answerInvoice = (id: number, step: "dispute" | "reject-dispute" | "void", reason: string, lastEntryId: number) =>
  send<{ invoice: RoyaltyInvoiceRow }>("POST", `/v1/royalties/${id}/${step}`, { reason, lastEntryId });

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

export const deliverSupplyOrder = (
  id: number,
  body: { note: string; items: Array<{ ingredientId: number; qtyReceived: number }> },
) => send<{ order: SupplyOrderRow }>("POST", `/v1/supply-orders/${id}/deliver`, body);

/** `checkedAt` is the last check the user saw, so that nobody takes back the check of a colleague. */
export const checkDelivery = (
  id: number,
  body: { note: string; checkedAt: string | null; items: Array<{ ingredientId: number; qtyReceived: number }> },
) => send<{ order: SupplyOrderRow }>("POST", `/v1/supply-orders/${id}/check`, body);

/** `status` is the one the user saw: goods that have left in the meantime are another matter. */
export const cancelSupplyOrder = (id: number, reason: string, status: SupplyOrderRow["status"]) =>
  send<{ order: SupplyOrderRow }>("POST", `/v1/supply-orders/${id}/cancel`, { reason, status });

export const fetchEvents = () =>
  apiFetch<{ redpandaConnected: boolean; events: StreamEventRow[] }>("/v1/events");

export async function downloadCsv(path: string, filename: string): Promise<void> {
  const session = getStoredSession();
  const res = await fetch(`${API_BASE}${path}`, {
    headers: session?.token ? { Authorization: `Bearer ${session.token}` } : {},
  });
  if (res.status === 401) endSession(session?.token);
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

/**
 * The live events of the session, until the returned function is called. EventSource cannot send a header, and a token
 * in the address would end up in logs.
 */
export function openEventStream(
  token: string,
  on: { message: (message: SseMessage) => void; offline: () => void },
): () => void {
  const stop = new AbortController();
  const read = async () => {
    const res = await fetch(`${API_BASE}/v1/events/stream`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: stop.signal,
    });
    if (res.status === 401) {
      endSession(token);
      stop.abort();
    }
    if (!res.ok || !res.body) return;
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    const parse = createSseParser();
    for (let part = await reader.read(); !part.done; part = await reader.read()) parse(part.value).forEach(on.message);
  };
  void (async () => {
    while (!stop.signal.aborted) {
      await read().catch(() => {});
      if (stop.signal.aborted) return;
      on.offline();
      await new Promise((r) => setTimeout(r, 3_000));
    }
  })();
  return () => stop.abort();
}
