import { describe, expect, it } from "vitest";
import {
  canDispatchOrVoid,
  canSettleOrPay,
  fmtVND,
  invoiceStatusBadgeClass,
  supplyStatusBadgeClass,
} from "../chaincore-helpers";

describe("ChainCore v2.0 Multi-Tenant RBAC & UI Helpers", () => {
  it("enforces three-tier franchise hierarchy privileges", () => {
    expect(canDispatchOrVoid("HQ")).toBe(true);
    expect(canDispatchOrVoid("PARTNER")).toBe(false);
    expect(canDispatchOrVoid("STORE")).toBe(false);

    expect(canSettleOrPay("HQ")).toBe(true);
    expect(canSettleOrPay("PARTNER")).toBe(true);
    expect(canSettleOrPay("STORE")).toBe(false);
    expect(canSettleOrPay(null)).toBe(false);
  });

  it("formats VND currency cleanly from numbers and numeric strings", () => {
    expect(fmtVND(134400000)).toBe("134,400,000 ₫");
    expect(fmtVND("9952000")).toBe("9,952,000 ₫");
    expect(fmtVND("not-a-number")).toBe("0 ₫");
  });

  it("maps invoice and supply order lifecycle badges cleanly", () => {
    expect(invoiceStatusBadgeClass("PAID")).toContain("emerald");
    expect(invoiceStatusBadgeClass("DISPUTED")).toContain("amber");
    expect(invoiceStatusBadgeClass("ISSUED")).toContain("sky");
    expect(invoiceStatusBadgeClass("VOIDED")).toContain("slate");

    expect(supplyStatusBadgeClass("DELIVERED")).toContain("emerald");
    expect(supplyStatusBadgeClass("DISPATCHED")).toContain("sky");
    expect(supplyStatusBadgeClass("PENDING")).toContain("amber");
    expect(supplyStatusBadgeClass("CANCELLED")).toContain("rose");
  });
});
