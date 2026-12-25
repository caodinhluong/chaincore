export type TenantRole = "HQ" | "PARTNER" | "STORE";

export function canSettleOrPay(role?: TenantRole | null): boolean {
  return role === "HQ" || role === "PARTNER";
}

export function canDispatchOrVoid(role?: TenantRole | null): boolean {
  return role === "HQ";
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
