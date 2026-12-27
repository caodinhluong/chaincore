import { describe, expect, it } from "vitest";
import {
  canSettle,
  complianceLabel,
  currentPeriod,
  fmtVND,
  invoiceStatusBadgeClass,
  isHq,
  recentPeriods,
  supplyStatusBadgeClass,
} from "../chaincore-helpers";

describe("ChainCore v2.0 Multi-Tenant RBAC & UI Helpers", () => {
  it("enforces three-tier franchise hierarchy privileges", () => {
    expect(isHq("HQ")).toBe(true);
    expect(isHq("PARTNER")).toBe(false);
    expect(isHq("STORE")).toBe(false);

    expect(canSettle("HQ")).toBe(true);
    expect(canSettle("PARTNER")).toBe(true);
    expect(canSettle("STORE")).toBe(false);
    expect(canSettle(null)).toBe(false);
  });

  it("formats VND currency cleanly from numbers and numeric strings", () => {
    expect(fmtVND(134400000)).toBe("134,400,000 ₫");
    expect(fmtVND("9952000")).toBe("9,952,000 ₫");
    expect(fmtVND("not-a-number")).toBe("0 ₫");
  });

  it("takes the running month from the business time zone", () => {
    expect(currentPeriod(new Date("2026-12-31T16:59:00Z"))).toBe("2026-12");
    expect(currentPeriod(new Date("2026-12-31T17:00:00Z"))).toBe("2027-01");
    expect(recentPeriods(3, new Date("2026-12-31T17:00:00Z"))).toEqual(["2027-01", "2026-12", "2026-11"]);
  });

  it("tells a missing count from shrinkage and from small portions", () => {
    expect(complianceLabel(true, ["NORMAL"])).toContain("BRAND COMPLIANT");
    expect(complianceLabel(false, ["SHRINKAGE_ALERT", "MISSING_AUDIT"])).toContain("COUNT MISSING");
    expect(complianceLabel(false, ["UNDER_PORTION_ALERT", "NORMAL"])).toContain("UNDER-PORTIONED");
    expect(complianceLabel(false, ["UNDER_PORTION_ALERT", "UNEXPECTED_USAGE"])).toContain("SHRINKAGE");
    // Between 5% and 8% no line raises an alert, the rebate is lost all the same.
    expect(complianceLabel(false, ["NORMAL"])).toContain("SHRINKAGE");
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
