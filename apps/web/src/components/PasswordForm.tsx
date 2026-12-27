"use client";

import React, { useState } from "react";
import { changePassword } from "@/lib/api";

interface PasswordFormProps {
  email: string;
  /** The account still has the password somebody else chose. */
  forced?: boolean;
  onDone: () => void;
  onCancel: () => void;
}

const FIELDS = [
  { name: "current", label: "Current password", autoComplete: "current-password" },
  { name: "next", label: "New password (at least 12 characters)", autoComplete: "new-password" },
  { name: "repeat", label: "New password again", autoComplete: "new-password" },
] as const;

export default function PasswordForm({ email, forced, onDone, onCancel }: PasswordFormProps) {
  const [values, setValues] = useState({ current: "", next: "", repeat: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (values.next !== values.repeat) {
      setError("The two new passwords differ");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await changePassword(values.current, values.next);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : "The password was not changed");
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      data-testid="password-form"
      className="w-full max-w-md space-y-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-5 text-xs"
    >
      <h2 className="text-sm font-bold text-white">{forced ? "Choose your own password" : "Change password"}</h2>
      {forced && (
        <p className="text-slate-400">
          {email} still has a temporary password. Nothing else is available until you replace it.
        </p>
      )}
      {error && (
        <div role="alert" className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-200">
          {error}
        </div>
      )}
      {/* Tells password managers which account this is */}
      <input type="email" autoComplete="username" value={email} readOnly hidden />
      {FIELDS.map((f) => (
        <label key={f.name} className="block text-slate-300">
          {f.label}
          <input
            type="password"
            required
            minLength={f.name === "current" ? undefined : 12}
            autoComplete={f.autoComplete}
            data-testid={`input-password-${f.name}`}
            value={values[f.name]}
            onChange={(e) => setValues({ ...values, [f.name]: e.target.value })}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-white focus:border-fuchsia-500 focus:outline-none"
          />
        </label>
      ))}
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={busy}
          data-testid="btn-save-password"
          className="rounded-lg bg-fuchsia-600 px-4 py-2 font-bold text-white hover:bg-fuchsia-500 disabled:opacity-50"
        >
          Save password
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg border border-slate-700 px-4 py-2 text-slate-300 hover:bg-slate-800"
        >
          {forced ? "Sign out" : "Cancel"}
        </button>
      </div>
    </form>
  );
}
