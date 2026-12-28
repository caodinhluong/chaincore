"use client";

import React, { useState } from "react";
import {
  type AdminKind,
  type CatalogResponse,
  fmtVND,
  type RecipeRow,
  saveAdmin,
  setPrice,
  setRecipeLine,
  withdrawPlan,
} from "@/lib/api";
import { comingPeriods } from "@/lib/chaincore-helpers";
import EntitySection, { BUTTON, INPUT, PRIMARY } from "@/components/EntitySection";

interface CatalogPanelProps {
  catalog: CatalogResponse;
  /** Loads the catalog again; the rest of the console uses it too. */
  onChanged: () => Promise<void>;
}

/** Changes the price of an item (`ingredientId` null) or one ingredient of its recipe from a month on. */
interface ChangeForm {
  menuItemId: number;
  ingredientId: string | null;
  value: string;
  from: string;
  /** It applies already or is planned, so it can end. */
  listed: boolean;
  /** The month of the plan that is being changed. */
  plan: string | null;
}

interface Line {
  key: string;
  testId: string;
  ingredientId: number | null;
  label: React.ReactNode;
  value: number;
  from: string;
  planned: boolean;
}

export default function CatalogPanel({ catalog, onChanged }: CatalogPanelProps) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<ChangeForm | null>(null);
  const months = comingPeriods(12);
  const [month, nextMonth] = months;
  const { menuItems, menuPrices, ingredients, bomRecipes, plannedRecipes } = catalog;

  const run = async (work: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await onChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nothing was changed");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = (kind: AdminKind) => (id: number | null, body: Record<string, unknown>) =>
    run(() => saveAdmin(kind, id, body));

  const closeAfter = async (work: () => Promise<unknown>) => {
    if (await run(work)) setForm(null);
  };
  /** null: no longer sold, or taken out of the recipe */
  const saveChange = ({ menuItemId, ingredientId, from }: ChangeForm, value: number | null) =>
    closeAfter(() =>
      ingredientId === null
        ? setPrice(menuItemId, value, from)
        : setRecipeLine({ menuItemId, ingredientId: Number(ingredientId), qtyPerUnit: value, effectiveFrom: from }),
    );

  const linesOf = (item: CatalogResponse["menuItems"][number]): Line[] => {
    const recipeLine = (r: RecipeRow, planned: boolean): Line => ({
      key: `${r.ingredient_id} ${r.effective_from}`,
      testId: r.ingredient_code,
      ingredientId: r.ingredient_id,
      label: (
        <>
          <span className="font-mono text-fuchsia-300">{r.ingredient_code}</span> {r.ingredient_name}:{" "}
          {r.qty_per_unit > 0 ? `${r.qty_per_unit.toLocaleString("en-US")} ${r.unit}` : "taken out"}
        </>
      ),
      value: r.qty_per_unit,
      from: r.effective_from,
      planned,
    });
    const priceLine = (price: number, from: string, planned: boolean): Line => ({
      key: `price ${from}`,
      testId: "price",
      ingredientId: null,
      label: price > 0 ? `Price: ${fmtVND(price)}` : "Not sold",
      value: price,
      from,
      planned,
    });
    return [
      priceLine(item.retail_price_vnd, month, false),
      ...menuPrices
        .filter((p) => p.menu_item_id === item.id && p.effective_from > month)
        .map((p) => priceLine(p.retail_price_vnd, p.effective_from, true)),
      ...bomRecipes.filter((r) => r.menu_item_id === item.id).map((r) => recipeLine(r, false)),
      ...plannedRecipes.filter((r) => r.menu_item_id === item.id).map((r) => recipeLine(r, true)),
    ];
  };

  return (
    <div className="space-y-5" data-testid="catalog-panel">
      {error && (
        <div
          role="alert"
          data-testid="catalog-error"
          className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          {error}
        </div>
      )}

      <EntitySection
        kind="ingredients"
        title="Ingredients"
        one="ingredient"
        columns={["Code", "Name", "Unit", "Cost per unit", "Smallest order", "Alert / rebate", "State"]}
        busy={busy}
        editNote="A new cost applies to new orders. Cost and limits apply to every month that is not settled yet, also for the rebate. A store that uses much less than the recipes loses the rebate at the alert limit."
        fields={() => [
          { name: "code", label: "Code, for example ING-MILK", onlyNew: true },
          { name: "name", label: "Name" },
          { name: "unit", label: "Unit of recipes, counts and orders, for example g", onlyNew: true },
          { name: "unitCostVnd", label: "Cost per unit (VND)", type: "number", send: Number },
          { name: "minOrderQty", label: "Smallest order", type: "number", step: 0.01, send: Number },
          { name: "alertPct", label: "Alert above a difference of (%)", type: "number", max: 50, step: 0.1, group: "tolerance", send: Number },
          { name: "rebatePct", label: "Rebate up to a shrinkage of (%)", type: "number", max: 50, step: 0.1, group: "tolerance", send: Number },
        ]}
        rows={ingredients.map((i) => ({
          id: i.id,
          testId: i.code,
          cells: [i.code, i.name, i.unit, fmtVND(i.unit_cost_vnd), `${i.min_order_qty.toLocaleString("en-US")} ${i.unit}`, `${i.alert_pct}% / ${i.rebate_pct}%`, i.active ? "In use" : "Not in use"],
          values: {
            code: i.code,
            name: i.name,
            unit: i.unit,
            unitCostVnd: String(i.unit_cost_vnd),
            minOrderQty: String(i.min_order_qty),
            alertPct: String(i.alert_pct),
            rebatePct: String(i.rebate_pct),
          },
          actions: (
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              data-testid={`btn-toggle-${i.code}`}
              onClick={() => run(() => saveAdmin("ingredients", i.id, { active: !i.active }))}
            >
              {i.active ? "Stop using" : "Use again"}
            </button>
          ),
        }))}
        initial={{ minOrderQty: "100", alertPct: "8", rebatePct: "5" }}
        onSave={save("ingredients")}
      />

      <EntitySection
        kind="menu-items"
        title="Menu items"
        one="menu item"
        columns={["Code", "Name", "Category", "Price this month"]}
        busy={busy}
        fields={(_, id) => [
          { name: "code", label: "Code, for example MNU-04", onlyNew: true },
          { name: "name", label: "Name" },
          { name: "category", label: "Category" },
          ...(id === null
            ? [{ name: "retailPriceVnd", label: "Price from this month on (VND)", type: "number" as const, send: Number }]
            : []),
        ]}
        rows={menuItems.map((m) => ({
          id: m.id,
          testId: m.code,
          cells: [m.code, m.name, m.category, m.retail_price_vnd > 0 ? fmtVND(m.retail_price_vnd) : "Not sold"],
          values: { code: m.code, name: m.name, category: m.category },
        }))}
        onSave={save("menu-items")}
      />

      <section className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
        <h2 className="text-sm font-bold text-white">Prices and recipes in {month}</h2>
        <p className="text-[11px] text-slate-400">
          A change counts from the month you choose. Months that have ended keep what they had. Stores have to count every
          ingredient of the items on sale, or they lose the rebate of that month.
        </p>
        {menuItems.map((m) => {
          const lines = linesOf(m);
          const hasRecipe = lines.some((l) => l.ingredientId !== null);
          // The recipe of a new item is still being set up, and has to be complete for the month it is first sold in.
          const isNew = !menuPrices.some((p) => p.menu_item_id === m.id && p.effective_from < month);
          const recipeMonth = isNew || !hasRecipe ? month : nextMonth;
          const open = form?.menuItemId === m.id ? form : null;
          const later =
            open &&
            lines.find(
              (l) =>
                l.planned && l.from >= open.from && l.from !== open.plan && String(l.ingredientId) === String(open.ingredientId),
            );
          return (
            <div key={m.id} data-testid={`recipe-${m.code}`} className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  <span className="font-mono text-fuchsia-300">{m.code}</span> {m.name}
                </span>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  data-testid={`btn-new-line-${m.code}`}
                  onClick={() =>
                    setForm({
                      menuItemId: m.id,
                      ingredientId: "",
                      value: "",
                      from: recipeMonth,
                      listed: false,
                      plan: null,
                    })
                  }
                >
                  Add ingredient
                </button>
              </div>
              <ul className="mt-2 space-y-1.5 text-slate-300">
                {lines.map((l) => (
                  <li key={l.key} className={`flex items-center justify-between gap-2 ${l.planned ? "text-sky-300" : ""}`}>
                    <span>
                      {l.planned && `From ${l.from}: `}
                      {l.label}
                    </span>
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={busy}
                      data-testid={`btn-${l.planned ? "plan" : "line"}-${m.code}-${l.testId}`}
                      onClick={() =>
                        setForm({
                          menuItemId: m.id,
                          ingredientId: l.ingredientId === null ? null : String(l.ingredientId),
                          value: l.value > 0 ? String(l.value) : "",
                          from: l.planned ? l.from : l.ingredientId === null ? nextMonth : recipeMonth,
                          listed: l.value > 0,
                          plan: l.planned ? l.from : null,
                        })
                      }
                    >
                      Change
                    </button>
                  </li>
                ))}
              </ul>
              {!hasRecipe && (
                <p className="mt-2 text-amber-300">No recipe: sales of this item explain no use of ingredients.</p>
              )}
              {open && (
                <form
                  data-testid="form-change"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveChange(open, Number(open.value));
                  }}
                  className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-800 pt-3 sm:grid-cols-4"
                >
                  {open.ingredientId !== null && (
                    <label className="text-[11px] text-slate-400">
                      Ingredient
                      <select
                        required
                        disabled={open.listed || open.plan !== null}
                        data-testid="field-ingredient"
                        value={open.ingredientId}
                        onChange={(e) => setForm({ ...open, ingredientId: e.target.value })}
                        className={INPUT}
                      >
                        <option value="">Choose…</option>
                        {ingredients
                          .filter((i) => i.active || String(i.id) === open.ingredientId)
                          .map((i) => (
                            <option key={i.id} value={i.id}>
                              {i.code} ({i.unit})
                            </option>
                          ))}
                      </select>
                    </label>
                  )}
                  <label className="text-[11px] text-slate-400">
                    {open.ingredientId === null ? "Price (VND)" : "Quantity per unit sold"}
                    <input
                      type="number"
                      required
                      min={0}
                      step={open.ingredientId === null ? 1 : "any"}
                      data-testid="field-value"
                      value={open.value}
                      onChange={(e) => setForm({ ...open, value: e.target.value })}
                      className={INPUT}
                    />
                  </label>
                  <label className="text-[11px] text-slate-400">
                    From month
                    <select
                      data-testid="field-from"
                      disabled={open.plan !== null}
                      value={open.from}
                      onChange={(e) => setForm({ ...open, from: e.target.value })}
                      className={INPUT}
                    >
                      {months.map((p) => (
                        <option key={p} value={p}>
                          {p}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="flex flex-wrap items-end gap-2">
                    <button type="submit" disabled={busy} data-testid="btn-save-change" className={PRIMARY}>
                      Save
                    </button>
                    {open.listed && (
                      <button
                        type="button"
                        className={BUTTON}
                        disabled={busy}
                        data-testid="btn-end-line"
                        onClick={() => void saveChange(open, null)}
                      >
                        {open.ingredientId === null ? "Stop selling" : "Take out"} from {open.from}
                      </button>
                    )}
                    {open.plan && (
                      <button
                        type="button"
                        className={BUTTON}
                        disabled={busy}
                        data-testid="btn-withdraw-plan"
                        onClick={() =>
                          void closeAfter(() =>
                            withdrawPlan(m.id, open.ingredientId === null ? null : Number(open.ingredientId), open.from),
                          )
                        }
                      >
                        Withdraw plan
                      </button>
                    )}
                    <button type="button" className={BUTTON} onClick={() => setForm(null)}>
                      Cancel
                    </button>
                  </div>
                  {open.from === month && (
                    <p className="text-[11px] text-amber-300 sm:col-span-4">
                      {open.ingredientId === null
                        ? "This applies to every sale of this month that is entered from now on. Sales that are entered keep their price."
                        : "This changes the analysis of the whole running month, also for sales that are entered already."}
                    </p>
                  )}
                  {later && (
                    <p data-testid="later-plan" className="text-[11px] text-amber-300 sm:col-span-4">
                      {later.from === open.from
                        ? `This replaces the change that is planned from ${later.from}.`
                        : `Another change is planned from ${later.from} and stays. Withdraw it if it no longer fits.`}
                    </p>
                  )}
                </form>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}
