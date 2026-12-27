"use client";

import React, { useState } from "react";
import { Building2, KeyRound, ShieldCheck } from "lucide-react";
import { login, type AuthSession } from "@/lib/api";

interface AuthGateProps {
  /** Why the visitor has to sign in again. */
  notice?: string | null;
  onAuthenticated: (session: AuthSession) => void;
}

// Only a build made for the demo carries these accounts; the bundler drops them from every other one.
const DEMO_LOGIN = process.env.NEXT_PUBLIC_DEMO_LOGIN === "true";
const DEMO_TENANTS = !DEMO_LOGIN ? [] : [
  {
    testId: "demo-login-hq",
    badge: "TIER 1 • HQ",
    label: "Franchisor HQ Director",
    scope: "All 2 Partners • 3 Stores • Dispatch & Void Authority",
    email: "hq@chaincore.dev",
    password: "HqAdmin@2026",
  },
  {
    testId: "demo-login-partner1",
    badge: "TIER 2 • PARTNER #1",
    label: "Saigon F&B Master Franchise",
    scope: "RLS-Scoped to Stores #1 & #2 (Hanoi Invisible)",
    email: "saigon@chaincore.dev",
    password: "Partner@2026",
  },
  {
    testId: "demo-login-partner2",
    badge: "TIER 2 • PARTNER #2",
    label: "Hanoi Craft Tea Group",
    scope: "RLS-Scoped to Store #3 Only (Saigon Invisible)",
    email: "hanoi@chaincore.dev",
    password: "Partner@2026",
  },
  {
    testId: "demo-login-store1",
    badge: "TIER 3 • STORE #1",
    label: "District 1 Flagship Manager",
    scope: "RLS-Scoped to STR-SGN-01 Only (Cross-Tenant Write -> SQLSTATE 42501)",
    email: "sgn01@chaincore.dev",
    password: "Store@2026",
  },
  {
    testId: "demo-login-store3",
    badge: "TIER 3 • STORE #3",
    label: "Hoan Kiem Hub Manager",
    scope: "RLS-Scoped to STR-HAN-01 Only",
    email: "han01@chaincore.dev",
    password: "Store@2026",
  },
];

export default function AuthGate({ notice, onAuthenticated }: AuthGateProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const doLogin = async (targetEmail: string, targetPassword: string) => {
    setBusy(true);
    setError(null);
    try {
      const session = await login(targetEmail, targetPassword);
      onAuthenticated(session);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Authentication failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 px-4 py-10 text-slate-100">
      <div className="w-full max-w-3xl space-y-6 rounded-2xl border border-slate-800 bg-slate-900/70 p-7 shadow-2xl">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-gradient-to-br from-fuchsia-600 to-indigo-600 shadow-lg shadow-fuchsia-500/20">
            <Building2 className="h-6 w-6 text-white" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-white">ChainCore v2.0</h1>
              <span className="rounded-full border border-fuchsia-500/40 bg-fuchsia-500/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-fuchsia-300">
                Cryptographic JWT → PostgreSQL FORCE RLS
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Sign in as any tenant tier — your session binds{" "}
              <code>SET LOCAL app.tenant_role</code> on <code>chaincore_app (NOSUPERUSER)</code>.
            </p>
          </div>
        </div>

        {notice && !error && (
          <div
            data-testid="auth-notice"
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs font-medium text-amber-200"
          >
            {notice}
          </div>
        )}

        {error && (
          <div role="alert" className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs font-medium text-rose-200">
            {error}
          </div>
        )}

        {DEMO_LOGIN && (
          <div>
            <div className="mb-2.5 flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              1-Click Seeded Multi-Tenant Hierarchy Accounts
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {DEMO_TENANTS.map((t) => (
                <button
                  key={t.testId}
                  type="button"
                  data-testid={t.testId}
                  disabled={busy}
                  onClick={() => doLogin(t.email, t.password)}
                  className="rounded-xl border border-slate-800 bg-slate-950/75 p-3.5 text-left transition hover:border-fuchsia-500/60 hover:bg-slate-900 disabled:opacity-50"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="rounded bg-fuchsia-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-fuchsia-300">
                      {t.badge}
                    </span>
                    <span className="font-mono text-[10px] text-slate-500">{t.email}</span>
                  </div>
                  <div className="mt-1.5 text-xs font-bold text-white">{t.label}</div>
                  <div className="mt-0.5 text-[11px] text-slate-400">{t.scope}</div>
                </button>
              ))}
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            doLogin(email, password);
          }}
          className="space-y-3 border-t border-slate-800 pt-5"
        >
          <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-400">
            <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
            Manual Credential Sign-In
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              type="email"
              aria-label="Email"
              autoComplete="username"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Email"
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-fuchsia-500 focus:outline-none"
            />
            <input
              type="password"
              aria-label="Password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white focus:border-fuchsia-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={busy}
              className="rounded-lg bg-fuchsia-600 px-4 py-2 text-xs font-bold text-white hover:bg-fuchsia-500 disabled:opacity-50"
            >
              Sign In with JWT
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
