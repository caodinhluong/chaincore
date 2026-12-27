"use client";

import React, { useCallback, useEffect, useState } from "react";
import { fetchAdmin, fmtVND, resetPassword, saveAdmin, type AdminData, type AdminKind } from "@/lib/api";

interface AdminPanelProps {
  ownId: number;
  /** The rest of the console shows partners and stores too. */
  onChanged: () => void;
}

type Values = Record<string, string>;

interface Field {
  name: string;
  label: string;
  type?: "text" | "email" | "number";
  options?: Array<{ value: string; label: string }>;
  /** Cannot be changed later. */
  onlyNew?: boolean;
}

const TITLES: Record<AdminKind, { list: string; one: string; columns: string[] }> = {
  partners: { list: "Partners", one: "partner", columns: ["Code", "Name", "Region", "Royalty + marketing", "Monthly minimum"] },
  stores: { list: "Stores", one: "store", columns: ["Code", "Name", "City", "Manager", "Partner"] },
  users: { list: "Accounts", one: "account", columns: ["Email", "Name", "Role", "Sees", "State"] },
};
const BUTTON = "rounded-lg border border-slate-700 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 disabled:opacity-40";
const INPUT =
  "mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-fuchsia-500 focus:outline-none";

const percent = (share: number) => String(Number((share * 100).toFixed(4)));
const share = (value: string) => Number((Number(value) / 100).toFixed(6));

function fieldsOf(kind: AdminKind, data: AdminData, values: Values): Field[] {
  const partners = data.partners.map((p) => ({ value: String(p.id), label: `${p.code} · ${p.name}` }));
  if (kind === "partners") {
    return [
      { name: "code", label: "Code, for example PTN-DAD", onlyNew: true },
      { name: "name", label: "Name" },
      { name: "region", label: "Region" },
      { name: "royaltyRate", label: "Royalty (%)", type: "number" },
      { name: "marketingRate", label: "Marketing fund (%)", type: "number" },
      { name: "minRoyaltyFloorVnd", label: "Minimum royalty per month (VND)", type: "number" },
    ];
  }
  if (kind === "stores") {
    return [
      { name: "partnerId", label: "Partner", options: partners, onlyNew: true },
      { name: "code", label: "Code, for example STR-DAD-01", onlyNew: true },
      { name: "name", label: "Name" },
      { name: "city", label: "City" },
      { name: "managerName", label: "Manager" },
    ];
  }
  const stores = data.stores.map((s) => ({ value: String(s.id), label: `${s.code} · ${s.name}` }));
  return [
    { name: "email", label: "Email", type: "email", onlyNew: true },
    { name: "displayName", label: "Name" },
    { name: "role", label: "Role", options: ["STORE", "PARTNER", "HQ"].map((r) => ({ value: r, label: r })) },
    ...(values.role === "PARTNER" ? [{ name: "partnerId", label: "Partner", options: partners }] : []),
    ...(values.role === "STORE" ? [{ name: "storeId", label: "Store", options: stores }] : []),
  ];
}

export default function AdminPanel({ ownId, onChanged }: AdminPanelProps) {
  const [data, setData] = useState<AdminData | null>(null);
  const [form, setForm] = useState<{ kind: AdminKind; id: number | null; values: Values; before: Values } | null>(null);
  const [handover, setHandover] = useState<{ email: string; password: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await fetchAdmin());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Administration is not available");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nothing was changed");
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <p className="text-xs text-slate-400">{error ?? "Loading…"}</p>;

  const open = (kind: AdminKind, id: number | null, values: Values) => {
    setError(null);
    setForm({ kind, id, values, before: values });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const { kind, id, values, before } = form;
    void run(async () => {
      const body: Record<string, unknown> = {};
      for (const f of fieldsOf(kind, data, values)) {
        // Only what was changed here: the rest may be out of date, and naming a role again ends the sessions.
        const isScope = kind === "users" && f.name !== "displayName";
        const changed = isScope
          ? ["role", "partnerId", "storeId"].some((name) => values[name] !== before[name])
          : values[f.name] !== before[f.name];
        if (id && (f.onlyNew || !changed)) continue;
        const value = values[f.name] ?? "";
        if (f.name.endsWith("Rate")) body[f.name] = share(value);
        else body[f.name] = f.type === "number" || f.name.endsWith("Id") ? Number(value) : value;
      }
      const { temporaryPassword } = await saveAdmin(kind, id, body);
      if (temporaryPassword) setHandover({ email: values.email, password: temporaryPassword });
      setForm(null);
    });
  };

  const scopeOf = (u: AdminData["users"][number]) =>
    data.stores.find((s) => s.id === u.store_id)?.code ?? data.partners.find((p) => p.id === u.partner_id)?.code ?? "All";

  const rows: Record<AdminKind, Array<{ id: number; cells: React.ReactNode[]; values: Values; testId: string; actions?: React.ReactNode }>> = {
    partners: data.partners.map((p) => ({
      id: p.id,
      testId: p.code,
      cells: [
        p.code,
        p.name,
        p.region,
        `${percent(p.royalty_rate)}% + ${percent(p.marketing_rate)}%`,
        fmtVND(p.min_royalty_floor_vnd),
      ],
      values: {
        code: p.code,
        name: p.name,
        region: p.region,
        royaltyRate: percent(p.royalty_rate),
        marketingRate: percent(p.marketing_rate),
        minRoyaltyFloorVnd: String(p.min_royalty_floor_vnd),
      },
    })),
    stores: data.stores.map((s) => ({
      id: s.id,
      testId: s.code,
      cells: [s.code, s.name, s.city, s.manager_name, data.partners.find((p) => p.id === s.partner_id)?.code],
      values: { partnerId: String(s.partner_id), code: s.code, name: s.name, city: s.city, managerName: s.manager_name },
    })),
    users: data.users.map((u) => ({
      id: u.id,
      testId: u.email,
      cells: [
        u.email,
        u.display_name,
        u.role,
        scopeOf(u),
        u.disabled_at ? "Disabled" : u.must_change_password ? "Temporary password" : "Active",
      ],
      values: {
        email: u.email,
        displayName: u.display_name,
        role: u.role,
        partnerId: String(u.partner_id ?? ""),
        storeId: String(u.store_id ?? ""),
      },
      actions: u.id !== ownId && (
        <>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            data-testid={`btn-reset-${u.email}`}
            onClick={() =>
              window.confirm(`Give ${u.email} a new temporary password and end all its sessions?`) &&
              run(async () => {
                const { temporaryPassword } = await resetPassword(u.id);
                setHandover({ email: u.email, password: temporaryPassword });
              })
            }
          >
            Reset password
          </button>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            data-testid={`btn-toggle-${u.email}`}
            onClick={() =>
              (u.disabled_at || window.confirm(`Disable ${u.email} and end all its sessions?`)) &&
              run(async () => {
                await saveAdmin("users", u.id, { disabled: !u.disabled_at });
              })
            }
          >
            {u.disabled_at ? "Enable" : "Disable"}
          </button>
        </>
      ),
    })),
  };

  return (
    <div className="space-y-5" data-testid="admin-panel">
      {error && (
        <div
          role="alert"
          data-testid="admin-error"
          className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200"
        >
          {error}
        </div>
      )}
      {handover && (
        <div
          data-testid="temporary-password"
          className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-100"
        >
          <span>
            Temporary password for {handover.email}:{" "}
            <code className="select-all rounded bg-slate-950 px-2 py-1 text-sm text-white">{handover.password}</code>
          </span>
          <span>It is shown only now and has to be replaced at the first sign-in.</span>
          <button type="button" className={BUTTON} onClick={() => setHandover(null)}>
            I have passed it on
          </button>
        </div>
      )}

      {(["partners", "stores", "users"] as const).map((kind) => (
        <section key={kind} className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-white">
              {TITLES[kind].list} ({rows[kind].length})
            </h2>
            <button
              type="button"
              className={BUTTON}
              disabled={busy || (kind === "stores" && data.partners.length === 0)}
              data-testid={`btn-new-${kind}`}
              onClick={() =>
                open(kind, null, kind === "users" ? { role: data.stores.length > 0 ? "STORE" : "HQ" } : {})
              }
            >
              Add {TITLES[kind].one}
            </button>
          </div>

          {form?.kind === kind && (
            <form
              onSubmit={submit}
              data-testid={`form-${kind}`}
              className="grid grid-cols-1 gap-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4 sm:grid-cols-3"
            >
              {fieldsOf(kind, data, form.values).map((f) => {
                const locked =
                  form.id !== null && (f.onlyNew || (kind === "users" && form.id === ownId && f.name !== "displayName"));
                const shared = {
                  required: true,
                  disabled: locked,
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
                        max={f.name.endsWith("Rate") ? 50 : undefined}
                        step={f.name.endsWith("Rate") ? "any" : undefined}
                      />
                    )}
                  </label>
                );
              })}
              <div className="flex items-end gap-2">
                <button
                  type="submit"
                  disabled={busy}
                  data-testid="btn-save-admin"
                  className="rounded-lg bg-fuchsia-600 px-4 py-2 text-xs font-bold text-white hover:bg-fuchsia-500 disabled:opacity-50"
                >
                  Save
                </button>
                <button type="button" className={BUTTON} onClick={() => setForm(null)}>
                  Cancel
                </button>
              </div>
              {kind === "partners" && form.id !== null && (
                <p className="text-[11px] text-amber-300 sm:col-span-3">
                  New rates apply to every month that is not settled yet. Existing invoices keep theirs.
                </p>
              )}
            </form>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                <tr>
                  {TITLES[kind].columns.map((c) => (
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
                {rows[kind].map((row) => (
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
                          onClick={() => open(kind, row.id, row.values)}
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
      ))}
    </div>
  );
}
