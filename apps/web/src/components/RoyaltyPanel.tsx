"use client";

import React, { useEffect, useState } from "react";
import {
  addInvoiceMoney,
  answerInvoice,
  fetchInvoiceEntries,
  fmtVND,
  type InvoiceEntry,
  type RoyaltyInvoiceRow,
} from "@/lib/api";
import { invoiceStatusBadgeClass, today } from "@/lib/chaincore-helpers";
import { BUTTON, INPUT, PRIMARY } from "@/components/EntitySection";

interface RoyaltyPanelProps {
  invoices: RoyaltyInvoiceRow[];
  isHq: boolean;
  /** Loads the invoices again; the rest of the console depends on them too. */
  onChanged: () => Promise<void>;
}

type Step = "payments" | "refunds" | "dispute" | "reject-dispute" | "void";

interface StepForm {
  invoice: RoyaltyInvoiceRow;
  step: Step;
  amount: string;
  method: string;
  reference: string;
  paidOn: string;
  note: string;
}

const STEPS: Record<Step, { button: string; save: string; note: string; testId: string }> = {
  payments: { button: "Record payment", save: "Save payment", note: "Note (optional)", testId: "pay" },
  refunds: { button: "Record refund", save: "Save refund", note: "Why the money goes back", testId: "refund" },
  dispute: { button: "Dispute", save: "Dispute the invoice", note: "What is wrong with it", testId: "dispute" },
  "reject-dispute": { button: "Reject dispute", save: "Reject the dispute", note: "Why the invoice stands", testId: "reject" },
  void: { button: "Void", save: "Void and open the month again", note: "Why it is voided", testId: "void" },
};
const KINDS: Record<InvoiceEntry["kind"], string> = {
  ISSUED: "Issued",
  PAYMENT: "Payment",
  REFUND: "Refund",
  DISPUTED: "Disputed",
  DISPUTE_REJECTED: "Dispute rejected",
  VOIDED: "Voided",
};
const METHODS = { BANK: "Bank transfer", CASH: "Cash", OFFSET: "Offset with another invoice" };

const isMoney = (step: Step): step is "payments" | "refunds" => step === "payments" || step === "refunds";

function stepsOf(inv: RoyaltyInvoiceRow, isHq: boolean): Step[] {
  const open = inv.status === "ISSUED" || inv.status === "DISPUTED";
  const received = Number(inv.received_vnd) > 0;
  const steps: Step[] = [];
  if (isHq && open && Number(inv.outstanding_vnd) > 0) steps.push("payments");
  if (isHq && received) steps.push("refunds");
  if (inv.status === "ISSUED") steps.push("dispute");
  if (isHq && inv.status === "DISPUTED") steps.push("reject-dispute");
  if (isHq && inv.status !== "VOIDED" && !received) steps.push("void");
  return steps;
}

export default function RoyaltyPanel({ invoices, isHq, onChanged }: RoyaltyPanelProps) {
  const [form, setForm] = useState<StepForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [historyId, setHistoryId] = useState<number | null>(null);

  const open = (invoice: RoyaltyInvoiceRow, step: Step) => {
    setError(null);
    setForm({
      invoice,
      step,
      amount: step === "payments" ? invoice.outstanding_vnd : step === "refunds" ? invoice.received_vnd : "",
      method: "BANK",
      reference: "",
      paidOn: today(),
      note: "",
    });
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const { invoice, step } = form;
    setBusy(true);
    setError(null);
    try {
      if (isMoney(step)) {
        await addInvoiceMoney(invoice.id, step, {
          amountVnd: Number(form.amount),
          method: form.method,
          reference: form.reference,
          paidOn: form.paidOn,
          note: form.note,
          lastEntryId: invoice.last_entry_id,
        });
      } else {
        await answerInvoice(invoice.id, step, form.note, invoice.last_entry_id);
      }
      setForm(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Nothing was changed");
    } finally {
      // Also after a refusal: the reason is often that the invoice has changed.
      await onChanged();
      setBusy(false);
    }
  };

  // Never brought up to date silently: the change may be the payment in this form, whose answer got lost.
  const now = form && invoices.find((i) => i.id === form.invoice.id);
  const stale = !!form && !busy && now?.last_entry_id !== form.invoice.last_entry_id;

  if (invoices.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
        <h2 className="text-sm font-bold text-white">Royalty Invoices</h2>
        <p className="mt-4 text-xs text-slate-400">
          No invoices settled for visible stores yet. Settle a month that has ended in the BOM tab.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
      <h2 className="text-sm font-bold text-white">Royalty Invoices</h2>

      {form && (
        <form
          onSubmit={submit}
          data-testid="form-invoice"
          className="grid grid-cols-1 gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 sm:grid-cols-4"
        >
          <p className="text-xs text-slate-300 sm:col-span-4">
            <strong className="text-white">{STEPS[form.step].button}</strong> ·{" "}
            <span className="font-mono text-fuchsia-300">{form.invoice.invoice_code}</span> · due{" "}
            {fmtVND(form.invoice.total_due_vnd)}, received {fmtVND(form.invoice.received_vnd)}
          </p>
          {isMoney(form.step) && (
            <>
              <label className="text-[11px] text-slate-400">
                Amount (VND)
                <input
                  type="number"
                  required
                  min={1}
                  max={form.step === "payments" ? form.invoice.outstanding_vnd : form.invoice.received_vnd}
                  data-testid="field-amount"
                  value={form.amount}
                  onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  className={INPUT}
                />
              </label>
              <label className="text-[11px] text-slate-400">
                Method
                <select
                  data-testid="field-method"
                  value={form.method}
                  onChange={(e) => setForm({ ...form, method: e.target.value })}
                  className={INPUT}
                >
                  {Object.entries(METHODS).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-[11px] text-slate-400">
                {form.method === "OFFSET" ? "The other invoice" : form.method === "CASH" ? "Receipt (optional)" : "Bank reference"}
                <input
                  required={form.method !== "CASH"}
                  maxLength={100}
                  data-testid="field-reference"
                  value={form.reference}
                  onChange={(e) => setForm({ ...form, reference: e.target.value })}
                  className={INPUT}
                />
              </label>
              <label className="text-[11px] text-slate-400">
                Date
                <input
                  type="date"
                  required
                  max={today()}
                  data-testid="field-paid-on"
                  value={form.paidOn}
                  onChange={(e) => setForm({ ...form, paidOn: e.target.value })}
                  className={INPUT}
                />
              </label>
            </>
          )}
          <label className="text-[11px] text-slate-400 sm:col-span-2">
            {STEPS[form.step].note}
            <input
              required={form.step !== "payments"}
              minLength={form.step !== "payments" ? 3 : undefined}
              maxLength={500}
              data-testid="field-note"
              value={form.note}
              onChange={(e) => setForm({ ...form, note: e.target.value })}
              className={INPUT}
            />
          </label>
          <div className="flex items-end gap-2 sm:col-span-2">
            <button type="submit" disabled={busy || stale} data-testid="btn-save-invoice" className={PRIMARY}>
              {STEPS[form.step].save}
            </button>
            <button type="button" disabled={busy} className={BUTTON} onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
          {stale && (
            <p data-testid="invoice-stale" className="text-xs text-amber-300 sm:col-span-4">
              This invoice has changed since you opened the form. Close it and look at the history first.
            </p>
          )}
          {error && (
            <p role="alert" data-testid="invoice-error" className="text-xs text-rose-300 sm:col-span-4">
              {error}
            </p>
          )}
        </form>
      )}

      <div className="overflow-x-auto">
        <table data-testid="royalty-table" className="w-full text-left text-xs">
          <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
            <tr>
              {["Invoice", "Store", "Status", "Due on", "Rebate", "Total due", "Received", "Steps"].map((c) => (
                <th key={c} className="py-2 pr-3">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/70">
            {invoices.map((inv) => (
              <React.Fragment key={inv.id}>
                <tr data-testid={`invoice-row-${inv.store_code}`}>
                  <td className="py-2.5 pr-3 font-mono font-bold text-fuchsia-300">{inv.invoice_code}</td>
                  <td className="py-2.5 pr-3">
                    {inv.store_code} — {inv.store_name}
                  </td>
                  <td className="py-2.5 pr-3">
                    <span
                      data-testid={`invoice-status-${inv.store_code}`}
                      className={`rounded border px-2 py-0.5 text-[10px] font-bold ${invoiceStatusBadgeClass(inv.status)}`}
                    >
                      {inv.status}
                    </span>
                    {inv.status === "DISPUTED" && inv.dispute_reason && (
                      <p className="mt-1 max-w-48 text-[10px] text-amber-200">{inv.dispute_reason}</p>
                    )}
                  </td>
                  <td className={`whitespace-nowrap py-2.5 pr-3 ${inv.overdue ? "font-bold text-rose-300" : ""}`}>
                    {inv.due_on ?? "Not set"}
                    {inv.overdue && " (overdue)"}
                  </td>
                  <td className="whitespace-nowrap py-2.5 pr-3 font-mono text-emerald-400">-{fmtVND(inv.compliance_rebate_vnd)}</td>
                  <td className="whitespace-nowrap py-2.5 pr-3 font-mono font-bold text-white">{fmtVND(inv.total_due_vnd)}</td>
                  <td data-testid={`invoice-received-${inv.store_code}`} className="whitespace-nowrap py-2.5 pr-3 font-mono">
                    {fmtVND(inv.received_vnd)}
                    {inv.status === "VOIDED" && Number(inv.received_vnd) > 0 && (
                      <p className="mt-1 max-w-48 whitespace-normal font-sans text-[10px] text-rose-300">
                        Voided, but the money is not accounted for. {isHq && "Record the refund."}
                      </p>
                    )}
                  </td>
                  <td className="py-2.5">
                    <div className="flex flex-wrap gap-1.5">
                      {stepsOf(inv, isHq).map((step) => (
                        <button
                          key={step}
                          type="button"
                          data-testid={`btn-${STEPS[step].testId}-invoice-${inv.store_code}`}
                          disabled={busy}
                          onClick={() => open(inv, step)}
                          className={BUTTON}
                        >
                          {STEPS[step].button}
                        </button>
                      ))}
                      <button
                        type="button"
                        data-testid={`btn-history-${inv.store_code}`}
                        aria-expanded={historyId === inv.id}
                        onClick={() => setHistoryId(historyId === inv.id ? null : inv.id)}
                        className={BUTTON}
                      >
                        History
                      </button>
                    </div>
                  </td>
                </tr>
                {historyId === inv.id && (
                  <tr>
                    <td colSpan={8} className="pb-3">
                      <History id={inv.id} lastEntryId={inv.last_entry_id} />
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** `lastEntryId` is not used itself: a new one loads the history again. */
function History({ id, lastEntryId }: { id: number; lastEntryId: number }) {
  const [entries, setEntries] = useState<InvoiceEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    fetchInvoiceEntries(id)
      .then((res) => current && (setEntries(res.entries), setError(null)))
      .catch((e) => current && setError(e instanceof Error ? e.message : "The history is not available"));
    return () => {
      current = false;
    };
  }, [id, lastEntryId]);

  if (error) return <p className="text-rose-300">{error}</p>;
  if (!entries) return <p className="text-slate-400">Loading…</p>;
  return (
    <ol data-testid="invoice-history" className="space-y-1.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-[11px]">
      {entries.map((e) => (
        <li key={e.id} className="flex flex-wrap gap-x-3 text-slate-300">
          <span className="text-slate-500">
            {e.recorded_at
              ? new Date(e.recorded_at).toLocaleString("en-GB", { timeZone: "Asia/Ho_Chi_Minh" })
              : "Time not recorded"}
          </span>
          <strong className="text-white">{KINDS[e.kind]}</strong>
          {e.amount_vnd !== null && (
            <span className={`font-mono ${Number(e.amount_vnd) < 0 ? "text-rose-300" : "text-emerald-300"}`}>
              {fmtVND(e.amount_vnd)}
            </span>
          )}
          {e.paid_on && (
            <span>
              on {e.paid_on}
              {e.method && `, ${METHODS[e.method]}`}
              {e.reference && `, ${e.reference}`}
            </span>
          )}
          {e.note && <span className="text-slate-400">“{e.note}”</span>}
          <span className="text-slate-500">{e.actor ?? "Name not recorded"}</span>
        </li>
      ))}
    </ol>
  );
}
