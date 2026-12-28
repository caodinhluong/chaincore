"use client";

import React, { useCallback, useEffect, useState } from "react";
import { fetchAdmin, fmtVND, resetPassword, saveAdmin, type AdminData, type AdminKind } from "@/lib/api";
import EntitySection, { BUTTON, type EntityRow, type Field } from "@/components/EntitySection";

interface AdminPanelProps {
  ownId: number;
  /** The rest of the console shows partners and stores too. */
  onChanged: () => void;
}

const percent = (share: number) => String(Number((share * 100).toFixed(4)));
const share = (value: string) => Number((Number(value) / 100).toFixed(6));

const PARTNER_FIELDS: Field[] = [
  { name: "code", label: "Code, for example PTN-DAD", onlyNew: true },
  { name: "name", label: "Name" },
  { name: "region", label: "Region" },
  { name: "royaltyRate", label: "Royalty (%)", type: "number", max: 50, step: "any", send: share },
  { name: "marketingRate", label: "Marketing fund (%)", type: "number", max: 50, step: "any", send: share },
  { name: "minRoyaltyFloorVnd", label: "Minimum royalty per month (VND)", type: "number", send: Number },
  { name: "paymentTermDays", label: "Days to pay an invoice", type: "number", max: 365, send: Number },
];

export default function AdminPanel({ ownId, onChanged }: AdminPanelProps) {
  const [data, setData] = useState<AdminData | null>(null);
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

  const run = async (work: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await load();
      onChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Nothing was changed");
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <p className="text-xs text-slate-400">{error ?? "Loading…"}</p>;

  const save = (kind: AdminKind) => (id: number | null, body: Record<string, unknown>, values: Record<string, string>) =>
    run(async () => {
      const { temporaryPassword } = await saveAdmin(kind, id, body);
      if (temporaryPassword) setHandover({ email: values.email, password: temporaryPassword });
    });

  const partners = data.partners.map((p) => ({ value: String(p.id), label: `${p.code} · ${p.name}` }));
  const stores = data.stores.map((s) => ({ value: String(s.id), label: `${s.code} · ${s.name}` }));

  const scopeOf = (u: AdminData["users"][number]) =>
    data.stores.find((s) => s.id === u.store_id)?.code ?? data.partners.find((p) => p.id === u.partner_id)?.code ?? "All";

  const partnerRows: EntityRow[] = data.partners.map((p) => ({
    id: p.id,
    testId: p.code,
    cells: [
      p.code,
      p.name,
      p.region,
      `${percent(p.royalty_rate)}% + ${percent(p.marketing_rate)}%`,
      fmtVND(p.min_royalty_floor_vnd),
      `${p.payment_term_days} days`,
    ],
    values: {
      code: p.code,
      name: p.name,
      region: p.region,
      royaltyRate: percent(p.royalty_rate),
      marketingRate: percent(p.marketing_rate),
      minRoyaltyFloorVnd: String(p.min_royalty_floor_vnd),
      paymentTermDays: String(p.payment_term_days),
    },
  }));
  const storeRows: EntityRow[] = data.stores.map((s) => ({
    id: s.id,
    testId: s.code,
    cells: [s.code, s.name, s.city, s.manager_name, data.partners.find((p) => p.id === s.partner_id)?.code],
    values: { partnerId: String(s.partner_id), code: s.code, name: s.name, city: s.city, managerName: s.manager_name },
  }));
  const userRows: EntityRow[] = data.users.map((u) => ({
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
  }));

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

      <EntitySection
        kind="partners"
        title="Partners"
        one="partner"
        columns={["Code", "Name", "Region", "Royalty + marketing", "Monthly minimum", "To pay in"]}
        rows={partnerRows}
        fields={() => PARTNER_FIELDS}
        busy={busy}
        editNote="New terms apply to every month that is not settled yet. Existing invoices keep theirs."
        initial={{ paymentTermDays: "15" }}
        onSave={save("partners")}
      />
      <EntitySection
        kind="stores"
        title="Stores"
        one="store"
        columns={["Code", "Name", "City", "Manager", "Partner"]}
        rows={storeRows}
        fields={() => [
          { name: "partnerId", label: "Partner", options: partners, onlyNew: true, send: Number },
          { name: "code", label: "Code, for example STR-DAD-01", onlyNew: true },
          { name: "name", label: "Name" },
          { name: "city", label: "City" },
          { name: "managerName", label: "Manager" },
        ]}
        canAdd={partners.length > 0}
        busy={busy}
        onSave={save("stores")}
      />
      <EntitySection
        kind="users"
        title="Accounts"
        one="account"
        columns={["Email", "Name", "Role", "Sees", "State"]}
        rows={userRows}
        initial={{ role: stores.length > 0 ? "STORE" : "HQ" }}
        // Role and scope belong together, and naming them again ends the sessions of the account.
        fields={(values, id) => {
          const scope = { group: "scope", onlyNew: id === ownId };
          return [
            { name: "email", label: "Email", type: "email", onlyNew: true },
            { name: "displayName", label: "Name" },
            { ...scope, name: "role", label: "Role", options: ["STORE", "PARTNER", "HQ"].map((r) => ({ value: r, label: r })) },
            ...(values.role === "PARTNER"
              ? [{ ...scope, name: "partnerId", label: "Partner", options: partners, send: Number }]
              : []),
            ...(values.role === "STORE" ? [{ ...scope, name: "storeId", label: "Store", options: stores, send: Number }] : []),
          ];
        }}
        busy={busy}
        onSave={save("users")}
      />
    </div>
  );
}
