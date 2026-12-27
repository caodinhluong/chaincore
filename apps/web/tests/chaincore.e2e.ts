import { expect, test } from "@playwright/test";
import { currentPeriod } from "../src/lib/chaincore-helpers";

const [year, month] = currentPeriod().split("-").map(Number);
const ENDED = month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;

test.describe.serial(
  "ChainCore v2.0 Full-Stack Multi-Tenant Franchise Console (Real Chromium + NestJS + PG16 FORCE RLS + Redpanda)",
  () => {
    test("1. Cryptographic JWT AuthGate + 3-tier PostgreSQL FORCE RLS isolation + cross-tenant write block", async ({
      page,
    }) => {
      await page.goto("/");

      // Sign in as Store #1 -> strictly 1 visible store & cross-tenant write blocked by PostgreSQL RLS
      await page.getByTestId("demo-login-store1").click();
      await expect(page.getByTestId("active-role")).toHaveText("STORE");
      await expect(page.getByTestId("rls-proof-banner")).toContainText("chaincore_app");
      await expect(page.getByTestId("visible-store-count")).toHaveText("1");
      await expect(page.getByTestId("sse-status")).toContainText("LIVE SSE");
      await expect(page.getByTestId("redpanda-status")).toContainText("Connected");

      await page.getByTestId("btn-rls-probe").click();
      await expect(page.getByTestId("status-banner")).toContainText("hidden by PostgreSQL RLS");

      // Switch to Regional Partner #1 -> strictly 2 visible stores
      await page.getByTestId("logout-btn").click();
      await page.getByTestId("demo-login-partner1").click();
      await expect(page.getByTestId("active-role")).toHaveText("PARTNER");
      await expect(page.getByTestId("visible-store-count")).toHaveText("2");
      // The running month can be watched, not settled
      await expect(page.getByTestId("btn-settle-royalty")).toBeDisabled();

      // Switch to Franchisor HQ -> all 3 visible stores
      await page.getByTestId("logout-btn").click();
      await page.getByTestId("demo-login-hq").click();
      await expect(page.getByTestId("active-role")).toHaveText("HQ");
      await expect(page.getByTestId("visible-store-count")).toHaveText("3");
      await expect(page.getByTestId("btn-rls-probe")).toHaveCount(0);
    });

    test("2. POS sale ingest, BOM shrinkage remediation unlocking 1.5% rebate, royalty settlement & payment", async ({
      page,
    }) => {
      await page.goto("/");
      await page.getByTestId("demo-login-hq").click();
      await expect(page.getByTestId("visible-store-count")).toHaveText("3");

      // The month before the running one is over, so it can be settled
      await page.getByTestId("select-period").selectOption(ENDED);

      // Select Store #1 (starts in SHRINKAGE BREACH due to +14.5% Boba Pearl shrinkage)
      await page.getByTestId("store-card-STR-SGN-01").click();
      await expect(page.getByTestId("compliance-badge")).toContainText("SHRINKAGE BREACH");

      // Record 10 additional POS units -> emits chaincore.pos.recorded via Redpanda
      await page.getByTestId("input-pos-qty").fill("10");
      await page.getByTestId("btn-record-pos").click();
      await expect(page.getByTestId("status-banner")).toContainText("Recorded 10 POS");

      // Remediate Boba Pearl (ING-PEARL, id=3) physical closing count to 21,560g -> unlocks BRAND COMPLIANT
      await page.getByTestId("input-audit-closing").fill("21560");
      await page.getByTestId("btn-submit-audit").click();
      await expect(page.getByTestId("compliance-badge")).toContainText("BRAND COMPLIANT");

      // Settle royalty for STR-SGN-01 -> auto-switches to Royalty Ledger -> mark PAID
      await page.getByTestId("btn-settle-royalty").click();
      await expect(page.getByTestId("royalty-table")).toBeVisible();
      await expect(page.getByTestId("invoice-status-STR-SGN-01")).toHaveText("ISSUED");

      await page.getByTestId("btn-pay-invoice-STR-SGN-01").click();
      await expect(page.getByTestId("invoice-status-STR-SGN-01")).toHaveText("PAID");

      // The settled month no longer takes sales or counts
      await page.getByTestId("tab-bom").click();
      await expect(page.getByTestId("period-closed")).toBeVisible();
      await expect(page.getByTestId("btn-record-pos")).toBeDisabled();
      await expect(page.getByTestId("btn-submit-audit")).toBeDisabled();
    });

    test("3. Central Kitchen Supply Order lifecycle (Create -> Dispatch -> Deliver) & Redpanda Event Stream", async ({
      page,
    }) => {
      await page.goto("/");
      await page.getByTestId("demo-login-hq").click();
      await expect(page.getByTestId("active-role")).toHaveText("HQ");

      await page.getByTestId("tab-supply").click();
      await expect(page.getByTestId(/^supply-card-SUP-\d{4}-0001$/)).toBeVisible();

      // Create new supply order (number 2) -> Dispatch (HQ) -> Confirm Delivery (+Received Qty)
      await page.getByTestId("input-supply-qty").fill("1500");
      await page.getByTestId("btn-create-supply").click();
      await expect(page.getByTestId(/^supply-status-SUP-\d{4}-0002$/)).toHaveText("PENDING");

      await page.getByTestId(/^btn-dispatch-supply-SUP-\d{4}-0002$/).click();
      await expect(page.getByTestId(/^supply-status-SUP-\d{4}-0002$/)).toHaveText("DISPATCHED");

      await page.getByTestId(/^btn-deliver-supply-SUP-\d{4}-0002$/).click();
      await expect(page.getByTestId(/^supply-status-SUP-\d{4}-0002$/)).toHaveText("DELIVERED");

      // Verify Redpanda-consumed domain events in Tab 4
      await page.getByTestId("tab-events").click();
      await expect(page.getByTestId("events-stream-list")).toContainText("via redpanda");
      await expect(page.getByTestId("events-stream-list")).toContainText("chaincore.royalty.settled");
      await expect(page.getByTestId("events-stream-list")).toContainText("chaincore.supply.delivered");
    });
  },
);
