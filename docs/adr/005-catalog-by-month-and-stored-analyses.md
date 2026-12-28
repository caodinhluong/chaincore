# ADR-005: A Catalog That Counts by Month, and Stored Analyses

- **Status:** Accepted
- **Date:** 2026-12-27
- **Scope:** `apps/api/src/catalog.controller.ts`, `apps/api/src/db/recipes.ts`, `apps/api/migrations/0005_catalog_and_recipe_versions.sql`, `apps/web/src/components/CatalogPanel.tsx`

## Context

- Ingredients, menu items and new recipe lines could only be added with SQL.
- A recipe had one quantity. A change today also changed the analysis of every earlier month, and with it who earns the rebate for a month that is not settled yet.
- Stores may enter sales of an ended month until it is settled, so a new price would have been charged for old sales.
- The analysis of a settled month was calculated again at every request, with the costs, names and rates of that day.

## Decision

1. **Recipe lines and prices have the month from which they count.** The latest one up to the month applies. 0 takes the ingredient out, or stops the sale. There is no end month: ending something is one more row, so gaps and overlaps cannot occur.
2. **The unit is the month**, like for sales, counts and invoices. A date would promise a precision that sales without a day do not have.
3. **Ended months cannot be changed.** A trigger refuses it for the API role, so a request that waits past midnight is refused too. Changes are possible for the running month and up to 12 months ahead. A plan can be withdrawn.
4. **A settlement stores its analysis** next to the invoice, and a settled month shows that one. Voiding the invoice opens the month and calculates it again.
5. **Costs, names and rates have no month.** They apply to every month that is not settled. The amount of an invoice does not depend on costs or names.
6. **Nothing is deleted.** Ingredients can be put out of use, but not while an item on sale needs them: stores have to count them, so they must be able to order them.

## Consequences

- A new item can be sold from the month in which it is added. Sales of earlier months are refused, because no recipe could check them.
- A change in the running month applies to the whole month, also to sales that were entered before. The console therefore suggests the next month, except while a new item is set up.
- An item without a recipe can be sold: goods that are only resold have none. Its sales cannot be checked and still count for the rebate, as long as the month has any recipe to compare with. The console points out such items.
- Months that were settled before this release have no stored analysis. The console says so and shows today's calculation; the invoice itself is unchanged.
- An earlier release cannot run on the migrated database: `menu_items.retail_price_vnd` is gone, and it would add up all versions of a recipe. Going back needs a backup from before the upgrade.
