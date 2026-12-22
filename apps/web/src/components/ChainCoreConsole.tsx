"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Coins,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Store,
} from "lucide-react";
import {
  TENANT_PRESETS,
  fetchBomVariance,
  fetchEvents,
  fetchRoyalties,
  fetchStores,
  fmtVND,
  recordPosSale,
  settleStoreRoyalty,
  type BomVarianceResponse,
  type RoyaltyInvoiceRow,
  type StoreRow,
  type StreamEventRow,
  type TenantPreset,
} from "@/lib/api";

export default function ChainCoreConsole() {
  const [tenant, setTenant] = useState<TenantPreset>(TENANT_PRESETS[0]);
  const [rlsProof, setRlsProof] = useState<{ db_user: string; rls_role: string } | null>(null);
  const [stores, setStores] = useState<StoreRow[]>([]);
  const [selectedStoreId, setSelectedStoreId] = useState<number | null>(null);
  const [bom, setBom] = useState<BomVarianceResponse | null>(null);
  const [invoices, setInvoices] = useState<RoyaltyInvoiceRow[]>([]);
  const [events, setEvents] = useState<StreamEventRow[]>([]);
  const [redpandaUp, setRedpandaUp] = useState(false);

  const [tab, setTab] = useState<"bom" | "royalties" | "events">("bom");
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const loadTenantScope = useCallback(async (t: TenantPreset) => {
    const [stRes, royRes, evRes] = await Promise.all([
      fetchStores(t),
      fetchRoyalties(t),
      fetchEvents(t),
    ]);
    setRlsProof(stRes.rlsProof);
    setStores(stRes.stores);
    setInvoices(royRes.invoices);
    setEvents(evRes.events);
    setRedpandaUp(evRes.redpandaConnected);

    if (stRes.stores.length > 0) {
      setSelectedStoreId((prev) =>
        prev && stRes.stores.some((s) => s.id === prev) ? prev : stRes.stores[0].id
      );
    } else {
      setSelectedStoreId(null);
      setBom(null);
    }
  }, []);

  useEffect(() => {
    setBanner(null);
    loadTenantScope(tenant).catch((e) =>
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "API unreachable" })
    );
  }, [tenant, loadTenantScope]);

  useEffect(() => {
    if (!selectedStoreId) return;
    fetchBomVariance(selectedStoreId, tenant)
      .then(setBom)
      .catch((e) => setBanner({ kind: "err", text: e instanceof Error ? e.message : "BOM failed" }));
  }, [selectedStoreId, tenant]);

  const handleSettle = async () => {
    if (!selectedStoreId) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await settleStoreRoyalty(selectedStoreId, tenant);
      setBanner({
        kind: "ok",
        text: `Settled ${res.invoice.invoice_code} (${fmtVND(res.invoice.total_due_vnd)}) and published to Redpanda/Kafka (${res.eventTransport})!`,
      });
      await loadTenantScope(tenant);
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Settlement failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleCrossTenantProbe = async () => {
    setBusy(true);
    setBanner(null);
    // Deliberately try writing into rival Store #3 (Partner 2) when scoped to Partner 1 / Store 1 (or Store #1 when scoped to Partner 2 / Store 3)
    const rivalStore = tenant.partnerId === 2 ? { partnerId: 1, storeId: 1 } : { partnerId: 2, storeId: 3 };
    try {
      await recordPosSale(tenant, { ...rivalStore, menuItemId: 1, qtySold: 10 });
      setBanner({
        kind: "ok",
        text: `Write succeeded because active role is HQ (unrestricted top-level franchisor). Switch to Partner or Store role to verify PostgreSQL RLS kernel block!`,
      });
      await loadTenantScope(tenant);
    } catch (e) {
      setBanner({
        kind: "err",
        text: `RLS SECURITY VERIFIED: ${e instanceof Error ? e.message : "Blocked by PostgreSQL"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-600 to-indigo-600 shadow-lg shadow-fuchsia-500/20">
              <Building2 className="h-5 w-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-bold text-white">ChainCore</h1>
                <span className="rounded-full border border-fuchsia-500/40 bg-fuchsia-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-fuchsia-300">
                  PostgreSQL RLS + Redpanda Kafka
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Hierarchical Multi-Tenant Franchise BOM Explosion &amp; Royalty Settlement
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={tenant.id}
              onChange={(e) => {
                const next = TENANT_PRESETS.find((p) => p.id === e.target.value);
                if (next) setTenant(next);
              }}
              className="rounded-lg border border-fuchsia-500/50 bg-slate-900 px-3 py-2 text-xs font-semibold text-fuchsia-200 focus:outline-none"
            >
              {TENANT_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.badge} — {p.label}
                </option>
              ))}
            </select>

            <button
              onClick={handleCrossTenantProbe}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-2 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              Test Cross-Tenant RLS Block
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-5 px-5 py-6">
        {/* PostgreSQL Kernel RLS Live Proof Banner */}
        {rlsProof && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-4 py-3 text-xs">
            <div className="flex items-center gap-2 text-indigo-200">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              <span>
                PostgreSQL Kernel RLS Active — DB Role:{" "}
                <code className="rounded bg-slate-950 px-1.5 py-0.5 text-emerald-300">
                  {rlsProof.db_user}
                </code>{" "}
                (<code>NOSUPERUSER</code>) • Session <code>app.tenant_role</code>:{" "}
                <code className="rounded bg-slate-950 px-1.5 py-0.5 text-fuchsia-300">
                  {rlsProof.rls_role}
                </code>{" "}
                • Visible Stores: <strong>{stores.length}</strong>
              </span>
            </div>
            <span className="inline-flex items-center gap-1.5 text-[11px] text-slate-300">
              <Radio className={`h-3.5 w-3.5 ${redpandaUp ? "text-emerald-400" : "text-amber-400"}`} />
              Redpanda Broker: {redpandaUp ? "Connected" : "Fallback Log"}
            </span>
          </div>
        )}

        {banner && (
          <div
            className={`rounded-xl border px-4 py-3 text-xs font-medium ${
              banner.kind === "ok"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                : "border-rose-500/40 bg-rose-500/10 text-rose-200"
            }`}
          >
            {banner.text}
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-3 text-xs">
          {(
            [
              ["bom", `BOM Shrinkage & Royalty Preview (${stores.length} Visible Stores)`],
              ["royalties", `RLS-Scoped Royalty Invoices (${invoices.length})`],
              ["events", `Redpanda / Kafka Event Stream (${events.length})`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`rounded-lg px-4 py-2 font-semibold transition ${
                tab === id
                  ? "bg-fuchsia-600 text-white"
                  : "bg-slate-900 text-slate-300 hover:bg-slate-800"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "bom" && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Visible Stores (Filtered Strictly by PostgreSQL RLS) */}
            <aside className="space-y-2.5 lg:col-span-4">
              {stores.map((st) => (
                <button
                  key={st.id}
                  onClick={() => setSelectedStoreId(st.id)}
                  className={`w-full rounded-xl border p-4 text-left transition ${
                    selectedStoreId === st.id
                      ? "border-fuchsia-500 bg-slate-900 shadow-lg shadow-fuchsia-500/10"
                      : "border-slate-800 bg-slate-900/50 hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-xs font-bold text-fuchsia-300">{st.code}</span>
                    <span className="text-[10px] text-slate-400">{st.city}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 text-sm font-bold text-white">
                    <Store className="h-3.5 w-3.5 text-slate-400" />
                    {st.name}
                  </div>
                  <div className="mt-1 text-[11px] text-slate-400">
                    Partner: {st.partner_name} • Mgr: {st.manager_name}
                  </div>
                </button>
              ))}
            </aside>

            {/* BOM Recipe Explosion & Royalty Settlement Panel */}
            <section className="lg:col-span-8">
              {bom && (
                <div className="space-y-5 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-fuchsia-300">
                          {bom.store.code}
                        </span>
                        {bom.explosion.brandCompliant ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" />
                            BRAND COMPLIANT (Earns 1.5% Rebate)
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2.5 py-0.5 text-[10px] font-bold text-rose-300">
                            <AlertTriangle className="h-3 w-3" />
                            SHRINKAGE BREACH (Rebate Forfeited)
                          </span>
                        )}
                      </div>
                      <h2 className="mt-1 text-lg font-bold text-white">{bom.store.name}</h2>
                      <p className="text-xs text-slate-400">
                        Period {bom.period} • BOM Explosion Variance Cost:{" "}
                        <strong className="text-amber-300">
                          {fmtVND(bom.explosion.totalVarianceCostVnd)}
                        </strong>{" "}
                        • Peak Shrinkage: <strong>{bom.explosion.maxShrinkagePct}%</strong>
                      </p>
                    </div>

                    <button
                      onClick={handleSettle}
                      disabled={busy}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      <Coins className="h-4 w-4" />
                      Settle Royalty &amp; Emit Kafka Event
                    </button>
                  </div>

                  {/* BOM Variance Table */}
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                        <tr>
                          <th className="py-2 pr-3">Ingredient</th>
                          <th className="py-2 pr-3">Theoretical (BOM)</th>
                          <th className="py-2 pr-3">Actual Audit</th>
                          <th className="py-2 pr-3">Variance %</th>
                          <th className="py-2 pr-3">Cost Impact</th>
                          <th className="py-2">Status</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {bom.explosion.rows.map((r) => (
                          <tr key={r.ingredientCode}>
                            <td className="py-2.5 pr-3">
                              <div className="font-semibold text-white">{r.ingredientName}</div>
                              <div className="font-mono text-[10px] text-slate-500">
                                {r.ingredientCode}
                              </div>
                            </td>
                            <td className="py-2.5 pr-3 font-mono text-slate-300">
                              {r.theoreticalConsumed.toLocaleString()} {r.unit}
                            </td>
                            <td className="py-2.5 pr-3 font-mono text-slate-200">
                              {r.actualConsumed.toLocaleString()} {r.unit}
                            </td>
                            <td
                              className={`py-2.5 pr-3 font-mono font-bold ${
                                r.status === "SHRINKAGE_ALERT"
                                  ? "text-rose-400"
                                  : r.status === "UNDER_PORTION_ALERT"
                                  ? "text-amber-300"
                                  : "text-emerald-400"
                              }`}
                            >
                              {r.variancePct > 0 ? `+${r.variancePct}%` : `${r.variancePct}%`}
                            </td>
                            <td className="py-2.5 pr-3 font-mono text-slate-300">
                              {fmtVND(r.varianceCostVnd)}
                            </td>
                            <td className="py-2.5">
                              <span
                                className={`rounded border px-2 py-0.5 text-[10px] font-bold ${
                                  r.status === "SHRINKAGE_ALERT"
                                    ? "border-rose-500/40 bg-rose-500/15 text-rose-300"
                                    : r.status === "UNDER_PORTION_ALERT"
                                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                                    : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                                }`}
                              >
                                {r.status}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Royalty Settlement Breakdown */}
                  <div className="grid grid-cols-2 gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4 sm:grid-cols-5">
                    <div>
                      <div className="text-[10px] text-slate-400">Net POS Sales</div>
                      <div className="mt-1 font-mono text-xs font-bold text-white">
                        {fmtVND(bom.royaltyPreview.netSalesVnd)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Royalty (6%)</div>
                      <div className="mt-1 font-mono text-xs font-bold text-slate-200">
                        {fmtVND(bom.royaltyPreview.royaltyFeeVnd)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Marketing (2%)</div>
                      <div className="mt-1 font-mono text-xs font-bold text-slate-200">
                        {fmtVND(bom.royaltyPreview.marketingFundVnd)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Compliance Rebate</div>
                      <div className="mt-1 font-mono text-xs font-bold text-emerald-400">
                        -{fmtVND(bom.royaltyPreview.complianceRebateVnd)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-fuchsia-300">Total Settlement Due</div>
                      <div className="mt-1 font-mono text-sm font-extrabold text-fuchsia-300">
                        {fmtVND(bom.royaltyPreview.totalDueVnd)}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </section>
          </div>
        )}

        {tab === "royalties" && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <h2 className="text-sm font-bold text-white">
              Settled Franchise Royalty Invoices (Filtered by PostgreSQL RLS)
            </h2>
            {invoices.length === 0 ? (
              <p className="mt-4 text-xs text-slate-400">
                No invoices settled for visible stores yet. Click &ldquo;Settle Royalty &amp; Emit Kafka Event&rdquo; in the BOM tab.
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2 pr-3">Invoice</th>
                      <th className="py-2 pr-3">Store</th>
                      <th className="py-2 pr-3">Net Sales</th>
                      <th className="py-2 pr-3">Rebate</th>
                      <th className="py-2 pr-3">Total Due</th>
                      <th className="py-2">Compliance</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {invoices.map((inv) => (
                      <tr key={inv.id}>
                        <td className="py-2.5 pr-3 font-mono font-bold text-fuchsia-300">
                          {inv.invoice_code}
                        </td>
                        <td className="py-2.5 pr-3">
                          {inv.store_code} — {inv.store_name}
                        </td>
                        <td className="py-2.5 pr-3 font-mono">{fmtVND(inv.net_sales_vnd)}</td>
                        <td className="py-2.5 pr-3 font-mono text-emerald-400">
                          -{fmtVND(inv.compliance_rebate_vnd)}
                        </td>
                        <td className="py-2.5 pr-3 font-mono font-bold text-white">
                          {fmtVND(inv.total_due_vnd)}
                        </td>
                        <td className="py-2.5">
                          {inv.brand_compliant ? (
                            <span className="text-emerald-400">Compliant ({inv.max_shrinkage_pct}%)</span>
                          ) : (
                            <span className="text-rose-400">Breach ({inv.max_shrinkage_pct}%)</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === "events" && (
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <h2 className="text-sm font-bold text-white">
              Live Redpanda (Kafka) Consumed Domain Events
            </h2>
            {events.map((ev) => (
              <div
                key={ev.id}
                className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-fuchsia-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-fuchsia-300">
                      {ev.topic}
                    </span>
                    <span className="font-mono text-[11px] text-slate-300">key: {ev.event_key}</span>
                  </div>
                  <span className="font-mono text-[10px] text-emerald-400">
                    via {ev.transport} • {new Date(ev.consumed_at).toLocaleTimeString()}
                  </span>
                </div>
                <pre className="mt-2 overflow-x-auto font-mono text-[11px] text-slate-400">
                  {JSON.stringify(ev.payload_json)}
                </pre>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
