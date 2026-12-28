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

      // The money arrives in two parts
      await page.getByTestId("btn-pay-invoice-STR-SGN-01").click();
      await page.getByTestId("field-amount").fill("1000000");
      await page.getByTestId("field-reference").fill("FT-0001");
      await page.getByTestId("btn-save-invoice").click();
      await expect(page.getByTestId("invoice-received-STR-SGN-01")).toContainText("1,000,000");
      await expect(page.getByTestId("invoice-status-STR-SGN-01")).toHaveText("ISSUED");
      await expect(page.getByTestId("btn-void-invoice-STR-SGN-01")).toHaveCount(0);

      // The form offers what is still open
      await page.getByTestId("btn-pay-invoice-STR-SGN-01").click();
      await page.getByTestId("field-reference").fill("FT-0002");
      await page.getByTestId("btn-save-invoice").click();
      await expect(page.getByTestId("invoice-status-STR-SGN-01")).toHaveText("PAID");
      await page.getByTestId("btn-history-STR-SGN-01").click();
      const history = page.getByTestId("invoice-history").locator("li");
      await expect(history).toHaveCount(3);
      await expect(history.nth(1)).toContainText("FT-0001");
      await expect(history.nth(2)).toContainText("hq@chaincore.dev");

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

      // 1,500 were ordered and 1,200 arrive
      await page.getByTestId(/^btn-deliver-supply-SUP-\d{4}-0002$/).click();
      await page.getByTestId(/^field-received-/).fill("1200");
      await page.getByTestId("field-supply-note").fill("One bag was torn");
      await page.getByTestId("btn-save-supply").click();
      await expect(page.getByTestId(/^supply-status-SUP-\d{4}-0002$/)).toHaveText("DELIVERED");
      await expect(page.getByTestId(/^supply-item-SUP-\d{4}-0002-/)).toContainText("received 1,200");

      // HQ confirmed the delivery itself. It corrects the number, and the first one stays visible.
      await page.getByTestId(/^btn-check-supply-SUP-\d{4}-0002$/).click();
      await page.getByTestId(/^field-received-/).fill("1300");
      await page.getByTestId("field-supply-note").fill("Weighed again");
      await page.getByTestId("btn-save-supply").click();
      await expect(page.getByTestId(/^supply-item-SUP-\d{4}-0002-/)).toContainText("received 1,300 g (the store said 1,200)");

      await page.getByTestId("btn-create-supply").click();
      await page.getByTestId(/^btn-cancel-supply-SUP-\d{4}-0003$/).click();
      await page.getByTestId("field-supply-note").fill("Ordered twice");
      await page.getByTestId("btn-save-supply").click();
      await expect(page.getByTestId(/^supply-status-SUP-\d{4}-0003$/)).toHaveText("CANCELLED");

      // Verify Redpanda-consumed domain events in Tab 4
      await page.getByTestId("tab-events").click();
      await expect(page.getByTestId("events-stream-list")).toContainText("via redpanda");
      await expect(page.getByTestId("events-stream-list")).toContainText("chaincore.royalty.settled");
      await expect(page.getByTestId("events-stream-list")).toContainText("chaincore.supply.delivered");
    });

    test("4. HQ sets up a partner, a store and its account; the account replaces its password and is disabled again", async ({
      page,
      browser,
    }) => {
      const tag = Date.now().toString(36).toUpperCase();
      const email = `store-${tag.toLowerCase()}@example.com`;
      const fill = async (values: Record<string, string>) => {
        for (const [name, value] of Object.entries(values)) await page.getByTestId(`field-${name}`).fill(value);
      };
      page.on("dialog", (d) => d.accept());
      const urls: string[] = [];

      await page.goto("/");
      await page.getByTestId("demo-login-hq").click();
      await page.getByTestId("tab-admin").click();

      await page.getByTestId("btn-new-partners").click();
      await fill({
        code: `PTN-${tag}`,
        name: "Da Nang Tea",
        region: "Central",
        royaltyRate: "5.5",
        marketingRate: "2",
        minRoyaltyFloorVnd: "3000000",
      });
      await page.getByTestId("btn-save-admin").click();
      await expect(page.getByTestId(`row-PTN-${tag}`)).toContainText("5.5% + 2%");

      await page.getByTestId("btn-new-stores").click();
      await page.getByTestId("field-partnerId").selectOption({ label: `PTN-${tag} · Da Nang Tea` });
      await fill({ code: `STR-${tag}`, name: "Dragon Bridge", city: "Da Nang", managerName: "Lan" });
      await page.getByTestId("btn-save-admin").click();
      await expect(page.getByTestId(`row-STR-${tag}`)).toContainText("Dragon Bridge");

      await page.getByTestId("btn-new-users").click();
      await fill({ email, displayName: "Lan" });
      await page.getByTestId("field-storeId").selectOption({ label: `STR-${tag} · Dragon Bridge` });
      await page.getByTestId("btn-save-admin").click();
      await expect(page.getByTestId(`row-${email}`)).toContainText("Temporary password");
      const temporary = await page.getByTestId("temporary-password").locator("code").innerText();

      const other = await browser.newContext();
      const store = await other.newPage();
      store.on("request", (r) => urls.push(r.url()));
      const signIn = async (password: string) => {
        await store.getByLabel("Email").fill(email);
        await store.getByLabel("Password").fill(password);
        await store.getByRole("button", { name: "Sign In with JWT" }).click();
      };
      await store.goto("/");
      await signIn(temporary);
      await expect(store.getByTestId("password-form")).toContainText("Choose your own password");
      const change = async (current: string, next: string) => {
        await store.getByTestId("input-password-current").fill(current);
        await store.getByTestId("input-password-next").fill(next);
        await store.getByTestId("input-password-repeat").fill(next);
        await store.getByTestId("btn-save-password").click();
      };
      await change("not the password", "violet harbour 42");
      await expect(store.getByTestId("password-form").getByRole("alert")).toContainText("current password is wrong");
      await change(temporary, "violet harbour 42");
      await expect(store.getByTestId("active-role")).toHaveText("STORE");
      await expect(store.getByTestId("visible-store-count")).toHaveText("1");
      await expect(store.getByTestId("sse-status")).toContainText("LIVE SSE");
      await expect(store.getByTestId("tab-admin")).toHaveCount(0);
      // The session survives a reload and never appears in an address
      await store.reload();
      await expect(store.getByTestId("active-role")).toHaveText("STORE");
      expect(urls.some((u) => u.endsWith("/v1/events/stream"))).toBe(true);
      expect(urls.filter((u) => /token|eyJ/i.test(u))).toEqual([]);

      // A new name does not disturb the session
      await page.getByTestId(`btn-edit-${email}`).click();
      await fill({ displayName: "Lan Anh" });
      await page.getByTestId("btn-save-admin").click();
      await expect(page.getByTestId(`row-${email}`)).toContainText("Lan Anh");
      await store.reload();
      await expect(store.getByTestId("active-role")).toHaveText("STORE");

      // Signing out in one tab signs out the other tabs
      const secondTab = await other.newPage();
      await secondTab.goto("/");
      await secondTab.getByTestId("logout-btn").click();
      await expect(store.getByTestId("auth-notice")).toContainText("session has ended");
      await signIn("violet harbour 42");
      await expect(store.getByTestId("sse-status")).toContainText("LIVE SSE");

      // Without any click: the live stream is closed and the console asks to sign in again
      await page.getByTestId(`btn-toggle-${email}`).click();
      await expect(page.getByTestId(`row-${email}`)).toContainText("Disabled");
      await expect(store.getByTestId("auth-notice")).toContainText("session has ended", { timeout: 20_000 });
      await signIn("violet harbour 42");
      await expect(store.getByRole("alert").first()).toContainText("Invalid email or password");
      await other.close();
    });

    test("5. HQ adds an ingredient and a menu item with a recipe; a store sells it until HQ stops the sale", async ({
      page,
      browser,
    }) => {
      const tag = Date.now().toString(36).toUpperCase();
      const [oat, latte] = [`ING-${tag}`, `MNU-${tag}`];
      const fill = async (values: Record<string, string>) => {
        for (const [name, value] of Object.entries(values)) await page.getByTestId(`field-${name}`).fill(value);
      };

      await page.goto("/");
      await page.getByTestId("demo-login-hq").click();
      await page.getByTestId("tab-catalog").click();

      await page.getByTestId("btn-new-ingredients").click();
      await fill({ code: oat, name: "Oat Milk", unit: "ml", unitCostVnd: "60" });
      await page.getByTestId("btn-save-admin").click();
      await expect(page.getByTestId(`row-${oat}`)).toContainText("In use");

      await page.getByTestId("btn-new-menu-items").click();
      await fill({ code: latte, name: "Oat Latte", category: "Milk Tea", retailPriceVnd: "70000" });
      await page.getByTestId("btn-save-admin").click();
      const recipe = page.getByTestId(`recipe-${latte}`);
      await expect(recipe).toContainText("No recipe");

      const change = page.getByTestId("form-change");
      await page.getByTestId(`btn-new-line-${latte}`).click();
      await page.getByTestId("field-ingredient").selectOption({ label: `${oat} (ml)` });
      await fill({ value: "200" });
      await page.getByTestId("btn-save-change").click();
      await expect(recipe).toContainText("Oat Milk: 200 ml");

      // The recipe of a new item has to be complete in its first month
      await page.getByTestId(`btn-new-line-${latte}`).click();
      await page.getByTestId("field-ingredient").selectOption({ label: "ING-TEA (g)" });
      await fill({ value: "20" });
      await page.getByTestId("btn-save-change").click();
      await expect(change).toHaveCount(0);
      await expect(recipe).toContainText("ING-TEA");
      await expect(recipe).not.toContainText("From ");

      // A change for next month is a plan, and this month keeps what it has
      await page.getByTestId(`btn-line-${latte}-${oat}`).click();
      await fill({ value: "180" });
      await page.getByTestId("field-from").selectOption({ index: 1 });
      await page.getByTestId("btn-save-change").click();
      await expect(recipe).toContainText(/From \d{4}-\d{2}: \S+ Oat Milk: 180 ml/);
      await expect(recipe).toContainText("Oat Milk: 200 ml");
      await page.getByTestId(`btn-line-${latte}-${oat}`).click();
      await expect(page.getByTestId("later-plan")).toContainText("stays");
      await page.getByTestId("field-from").selectOption({ index: 1 });
      await expect(page.getByTestId("later-plan")).toContainText("replaces");
      await page.getByTestId(`btn-plan-${latte}-${oat}`).click();
      await page.getByTestId("btn-withdraw-plan").click();
      await expect(change).toHaveCount(0);
      await expect(recipe).not.toContainText("180 ml");

      const other = await browser.newContext();
      const store = await other.newPage();
      await store.goto("/");
      await store.getByTestId("demo-login-store1").click();
      await expect(store.getByTestId("tab-catalog")).toHaveCount(0);
      await store.getByTestId("select-pos-item").selectOption({ label: `${latte} — Oat Latte` });
      await store.getByTestId("input-pos-qty").fill("3");
      await store.getByTestId("btn-record-pos").click();
      await expect(store.getByTestId("status-banner")).toContainText("Recorded 3 POS");

      // What is in a recipe has to stay orderable
      await page.getByTestId(`btn-toggle-${oat}`).click();
      await expect(page.getByTestId("catalog-error")).toContainText(latte);
      await page.getByTestId(`btn-line-${latte}-price`).click();
      await page.getByTestId("field-from").selectOption({ index: 0 });
      await page.getByTestId("btn-end-line").click();
      await expect(page.getByTestId(`row-${latte}`)).toContainText("Not sold");

      // The store still has it selected: nothing else is sold in its place
      await store.getByTestId("select-period").selectOption(ENDED);
      await expect(store.getByTestId("select-pos-item")).toHaveValue("0");
      await expect(store.getByTestId("btn-record-pos")).toBeDisabled();
      await page.getByTestId(`btn-toggle-${oat}`).click();
      await expect(page.getByTestId(`row-${oat}`)).toContainText("Not in use");
      await store.reload();
      await expect(store.getByTestId("select-pos-item").locator("option").first()).toBeAttached();
      await expect(store.getByTestId("select-pos-item")).not.toContainText(latte);
      await other.close();
    });
  },
);
