"use client";

import React, { useState } from "react";

export type Values = Record<string, string>;

export interface Field {
  name: string;
  label: string;
  type?: "text" | "email" | "number";
  max?: number;
  step?: "any" | number;
  options?: Array<{ value: string; label: string }>;
  /** Cannot be changed later. */
  onlyNew?: boolean;
  /** Fields of one group are sent together as soon as one of them has changed. */
  group?: string;
  /** What the API expects instead of the text. */
  send?: (value: string) => unknown;
}

export interface EntityRow {
  id: number;
  testId: string;
  cells: React.ReactNode[];
  values: Values;
  actions?: React.ReactNode;
}

interface EntitySectionProps {
  kind: string;
  title: string;
  /** One of them, for the button that adds another. */
  one: string;
  columns: string[];
  rows: EntityRow[];
  fields: (values: Values, id: number | null) => Field[];
  initial?: Values;
  canAdd?: boolean;
  busy: boolean;
  /** Shown while an existing row is edited. */
  editNote?: string;
  /** Resolves to true when the change was made. */
  onSave: (id: number | null, body: Record<string, unknown>, values: Values) => Promise<boolean>;
}

export const BUTTON =
  "rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 disabled:opacity-40";
export const PRIMARY =
  "rounded-lg bg-fuchsia-600 px-4 py-2 text-xs font-bold text-white hover:bg-fuchsia-500 disabled:opacity-50";
export const INPUT =
  "mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-fuchsia-500 focus:outline-none";

/** A table with a form that adds a row or changes one. */
export default function EntitySection(props: EntitySectionProps) {
  const { kind, title, one, columns, rows, fields, initial = {}, canAdd = true, busy, editNote, onSave } = props;
  const [form, setForm] = useState<{ id: number | null; values: Values; before: Values } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const { id, values, before } = form;
    const shown = fields(values, id);
    const changed = (f: Field) => values[f.name] !== before[f.name];
    const body: Record<string, unknown> = {};
    for (const f of shown) {
      // Only what was changed here: the rest may be out of date.
      const send = f.group ? shown.some((other) => other.group === f.group && changed(other)) : changed(f);
      if (id && (f.onlyNew || !send)) continue;
      const value = values[f.name] ?? "";
      body[f.name] = f.send ? f.send(value) : value;
    }
    if (await onSave(id, body, values)) setForm(null);
  };

  return (
    <section className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-bold text-white">
          {title} ({rows.length})
        </h2>
        <button
          type="button"
          className={BUTTON}
          disabled={busy || !canAdd}
          data-testid={`btn-new-${kind}`}
          onClick={() => setForm({ id: null, values: initial, before: initial })}
        >
          Add {one}
        </button>
      </div>

      {form && (
        <form
          onSubmit={submit}
          data-testid={`form-${kind}`}
          className="grid grid-cols-1 gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 sm:grid-cols-3"
        >
          {fields(form.values, form.id).map((f) => {
            const shared = {
              required: true,
              disabled: form.id !== null && f.onlyNew,
              value: form.values[f.name] ?? "",
              "data-testid": `field-${f.name}`,
              className: INPUT,
              onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
                setForm({ ...form, values: { ...form.values, [f.name]: e.target.value } }),
            };
            return (
              <label key={f.name} className="block text-[11px] text-slate-400">
                {f.label}
                {f.options ? (
                  <select {...shared}>
                    <option value="">Choose…</option>
                    {f.options.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    {...shared}
                    type={f.type ?? "text"}
                    min={f.type === "number" ? 0 : undefined}
                    max={f.max}
                    step={f.step}
                  />
                )}
              </label>
            );
          })}
          <div className="flex items-end gap-2">
            <button type="submit" disabled={busy} data-testid="btn-save-admin" className={PRIMARY}>
              Save
            </button>
            <button type="button" className={BUTTON} onClick={() => setForm(null)}>
              Cancel
            </button>
          </div>
          {editNote && form.id !== null && <p className="text-[11px] text-amber-300 sm:col-span-3">{editNote}</p>}
        </form>
      )}

      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
            <tr>
              {columns.map((c) => (
                <th key={c} className="py-2 pr-3">
                  {c}
                </th>
              ))}
              <th>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} data-testid={`row-${row.testId}`} className="border-b border-slate-800/70">
                {row.cells.map((cell, i) => (
                  <td key={i} className={`py-2 pr-3 ${i === 0 ? "font-mono text-fuchsia-300" : "text-slate-300"}`}>
                    {cell}
                  </td>
                ))}
                <td className="py-2 text-right">
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={busy}
                      data-testid={`btn-edit-${row.testId}`}
                      onClick={() => setForm({ id: row.id, values: row.values, before: row.values })}
                    >
                      Edit
                    </button>
                    {row.actions}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
