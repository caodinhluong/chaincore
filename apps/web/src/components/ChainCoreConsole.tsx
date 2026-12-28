"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  Coins,
  Download,
  KeyRound,
  PackageCheck,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Store,
  Truck,
  Wrench,
} from "lucide-react";
import AdminPanel from "@/components/AdminPanel";
import AuthGate from "@/components/AuthGate";
import CatalogPanel from "@/components/CatalogPanel";
import PasswordForm from "@/components/PasswordForm";
import {
  createSupplyOrder,
  deliverSupplyOrder,
  dispatchSupplyOrder,
  disputeRoyaltyInvoice,
  downloadCsv,
  fetchBomVariance,
  fetchCatalog,
  fetchEvents,
  fetchMe,
  fetchRoyalties,
  fetchStores,
  fetchSupplyOrders,
  fmtVND,
  getStoredSession,
  isOtherSession,
  logout,
  openEventStream,
  payRoyaltyInvoice,
  recordPosSale,
  SESSION_ENDED,
  settleStoreRoyalty,
  upsertInventoryAudit,
  voidRoyaltyInvoice,
  type AuthSession,
  type BomVarianceResponse,
  type CatalogResponse,
  type RoyaltyInvoiceRow,
  type StoreRow,
  type StreamEventRow,
  type SupplyOrderRow,
} from "@/lib/api";
import {
  canSettle as canSettleRole,
  complianceLabel,
  currentPeriod,
  DEMO_BUILD,
  invoiceStatusBadgeClass,
  isHq as isHqRole,
  priceIn,
  recentPeriods,
  supplyStatusBadgeClass,
  varianceTone,
} from "@/lib/chaincore-helpers";

export default function ChainCoreConsole() {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [booting, setBooting] = useState(true);

  const [rlsProof, setRlsProof] = useState<{ db_user: string; rls_role: string } | null>(null);
  const [stores, setStores] = useState<StoreRow[]>([]);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [selectedStoreId, setSelectedStoreId] = useState<number | null>(null);
  const [period, setPeriod] = useState<string>(() => currentPeriod());
  const [bom, setBom] = useState<BomVarianceResponse | null>(null);
  const [invoices, setInvoices] = useState<RoyaltyInvoiceRow[]>([]);
  const [supplyOrders, setSupplyOrders] = useState<SupplyOrderRow[]>([]);
  const [events, setEvents] = useState<StreamEventRow[]>([]);
  const [masterDataVersion, setMasterDataVersion] = useState(0);
  const [redpandaUp, setRedpandaUp] = useState(false);

  // Quick POS sale form state
  const [posMenuChoice, setPosMenuId] = useState<number | null>(null);
  const [posQty, setPosQty] = useState<number>(20);

  // Physical audit remediation form state
  const [auditIngChoice, setAuditIngId] = useState<number | null>(null);
  const [auditOpening, setAuditOpening] = useState<number>(0);
  const [auditClosing, setAuditClosing] = useState<number>(0);

  // Central Kitchen supply order form state
  const [supplyStoreId, setSupplyStoreId] = useState<number>(1);
  const [supplyIngChoice, setSupplyIngId] = useState<number | null>(null);
  const [supplyQty, setSupplyQty] = useState<number>(1000);
  const [supplyNotes, setSupplyNotes] = useState<string>("Scheduled Central Kitchen restock");

  const [tab, setTab] = useState<"bom" | "royalties" | "supply" | "events" | "catalog" | "admin">("bom");
  const [sseState, setSseState] = useState<"CONNECTING" | "LIVE" | "OFFLINE">("OFFLINE");
  const [lastLiveTopic, setLastLiveTopic] = useState<string | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const refreshSeqRef = useRef(0);
  const sseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canSettle = canSettleRole(session?.user.role);
  const isHq = isHqRole(session?.user.role);
  const periodRunning = period >= currentPeriod();
  const closingInvoice = invoices.find(
    (i) => i.store_id === selectedStoreId && i.period_ym === period && i.status !== "VOIDED",
  );
  const menuOnSale = (catalog?.menuItems ?? []).filter((m) => priceIn(catalog?.menuPrices ?? [], m.id, period) > 0);
  const orderable = (catalog?.ingredients ?? []).filter((i) => i.active);
  // A choice that is gone is 0, never another entry: a click must not record something nobody chose.
  const available = (list: Array<{ id: number }>, id: number | null) => list.find((x) => x.id === id)?.id ?? 0;
  const posMenuId = available(menuOnSale, posMenuChoice);
  const supplyIngId = available(orderable, supplyIngChoice);
  const auditIngId = available(catalog?.ingredients ?? [], auditIngChoice);
  const auditRow = bom?.audits.find((a) => a.ingredientId === auditIngId);

  useEffect(() => {
    const saved = getStoredSession();
    if (!saved) {
      setBooting(false);
      return;
    }
    fetchMe()
      .then((user) => setSession({ token: saved.token, user }))
      // An ended session is gone already. Without an answer from the API the next reload tries again.
      .catch((e) => setNotice(e instanceof Error ? e.message : "Unable to reach ChainCore API"))
      .finally(() => setBooting(false));
  }, []);

  const refreshAll = useCallback(async () => {
    if (!session || session.user.mustChangePassword) return;
    const seq = ++refreshSeqRef.current;
    try {
      const [stRes, catRes, royRes, supRes, evRes] = await Promise.all([
        fetchStores(),
        fetchCatalog(),
        fetchRoyalties(),
        fetchSupplyOrders(),
        fetchEvents(),
      ]);
      if (seq !== refreshSeqRef.current) return;
      setRlsProof(stRes.rlsProof);
      setStores(stRes.stores);
      setCatalog(catRes);
      setInvoices(royRes.invoices);
      setSupplyOrders(supRes.orders);
      setEvents(evRes.events);
      setRedpandaUp(evRes.redpandaConnected);

      if (stRes.stores.length > 0) {
        setSelectedStoreId((prev) =>
          prev && stRes.stores.some((s) => s.id === prev) ? prev : stRes.stores[0].id,
        );
        setSupplyStoreId((prev) =>
          stRes.stores.some((s) => s.id === prev) ? prev : stRes.stores[0].id,
        );
      } else {
        setSelectedStoreId(null);
        setBom(null);
      }
    } catch (e) {
      if (seq !== refreshSeqRef.current) return;
      setBanner({
        kind: "err",
        text: e instanceof Error ? e.message : "Unable to reach ChainCore API",
      });
    }
  }, [session]);

  useEffect(() => {
    if (!session || session.user.mustChangePassword) {
      setSseState("OFFLINE");
      return;
    }
    setSseState("CONNECTING");
    const close = openEventStream(session.token, {
      message: ({ event, data }) => {
        setSseState("LIVE");
        if (event === "chaincore_event") {
          try {
            setLastLiveTopic(`Live Kafka Event: ${JSON.parse(data).topic}`);
          } catch {
            // ignore
          }
        }
        // Also after connecting: events may have passed while the stream was down.
        if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
        sseTimerRef.current = setTimeout(() => {
          refreshAll();
        }, 150);
      },
      offline: () => setSseState("OFFLINE"),
    });
    return () => {
      if (sseTimerRef.current) clearTimeout(sseTimerRef.current);
      close();
    };
  }, [session, refreshAll]);

  useEffect(() => {
    if (session) refreshAll();
  }, [session, refreshAll]);

  // Rates, costs and recipes are part of the analysis of a store.
  const handleMasterDataChanged = async () => {
    await refreshAll();
    setMasterDataVersion((v) => v + 1);
  };

  useEffect(() => {
    if (!session || session.user.mustChangePassword || !selectedStoreId) return;
    let current = true;
    setBom(null);
    fetchBomVariance(selectedStoreId, period)
      .then((res) => current && setBom(res))
      .catch(
        (e) => current && setBanner({ kind: "err", text: e instanceof Error ? e.message : "BOM failed" }),
      );
    return () => {
      current = false;
    };
    // Voiding an invoice opens the month again, with the costs, names and rates of today.
  }, [session, selectedStoreId, period, masterDataVersion, closingInvoice?.id]);

  // The forms start with the first entry, the count with what needs attention most. Later data must not change them.
  const firstMenuId = menuOnSale[0]?.id ?? null;
  const firstOrderableId = orderable[0]?.id ?? null;
  const firstCountId = bom ? (bom.explosion.rows[0]?.ingredientId ?? catalog?.ingredients[0]?.id ?? null) : null;
  useEffect(() => setPosMenuId((prev) => prev ?? firstMenuId), [firstMenuId]);
  useEffect(() => setSupplyIngId((prev) => prev ?? firstOrderableId), [firstOrderableId]);
  useEffect(() => setAuditIngId((prev) => prev ?? firstCountId), [firstCountId]);

  // The count form starts from what is stored for the chosen ingredient, never from the numbers of another one.
  // It does not depend on `bom` itself: a reload with the same numbers must not wipe what is being typed.
  useEffect(() => {
    setAuditOpening(auditRow?.openingQty ?? 0);
    setAuditClosing(auditRow?.closingQty ?? 0);
  }, [selectedStoreId, period, auditIngId, auditRow?.openingQty, auditRow?.closingQty]);

  const forgetSession = useCallback(() => {
    refreshSeqRef.current++; // answers on their way belong to the old session
    setSession(null);
    setTab("bom");
    setPasswordOpen(false);
    setRlsProof(null);
    setStores([]);
    setSelectedStoreId(null);
    setBom(null);
    setInvoices([]);
    setSupplyOrders([]);
    setEvents([]);
    setBanner(null);
    setLastLiveTopic(null);
    setPeriod(currentPeriod());
  }, []);

  const token = session?.token;
  useEffect(() => {
    const ended = () => {
      forgetSession();
      setNotice("Your session has ended. Please sign in again.");
    };
    const stored = (e: StorageEvent) => {
      if (token && isOtherSession(e, token)) ended();
    };
    window.addEventListener(SESSION_ENDED, ended);
    window.addEventListener("storage", stored);
    return () => {
      window.removeEventListener(SESSION_ENDED, ended);
      window.removeEventListener("storage", stored);
    };
  }, [forgetSession, token]);

  const handleLogout = () => {
    void logout();
    forgetSession();
  };

  const handlePasswordChanged = () => {
    setPasswordOpen(false);
    setSession((s) => s && { ...s, user: { ...s.user, mustChangePassword: false } });
    setBanner({ kind: "ok", text: "Password changed. All other sessions of this account have ended." });
  };

  const handleCrossTenantProbe = async () => {
    if (!session) return;
    setBusy(true);
    setBanner(null);
    try {
      await recordPosSale({ storeId: session.user.partnerId === 2 ? 1 : 3, menuItemId: 1, qtySold: 5 });
      setBanner({ kind: "err", text: "RLS FAILURE: a sale was written into a store of another partner!" });
    } catch (e) {
      setBanner({
        kind: "err",
        text: `RLS SECURITY VERIFIED: ${e instanceof Error ? e.message : "Blocked by PostgreSQL"}`,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRecordPos = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStoreId) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await recordPosSale({
        storeId: selectedStoreId,
        periodYm: period,
        menuItemId: posMenuId,
        qtySold: posQty,
      });
      setBanner({
        kind: "ok",
        text: `Recorded ${posQty} POS unit(s) for store #${selectedStoreId} in ${period}.`,
      });
      await refreshAll();
      const refreshedBom = await fetchBomVariance(selectedStoreId, period);
      setBom(refreshedBom);
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "POS record failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitAudit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStoreId) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await upsertInventoryAudit(selectedStoreId, {
        periodYm: period,
        ingredientId: auditIngId,
        openingQty: auditOpening,
        closingQty: auditClosing,
      });
      setBom(res.analysis);
      setBanner({
        kind: "ok",
        text: `Updated physical audit — Peak Shrinkage: ${res.analysis.explosion.maxShrinkagePct}% (${
          complianceLabel(
            res.analysis.explosion.brandCompliant,
            res.analysis.explosion.rows.map((r) => r.status),
          )
        }).`,
      });
      await refreshAll();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Audit update failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleSettle = async () => {
    if (!selectedStoreId) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await settleStoreRoyalty(selectedStoreId, period);
      setBanner({
        kind: "ok",
        text: `Settled ${res.invoice.invoice_code} (${fmtVND(res.invoice.total_due_vnd)})!`,
      });
      await refreshAll();
      setTab("royalties");
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Settlement failed" });
    } finally {
      setBusy(false);
    }
  };

  const handlePayInvoice = async (id: number) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await payRoyaltyInvoice(id);
      setBanner({
        kind: "ok",
        text: `Marked ${res.invoice.invoice_code} PAID.`,
      });
      await refreshAll();
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Payment failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleDisputeInvoice = async (id: number) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await disputeRoyaltyInvoice(id, "Variance audit under regional review");
      setBanner({ kind: "ok", text: `Disputed ${res.invoice.invoice_code}.` });
      await refreshAll();
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Dispute failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleVoidInvoice = async (id: number) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await voidRoyaltyInvoice(id);
      setBanner({ kind: "ok", text: `Voided ${res.invoice.invoice_code} (period unlocked for re-settlement).` });
      await refreshAll();
    } catch (e) {
      setBanner({ kind: "err", text: e instanceof Error ? e.message : "Void failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSupply = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setBanner(null);
    try {
      const res = await createSupplyOrder({
        storeId: supplyStoreId,
        notes: supplyNotes,
        items: [{ ingredientId: supplyIngId, qtyOrdered: supplyQty }],
      });
      setBanner({
        kind: "ok",
        text: `Created Central Kitchen order ${res.order.order_code} (${fmtVND(res.order.total_cost_vnd)}).`,
      });
      await refreshAll();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Supply order failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchSupply = async (id: number) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await dispatchSupplyOrder(id);
      setBanner({ kind: "ok", text: `HQ Central Kitchen dispatched ${res.order.order_code}.` });
      await refreshAll();
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Dispatch failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleDeliverSupply = async (id: number) => {
    setBusy(true);
    setBanner(null);
    try {
      const res = await deliverSupplyOrder(id);
      setBanner({
        kind: "ok",
        text: `Delivered ${res.order.order_code} — atomically credited received_qty!`,
      });
      await refreshAll();
      if (selectedStoreId) {
        const refreshedBom = await fetchBomVariance(selectedStoreId, period);
        setBom(refreshedBom);
      }
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "Delivery failed" });
    } finally {
      setBusy(false);
    }
  };

  const handleExportCsv = async (path: string, filename: string) => {
    setBusy(true);
    setBanner(null);
    try {
      await downloadCsv(path, filename);
      setBanner({ kind: "ok", text: `Downloaded ${filename} (RLS-scoped RFC 4180 CSV).` });
    } catch (err) {
      setBanner({ kind: "err", text: err instanceof Error ? err.message : "CSV export failed" });
    } finally {
      setBusy(false);
    }
  };

  if (booting) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-xs text-slate-400">
        Initializing ChainCore v2.0...
      </div>
    );
  }

  if (!session) {
    return (
      <AuthGate
        notice={notice}
        onAuthenticated={(s) => {
          setNotice(null);
          setBanner(null);
          setSession(s);
        }}
      />
    );
  }

  if (session.user.mustChangePassword) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 px-4 text-slate-100">
        <PasswordForm forced email={session.user.email} onDone={handlePasswordChanged} onCancel={handleLogout} />
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-600 to-indigo-600 shadow-lg shadow-fuchsia-500/20">
              <Building2 className="h-5 w-5 text-white" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base font-bold text-white">ChainCore</h1>
                <span className="rounded-full border border-fuchsia-500/40 bg-fuchsia-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-fuchsia-300">
                  v2.0 • FORCE RLS + Redpanda Kafka
                </span>
                <span
                  data-testid="sse-status"
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${
                    sseState === "LIVE"
                      ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                      : "border-slate-700 bg-slate-900 text-slate-400"
                  }`}
                >
                  {sseState === "LIVE" ? "● LIVE SSE" : `○ ${sseState}`}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                {lastLiveTopic ??
                  `${session.user.displayName} (${session.user.email}) — Cryptographic Multi-Tenant Franchise Console`}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              data-testid="active-role"
              className="rounded-lg border border-fuchsia-500/40 bg-fuchsia-500/10 px-2.5 py-1.5 font-mono text-[11px] font-bold text-fuchsia-200"
            >
              {session.user.role}
            </span>
            {/* Only the demo data is known to have a store of somebody else; HQ may write everywhere */}
            {DEMO_BUILD && !isHq && (
              <button
                type="button"
                data-testid="btn-rls-probe"
                onClick={handleCrossTenantProbe}
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-50"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                Test Cross-Tenant RLS Block
              </button>
            )}
            <button
              type="button"
              data-testid="btn-change-password"
              onClick={() => setPasswordOpen((open) => !open)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              <KeyRound className="h-3.5 w-3.5" />
              Password
            </button>
            <button
              type="button"
              data-testid="logout-btn"
              onClick={handleLogout}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-5 px-5 py-6">
        {/* PostgreSQL Kernel FORCE RLS Live Proof Banner */}
        {rlsProof && (
          <div
            data-testid="rls-proof-banner"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-4 py-3 text-xs"
          >
            <div className="flex items-center gap-2 text-indigo-200">
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              <span>
                PostgreSQL Kernel FORCE RLS Active — DB Role:{" "}
                <code className="rounded bg-slate-950 px-1.5 py-0.5 text-emerald-300">
                  {rlsProof.db_user}
                </code>{" "}
                (<code>NOSUPERUSER</code>) • JWT <code>app.tenant_role</code>:{" "}
                <code className="rounded bg-slate-950 px-1.5 py-0.5 text-fuchsia-300">
                  {rlsProof.rls_role}
                </code>{" "}
                • Visible Stores: <strong data-testid="visible-store-count">{stores.length}</strong>
              </span>
            </div>
            <span
              data-testid="redpanda-status"
              className="inline-flex items-center gap-1.5 text-[11px] text-slate-300"
            >
              <Radio className={`h-3.5 w-3.5 ${redpandaUp ? "text-emerald-400" : "text-amber-400"}`} />
              Redpanda Broker: {redpandaUp ? "Connected" : "Unavailable, events wait"}
            </span>
          </div>
        )}

        {banner && (
          <div
            data-testid="status-banner"
            className={`rounded-xl border px-4 py-3 text-xs font-medium ${
              banner.kind === "ok"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                : "border-rose-500/40 bg-rose-500/10 text-rose-200"
            }`}
          >
            {banner.text}
          </div>
        )}

        {passwordOpen && (
          <PasswordForm
            email={session.user.email}
            onDone={handlePasswordChanged}
            onCancel={() => setPasswordOpen(false)}
          />
        )}

        {/* Tab Bar + CSV Exports */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3 text-xs">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="tab-bom"
              onClick={() => setTab("bom")}
              className={`rounded-lg px-3.5 py-2 font-semibold transition ${
                tab === "bom"
                  ? "bg-fuchsia-600 text-white"
                  : "bg-slate-900 text-slate-300 hover:bg-slate-800"
              }`}
            >
              BOM Shrinkage &amp; Audit ({stores.length} Stores)
            </button>
            <button
              type="button"
              data-testid="tab-royalties"
              onClick={() => setTab("royalties")}
              className={`rounded-lg px-3.5 py-2 font-semibold transition ${
                tab === "royalties"
                  ? "bg-fuchsia-600 text-white"
                  : "bg-slate-900 text-slate-300 hover:bg-slate-800"
              }`}
            >
              Royalty Ledger ({invoices.length})
            </button>
            <button
              type="button"
              data-testid="tab-supply"
              onClick={() => setTab("supply")}
              className={`rounded-lg px-3.5 py-2 font-semibold transition ${
                tab === "supply"
                  ? "bg-fuchsia-600 text-white"
                  : "bg-slate-900 text-slate-300 hover:bg-slate-800"
              }`}
            >
              Central Kitchen Supply ({supplyOrders.length})
            </button>
            <button
              type="button"
              data-testid="tab-events"
              onClick={() => setTab("events")}
              className={`rounded-lg px-3.5 py-2 font-semibold transition ${
                tab === "events"
                  ? "bg-fuchsia-600 text-white"
                  : "bg-slate-900 text-slate-300 hover:bg-slate-800"
              }`}
            >
              Redpanda Event Stream ({events.length})
            </button>
            {isHq && (
              <button
                type="button"
                data-testid="tab-catalog"
                onClick={() => setTab("catalog")}
                className={`rounded-lg px-3.5 py-2 font-semibold transition ${
                  tab === "catalog" ? "bg-fuchsia-600 text-white" : "bg-slate-900 text-slate-300 hover:bg-slate-800"
                }`}
              >
                Catalog
              </button>
            )}
            {isHq && (
              <button
                type="button"
                data-testid="tab-admin"
                onClick={() => setTab("admin")}
                className={`rounded-lg px-3.5 py-2 font-semibold transition ${
                  tab === "admin" ? "bg-fuchsia-600 text-white" : "bg-slate-900 text-slate-300 hover:bg-slate-800"
                }`}
              >
                Administration
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400">
              Period
              <select
                data-testid="select-period"
                value={period}
                disabled={busy}
                onChange={(e) => setPeriod(e.target.value)}
                className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
              >
                {recentPeriods(24).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            {selectedStoreId && (
              <button
                type="button"
                data-testid="btn-export-bom-csv"
                disabled={busy}
                onClick={() =>
                  handleExportCsv(
                    `/v1/stores/${selectedStoreId}/bom-variance/export.csv?period=${period}`,
                    `chaincore-bom-store-${selectedStoreId}-${period}.csv`,
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" />
                BOM CSV
              </button>
            )}
            <button
              type="button"
              data-testid="btn-export-royalties-csv"
              disabled={busy}
              onClick={() =>
                handleExportCsv("/v1/royalties/export.csv", "chaincore-royalty-invoices.csv")
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5" />
              Royalties CSV
            </button>
          </div>
        </div>

        {/* TAB 1: BOM Shrinkage, POS Entry & Physical Audit Remediation */}
        {tab === "bom" && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <aside className="space-y-2.5 lg:col-span-4">
              {stores.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  data-testid={`store-card-${st.code}`}
                  disabled={busy}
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

            <section className="lg:col-span-8">
              {bom && (
                <div className="space-y-5 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
                  <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-800 pb-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-bold text-fuchsia-300">
                          {bom.store.code}
                        </span>
                        {bom.explosion.brandCompliant ? (
                          <span
                            data-testid="compliance-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300"
                          >
                            <CheckCircle2 className="h-3 w-3" />
                            {complianceLabel(true, [])}
                          </span>
                        ) : (
                          <span
                            data-testid="compliance-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2.5 py-0.5 text-[10px] font-bold text-rose-300"
                          >
                            <AlertTriangle className="h-3 w-3" />
                            {complianceLabel(false, bom.explosion.rows.map((r) => r.status))}
                          </span>
                        )}
                      </div>
                      <h2 className="mt-1 text-lg font-bold text-white">{bom.store.name}</h2>
                      <p className="text-xs text-slate-400">
                        Period {bom.period} • BOM Variance Cost:{" "}
                        <strong className="text-amber-300">
                          {fmtVND(bom.explosion.totalVarianceCostVnd)}
                        </strong>{" "}
                        • Peak Shrinkage: <strong>{bom.explosion.maxShrinkagePct}%</strong>
                      </p>
                      {closingInvoice && (
                        <p data-testid="period-closed" className="mt-1 text-xs text-amber-300">
                          Closed by invoice {closingInvoice.invoice_code}. HQ has to void it before sales or counts can
                          change.
                          {!bom.storedAtSettlement &&
                            " It was settled before analyses were kept, so this one uses the costs and rates of today."}
                        </p>
                      )}
                    </div>

                    {canSettle && (
                      <button
                        type="button"
                        data-testid="btn-settle-royalty"
                        onClick={handleSettle}
                        disabled={busy || periodRunning || Boolean(closingInvoice)}
                        title={
                          periodRunning
                            ? "Only a month that has ended can be settled"
                            : closingInvoice && "This month has been settled"
                        }
                        className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        <Coins className="h-4 w-4" />
                        Settle Royalty &amp; Emit Kafka Event
                      </button>
                    )}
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
                              {r.actualConsumed === null ? "not counted" : `${r.actualConsumed.toLocaleString()} ${r.unit}`}
                            </td>
                            <td
                              className={`py-2.5 pr-3 font-mono font-bold ${varianceTone(r.status).text}`}
                            >
                              {r.variancePct === null ? "—" : `${r.variancePct > 0 ? "+" : ""}${r.variancePct}%`}
                            </td>
                            <td className="py-2.5 pr-3 font-mono text-slate-300">
                              {r.varianceCostVnd === null ? "—" : fmtVND(r.varianceCostVnd)}
                            </td>
                            <td className="py-2.5">
                              <span
                                className={`rounded border px-2 py-0.5 text-[10px] font-bold ${varianceTone(r.status).badge}`}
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
                      <div className="text-[10px] text-slate-400">Royalty ({+(bom.store.royalty_rate * 100).toFixed(2)}%)</div>
                      <div className="mt-1 font-mono text-xs font-bold text-slate-200">
                        {fmtVND(bom.royaltyPreview.royaltyFeeVnd)}
                      </div>
                    </div>
                    <div>
                      <div className="text-[10px] text-slate-400">Marketing ({+(bom.store.marketing_rate * 100).toFixed(2)}%)</div>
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

                  {/* Operational Controls: POS Sales + Physical Audit Remediation */}
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <form
                      onSubmit={handleRecordPos}
                      className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/70 p-4"
                    >
                      <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                        Record POS Batch Sale (Emits Kafka Event)
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          data-testid="select-pos-item"
                          value={posMenuId}
                          onChange={(e) => setPosMenuId(Number(e.target.value))}
                          className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                        >
                          {!posMenuId && <option value={0}>Choose…</option>}
                          {menuOnSale.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.code} — {m.name}
                            </option>
                          ))}
                        </select>
                        <input
                          type="number"
                          data-testid="input-pos-qty"
                          min={1}
                          max={5000}
                          value={posQty}
                          onChange={(e) => setPosQty(Number(e.target.value) || 1)}
                          className="w-20 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                        />
                        <button
                          type="submit"
                          data-testid="btn-record-pos"
                          disabled={busy || Boolean(closingInvoice) || !posMenuId}
                          className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-500 disabled:opacity-50"
                        >
                          Record POS
                        </button>
                      </div>
                    </form>

                    <form
                      onSubmit={handleSubmitAudit}
                      className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-950/70 p-4"
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">
                        <Wrench className="h-3.5 w-3.5 text-amber-400" />
                        Physical Stock Audit / Shrinkage Remediation
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          data-testid="select-audit-ingredient"
                          value={auditIngId}
                          onChange={(e) => setAuditIngId(Number(e.target.value))}
                          className="col-span-2 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                        >
                          {!auditIngId && <option value={0}>Choose…</option>}
                          {(catalog?.ingredients ?? []).map((ing) => (
                            <option key={ing.id} value={ing.id}>
                              {ing.code} — {ing.name} ({ing.unit})
                            </option>
                          ))}
                        </select>
                        <label className="text-[10px] text-slate-400">
                          Opening Qty
                          <input
                            type="number"
                            data-testid="input-audit-opening"
                            min={0}
                            step="any"
                            value={auditOpening}
                            onChange={(e) => setAuditOpening(Number(e.target.value) || 0)}
                            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                          />
                        </label>
                        <label className="text-[10px] text-slate-400">
                          Closing Qty
                          <input
                            type="number"
                            data-testid="input-audit-closing"
                            min={0}
                            step="any"
                            value={auditClosing}
                            onChange={(e) => setAuditClosing(Number(e.target.value) || 0)}
                            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white"
                          />
                        </label>
                        <p data-testid="audit-received" className="self-center text-[10px] text-slate-400">
                          Received by delivery: {(auditRow?.receivedQty ?? 0).toLocaleString()}
                        </p>
                        <div className="flex items-end">
                          <button
                            type="submit"
                            data-testid="btn-submit-audit"
                            disabled={busy || Boolean(closingInvoice) || !auditIngId}
                            className="w-full rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-500 disabled:opacity-50"
                          >
                            Update Audit
                          </button>
                        </div>
                      </div>
                    </form>
                  </div>
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 2: RLS-Scoped Royalty Invoice Ledger */}
        {tab === "royalties" && (
          <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <h2 className="text-sm font-bold text-white">
              Settled Franchise Royalty Invoices (Filtered by PostgreSQL FORCE RLS)
            </h2>
            {invoices.length === 0 ? (
              <p className="mt-4 text-xs text-slate-400">
                No invoices settled for visible stores yet. Click &ldquo;Settle Royalty &amp; Emit Kafka Event&rdquo; in the BOM tab.
              </p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table data-testid="royalty-table" className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                    <tr>
                      <th className="py-2 pr-3">Invoice</th>
                      <th className="py-2 pr-3">Store</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Rebate</th>
                      <th className="py-2 pr-3">Total Due</th>
                      <th className="py-2">Lifecycle Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {invoices.map((inv) => (
                      <tr key={inv.id} data-testid={`invoice-row-${inv.store_code}`}>
                        <td className="py-2.5 pr-3 font-mono font-bold text-fuchsia-300">
                          {inv.invoice_code}
                        </td>
                        <td className="py-2.5 pr-3">
                          {inv.store_code} — {inv.store_name}
                        </td>
                        <td className="py-2.5 pr-3">
                          <span
                            data-testid={`invoice-status-${inv.store_code}`}
                            className={`rounded border px-2 py-0.5 text-[10px] font-bold ${invoiceStatusBadgeClass(
                              inv.status,
                            )}`}
                          >
                            {inv.status}
                          </span>
                        </td>
                        <td className="py-2.5 pr-3 font-mono text-emerald-400">
                          -{fmtVND(inv.compliance_rebate_vnd)}
                        </td>
                        <td className="py-2.5 pr-3 font-mono font-bold text-white">
                          {fmtVND(inv.total_due_vnd)}
                        </td>
                        <td className="py-2.5">
                          <div className="flex flex-wrap gap-1.5">
                            {isHq && (inv.status === "ISSUED" || inv.status === "DISPUTED") && (
                              <button
                                type="button"
                                data-testid={`btn-pay-invoice-${inv.store_code}`}
                                disabled={busy}
                                onClick={() => handlePayInvoice(inv.id)}
                                className="rounded bg-emerald-600 px-2.5 py-1 text-[10px] font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                              >
                                Confirm Payment
                              </button>
                            )}
                            {inv.status === "ISSUED" && (
                              <button
                                type="button"
                                data-testid={`btn-dispute-invoice-${inv.store_code}`}
                                disabled={busy}
                                onClick={() => handleDisputeInvoice(inv.id)}
                                className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[10px] font-bold text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
                              >
                                Dispute
                              </button>
                            )}
                            {isHq && inv.status !== "VOIDED" && (inv.status !== "PAID" || inv.settled_early) && (
                              <button
                                type="button"
                                data-testid={`btn-void-invoice-${inv.store_code}`}
                                disabled={busy}
                                onClick={() => handleVoidInvoice(inv.id)}
                                className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[10px] font-bold text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                              >
                                Void
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: Central Kitchen Supply Orders */}
        {tab === "supply" && (
          <div className="space-y-5">
            <form
              onSubmit={handleCreateSupply}
              className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
            >
              <h2 className="flex items-center gap-2 text-sm font-bold text-white">
                <Truck className="h-4 w-4 text-fuchsia-400" />
                Request Central Kitchen Raw-Material Replenishment
              </h2>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
                <select
                  data-testid="select-supply-store"
                  value={supplyStoreId}
                  onChange={(e) => setSupplyStoreId(Number(e.target.value))}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                >
                  {stores.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.code} — {s.name}
                    </option>
                  ))}
                </select>
                <select
                  data-testid="select-supply-ingredient"
                  value={supplyIngId}
                  onChange={(e) => setSupplyIngId(Number(e.target.value))}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                >
                  {!supplyIngId && <option value={0}>Choose…</option>}
                  {orderable.map((ing) => (
                    <option key={ing.id} value={ing.id}>
                      {ing.code} — {ing.name} ({fmtVND(ing.unit_cost_vnd)}/{ing.unit})
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  data-testid="input-supply-qty"
                  min={100}
                  step={100}
                  value={supplyQty}
                  onChange={(e) => setSupplyQty(Number(e.target.value) || 100)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                />
                <button
                  type="submit"
                  data-testid="btn-create-supply"
                  disabled={busy || !supplyIngId || stores.length === 0}
                  className="rounded-lg bg-fuchsia-600 px-4 py-2 text-xs font-bold text-white hover:bg-fuchsia-500 disabled:opacity-50"
                >
                  Create Supply Order
                </button>
              </div>
              <input
                type="text"
                value={supplyNotes}
                onChange={(e) => setSupplyNotes(e.target.value)}
                placeholder="Order notes"
                className="mt-2.5 w-full rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 text-xs text-slate-300"
              />
            </form>

            <div data-testid="supply-orders-list" className="space-y-3">
              {supplyOrders.map((ord) => (
                <div
                  key={ord.id}
                  data-testid={`supply-card-${ord.order_code}`}
                  className="rounded-xl border border-slate-800 bg-slate-900/60 p-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-bold text-fuchsia-300">
                          {ord.order_code}
                        </span>
                        <span
                          data-testid={`supply-status-${ord.order_code}`}
                          className={`rounded border px-2 py-0.5 text-[10px] font-bold ${supplyStatusBadgeClass(
                            ord.status,
                          )}`}
                        >
                          {ord.status}
                        </span>
                        <span className="text-xs font-semibold text-white">
                          {ord.store_code} — {ord.store_name}
                        </span>
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        Total: <strong>{fmtVND(ord.total_cost_vnd)}</strong> • Requested by{" "}
                        {ord.created_by}
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {isHq && ord.status === "PENDING" && (
                        <button
                          type="button"
                          data-testid={`btn-dispatch-supply-${ord.order_code}`}
                          disabled={busy}
                          onClick={() => handleDispatchSupply(ord.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-sky-500 disabled:opacity-50"
                        >
                          <Truck className="h-3.5 w-3.5" />
                          Dispatch (HQ)
                        </button>
                      )}
                      {ord.status === "DISPATCHED" && (
                        <button
                          type="button"
                          data-testid={`btn-deliver-supply-${ord.order_code}`}
                          disabled={busy}
                          onClick={() => handleDeliverSupply(ord.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                        >
                          <PackageCheck className="h-3.5 w-3.5" />
                          Confirm Delivery (+Received Qty)
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-800 pt-2.5 text-[11px]">
                    {ord.items.map((it) => (
                      <span
                        key={it.id}
                        className="rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-slate-300"
                      >
                        <strong className="font-mono text-fuchsia-300">{it.ingredient_code}</strong>{" "}
                        × {it.qty_ordered.toLocaleString()} {it.unit} ({fmtVND(it.subtotal_vnd)})
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 4: Tenant-Scoped Live Redpanda/Kafka Event Stream */}
        {tab === "events" && (
          <div
            data-testid="events-stream-list"
            className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5"
          >
            <h2 className="text-sm font-bold text-white">
              Tenant-Scoped Redpanda (Kafka) Consumed Domain Events (FORCE RLS Isolated)
            </h2>
            {events.length === 0 ? (
              <p className="text-xs text-slate-400">
                No events recorded for your tenant scope yet.
              </p>
            ) : (
              events.map((ev) => (
                <div
                  key={ev.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="rounded bg-fuchsia-500/20 px-2 py-0.5 font-mono text-[10px] font-bold text-fuchsia-300">
                        {ev.topic}
                      </span>
                      <span className="font-mono text-[11px] text-slate-300">
                        key: {ev.event_key}
                      </span>
                    </div>
                    <span className="font-mono text-[10px] text-emerald-400">
                      via {ev.transport} • {new Date(ev.consumed_at).toLocaleTimeString()}
                    </span>
                  </div>
                  <pre className="mt-2 overflow-x-auto font-mono text-[11px] text-slate-400">
                    {JSON.stringify(ev.payload_json)}
                  </pre>
                </div>
              ))
            )}
          </div>
        )}

        {tab === "catalog" && isHq && catalog && <CatalogPanel catalog={catalog} onChanged={handleMasterDataChanged} />}
        {tab === "admin" && isHq && <AdminPanel ownId={session.user.id} onChanged={handleMasterDataChanged} />}
      </main>
    </div>
  );
}
