"use client";

import React, { useState } from "react";
import { cancelSupplyOrder, checkDelivery, deliverSupplyOrder, dispatchSupplyOrder, fmtVND, type SupplyOrderRow } from "@/lib/api";
import { supplyStatusBadgeClass } from "@/lib/chaincore-helpers";
import { BUTTON, INPUT, PRIMARY } from "@/components/EntitySection";

interface SupplyOrdersProps {
  orders: SupplyOrderRow[];
  isHq: boolean;
  /** Loads the orders again; a delivery also changes the stock. */
  onChanged: () => Promise<void>;
}

interface StepForm {
  order: SupplyOrderRow;
  step: "deliver" | "check" | "cancel";
  /** What arrived, by ingredient. */
  received: Record<number, string>;
  note: string;
}

type Item = SupplyOrderRow["items"][number];
/** What counts for the stock: the number of HQ, if there is one. */
const counted = (i: Item) => i.qty_checked ?? i.qty_received;

const LABELS = {
  deliver: { save: "Add to the stock", why: "Why less has arrived" },
  check: { save: "Save the checked quantities", why: "Why the quantity is corrected" },
  cancel: { save: "Cancel the order", why: "Why it is cancelled" },
};

export default function SupplyOrders({ orders, isHq, onChanged }: SupplyOrdersProps) {
  const [form, setForm] = useState<StepForm | null>(null);
  const [error, setError] = useState<{ orderId: number; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (order: SupplyOrderRow, work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      setForm((f) => (f?.order.id === order.id ? null : f));
    } catch (e) {
      setError({ orderId: order.id, text: e instanceof Error ? e.message : "Nothing was changed" });
    } finally {
      // Also after a refusal: the reason is often that the order has changed.
      await onChanged();
      setBusy(false);
    }
  };

  const open = (order: SupplyOrderRow, step: StepForm["step"]) => {
    setError(null);
    setForm({
      order,
      step,
      received: Object.fromEntries(order.items.map((i) => [i.ingredient_id, String(counted(i) ?? i.qty_ordered)])),
      note: "",
    });
  };

  const submit = ({ order, step, received, note }: StepForm) =>
    run(order, () => {
      if (step === "cancel") return cancelSupplyOrder(order.id, note, order.status);
      const items = order.items.map((i) => ({ ingredientId: i.ingredient_id, qtyReceived: Number(received[i.ingredient_id]) }));
      return step === "check"
        ? checkDelivery(order.id, { note, items, checkedAt: order.checked_at })
        : deliverSupplyOrder(order.id, { note, items });
    });

  return (
    <div data-testid="supply-orders-list" className="space-y-3">
      {orders.map((ord) => {
        // An order that somebody else has changed closes the form, which shows old numbers.
        const current =
          form?.order.id === ord.id && ord.status === form.order.status && ord.checked_at === form.order.checked_at ? form : null;
        const noteNeeded =
          !!current &&
          (current.step === "cancel" ||
            ord.items.some((i) => Number(current.received[i.ingredient_id]) !== (counted(i) ?? i.qty_ordered)));
        const unchecked =
          ord.status === "DELIVERED" && !ord.checked_by && ord.items.some((i) => (i.qty_received ?? 0) < i.qty_ordered);
        const receivedVnd = ord.items.reduce((sum, i) => sum + Number(i.received_vnd ?? 0), 0);
        const button = (step: "dispatch" | StepForm["step"], label: string, onClick: () => void) => (
          <button
            type="button"
            data-testid={`btn-${step}-supply-${ord.order_code}`}
            disabled={busy}
            onClick={onClick}
            className={BUTTON}
          >
            {label}
          </button>
        );
        return (
          <div
            key={ord.id}
            data-testid={`supply-card-${ord.order_code}`}
            className="rounded-xl border border-slate-800 bg-slate-900/60 p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-sm font-bold text-fuchsia-300">{ord.order_code}</span>
                  <span
                    data-testid={`supply-status-${ord.order_code}`}
                    className={`rounded border px-2 py-0.5 text-[10px] font-bold ${supplyStatusBadgeClass(ord.status)}`}
                  >
                    {ord.status}
                  </span>
                  <span className="text-xs font-semibold text-white">
                    {ord.store_code} — {ord.store_name}
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-slate-400">
                  Ordered: <strong>{fmtVND(ord.total_cost_vnd)}</strong>
                  {ord.status === "DELIVERED" && (
                    <>
                      , received: <strong>{fmtVND(receivedVnd)}</strong>
                    </>
                  )}{" "}
                  • Requested by {ord.created_by}
                  {ord.received_by && ` • Received by ${ord.received_by}`}
                  {ord.checked_by && ` • Checked by ${ord.checked_by}`}
                  {ord.cancelled_by && ` • Cancelled by ${ord.cancelled_by}`}
                </p>
                {[ord.delivery_note, ord.check_note, ord.cancel_reason].filter(Boolean).map((note, i) => (
                  <p key={i} className="mt-1 text-[11px] text-amber-200">
                    “{note}”
                  </p>
                ))}
                {unchecked && (
                  <p data-testid={`supply-unchecked-${ord.order_code}`} className="mt-1 text-[11px] font-semibold text-amber-300">
                    HQ has to check what is missing before {ord.period_ym} can be settled.
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {isHq && ord.status === "PENDING" && button("dispatch", "Dispatch", () => run(ord, () => dispatchSupplyOrder(ord.id)))}
                {ord.status === "DISPATCHED" && button("deliver", "Confirm delivery", () => open(ord, "deliver"))}
                {isHq && ord.status === "DELIVERED" &&
                  button("check", unchecked ? "Check shortage" : "Correct delivery", () => open(ord, "check"))}
                {(ord.status === "PENDING" || (isHq && ord.status === "DISPATCHED")) &&
                  button("cancel", "Cancel order", () => open(ord, "cancel"))}
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-800 pt-2.5 text-[11px]">
              {ord.items.map((it) => {
                const arrived = counted(it);
                const missing = arrived !== null && arrived < it.qty_ordered;
                const corrected = it.qty_checked !== null && it.qty_checked !== it.qty_received;
                return (
                  <span
                    key={it.id}
                    data-testid={`supply-item-${ord.order_code}-${it.ingredient_code}`}
                    className={`rounded-lg border bg-slate-950 px-2.5 py-1 text-slate-300 ${missing || corrected ? "border-amber-500/40" : "border-slate-800"}`}
                  >
                    <strong className="font-mono text-fuchsia-300">{it.ingredient_code}</strong> × {it.qty_ordered.toLocaleString("en-US")}{" "}
                    {it.unit} ({fmtVND(it.subtotal_vnd)})
                    {arrived !== null && (missing || corrected) && (
                      <strong className="text-amber-300">
                        {" "}
                        · received {arrived.toLocaleString("en-US")} {it.unit}
                        {corrected && ` (the store said ${it.qty_received?.toLocaleString("en-US")})`}
                      </strong>
                    )}
                  </span>
                );
              })}
            </div>

            {current && (
              <form
                data-testid="form-supply"
                onSubmit={(e) => {
                  e.preventDefault();
                  void submit(current);
                }}
                className="mt-3 grid grid-cols-1 gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 sm:grid-cols-4"
              >
                {current.step !== "cancel" &&
                  ord.items.map((i) => (
                    <label key={i.id} className="text-[11px] text-slate-400">
                      {i.ingredient_code} received ({i.unit})
                      <input
                        type="number"
                        required
                        min={0}
                        max={i.qty_ordered}
                        step="any"
                        data-testid={`field-received-${i.ingredient_code}`}
                        value={current.received[i.ingredient_id]}
                        onChange={(e) =>
                          setForm({ ...current, received: { ...current.received, [i.ingredient_id]: e.target.value } })
                        }
                        className={INPUT}
                      />
                    </label>
                  ))}
                <label className="text-[11px] text-slate-400 sm:col-span-2">
                  {noteNeeded ? LABELS[current.step].why : "Note (optional)"}
                  <input
                    required={noteNeeded}
                    minLength={noteNeeded ? 3 : undefined}
                    maxLength={500}
                    data-testid="field-supply-note"
                    value={current.note}
                    onChange={(e) => setForm({ ...current, note: e.target.value })}
                    className={INPUT}
                  />
                </label>
                <div className="flex items-end gap-2 sm:col-span-2">
                  <button type="submit" disabled={busy} data-testid="btn-save-supply" className={PRIMARY}>
                    {LABELS[current.step].save}
                  </button>
                  <button type="button" disabled={busy} className={BUTTON} onClick={() => setForm(null)}>
                    Close
                  </button>
                </div>
              </form>
            )}
            {error?.orderId === ord.id && (
              <p role="alert" data-testid="supply-error" className="mt-3 text-xs text-rose-300">
                {error.text}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
