# ADR-007: Checked Deliveries and Limits per Ingredient

- **Status:** Accepted
- **Date:** 2026-12-28
- **Scope:** `apps/api/src/app.controller.ts`, `apps/api/src/engines/supply.engine.ts`, `apps/api/src/engines/bom.engine.ts`, `apps/api/migrations/0007_deliveries_and_tolerances.sql`, `apps/web/src/components/SupplyOrders.tsx`

## Context

- A delivery always credited what had been ordered. When less arrived, the store had goods in its stock that it never got, and that looked like shrinkage.
- An order could not be cancelled.
- The limits for the alert (8 %) and for the rebate (5 %) and the smallest order (100) were the same for tea leaves, milk and cups.
- The quantity received decides about the rebate: opening + received - closing is what a store has used. A store that reports less than it got hides shrinkage, and every count on the shelf is still true.

## Decision

1. **A delivery names the quantity of every line.** Only that goes into the stock. A shortage needs a note. More than ordered is refused; what came in addition needs an order of its own.
2. **HQ checks deliveries.** The number of HQ is stored next to that of the store and counts instead of it. The stock changes by the difference. A check names the last one its sender knows, so an old form cannot take back the correction of a colleague.
3. **A month with an unchecked shortage cannot be settled.** The kitchen knows what it sent, so the store does not decide alone about something that can earn it money.
4. **Everybody who sees an order can cancel it until the kitchen has sent it.** After that only HQ can.
5. **Each ingredient has its own smallest order, alert limit and rebate limit.** The defaults are the earlier values. Like costs they have no month: they apply to every month that is not settled, and a settled month keeps those it was settled with.
6. **Limits have at most one decimal**, like the difference they are compared with, and are at most 50 %.
7. **The database checks the steps as well**, with a trigger on orders and a policy on their lines.

## Consequences

- A delivery counts in the month in which it is confirmed. A store that confirms late moves the goods into the next month; an order that nobody confirms does not stop a settlement. HQ sees such orders as `DISPATCHED` in the list.
- A partner has to wait for HQ to settle a month with a shortage. The console shows which deliveries are open.
- A delivery cannot be corrected once its month is settled. HQ has to void the invoice first.
- A store that reports a full delivery although less came is not stopped. That costs the store itself, because the missing goods look like shrinkage.
- Whoever calls `/deliver` without lines still confirms everything that was ordered.
- An API of the release before that still runs during the upgrade gets an error when it confirms a delivery. The order can be confirmed again afterwards.
