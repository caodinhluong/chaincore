import type { MenuPrice } from "./api";
export type TenantRole = "HQ" | "PARTNER" | "STORE";

export function canSettle(role?: TenantRole | null): boolean {
  return role === "HQ" || role === "PARTNER";
}

/** Dispatching, voiding and confirming a payment. */
export function isHq(role?: TenantRole | null): boolean {
  return role === "HQ";
}

/** The day in the business time zone, as YYYY-MM-DD. The API decides by the same rule. */
export function today(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** The running month, as YYYY-MM. */
export const currentPeriod = (now: Date = new Date()): string => today(now).slice(0, 7);

/** The running month and those before it, newest first. */
export function recentPeriods(count: number, now: Date = new Date()): string[] {
  const [year, month] = currentPeriod(now).split("-").map(Number);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(year, month - 1 - i)).toISOString().slice(0, 7));
}

/** The running month and those after it. */
export function comingPeriods(count: number, now: Date = new Date()): string[] {
  const [year, month] = currentPeriod(now).split("-").map(Number);
  return Array.from({ length: count }, (_, i) => new Date(Date.UTC(year, month - 1 + i)).toISOString().slice(0, 7));
}

/** The price that applies in a month, 0 when the item is not sold then. */
export function priceIn(prices: MenuPrice[], menuItemId: number, month: string): number {
  const known = prices.filter((p) => p.menu_item_id === menuItemId && p.effective_from <= month);
  return known.sort((a, b) => b.effective_from.localeCompare(a.effective_from))[0]?.retail_price_vnd ?? 0;
}

/** Set only in a build made for the demo, see AuthGate. */
export const DEMO_BUILD = process.env.NEXT_PUBLIC_DEMO_LOGIN === "true";

export type VarianceStatus =
  | "SHRINKAGE_ALERT"
  | "UNDER_PORTION_ALERT"
  | "MISSING_AUDIT"
  | "UNEXPECTED_USAGE"
  | "NORMAL";

/** Why a store gets the rebate or not, in one label. */
export function complianceLabel(compliant: boolean, statuses: VarianceStatus[]): string {
  if (compliant) return "BRAND COMPLIANT (Earns 1.5% Rebate)";
  if (statuses.length === 0) return "NO RECIPES (No Rebate)";
  if (statuses.includes("MISSING_AUDIT")) return "STOCK COUNT MISSING (No Rebate)";
  if (statuses.includes("UNDER_PORTION_ALERT") && !statuses.some((s) => s === "SHRINKAGE_ALERT" || s === "UNEXPECTED_USAGE")) {
    return "UNDER-PORTIONED (Rebate Forfeited)";
  }
  return "SHRINKAGE BREACH (Rebate Forfeited)";
}

export function varianceTone(status: VarianceStatus): { text: string; badge: string } {
  switch (status) {
    case "NORMAL":
      return { text: "text-emerald-400", badge: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300" };
    case "SHRINKAGE_ALERT":
    case "UNEXPECTED_USAGE":
      return { text: "text-rose-400", badge: "border-rose-500/40 bg-rose-500/15 text-rose-300" };
    default:
      return { text: "text-amber-300", badge: "border-amber-500/40 bg-amber-500/15 text-amber-300" };
  }
}

export function fmtVND(v: number | string): string {
  const num = typeof v === "string" ? Number(v) : v;
  if (!Number.isFinite(num)) return "0 ₫";
  return `${Math.round(num).toLocaleString("en-US")} ₫`;
}

export function invoiceStatusBadgeClass(status: string): string {
  switch (status) {
    case "PAID":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
    case "DISPUTED":
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
    case "VOIDED":
      return "border-slate-600 bg-slate-800 text-slate-400";
    default:
      return "border-sky-500/40 bg-sky-500/15 text-sky-300";
  }
}

export function supplyStatusBadgeClass(status: string): string {
  switch (status) {
    case "DELIVERED":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
    case "DISPATCHED":
      return "border-sky-500/40 bg-sky-500/15 text-sky-300";
    case "CANCELLED":
      return "border-rose-500/40 bg-rose-500/15 text-rose-300";
    default:
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
  }
}
