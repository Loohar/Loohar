import React, { useState } from "react";
import { api } from "../../lib/api.js";
import { clearSession } from "../../shared/auth.js";

// Customer account deletion (docs/mobile/CUSTOMER_APP_ARCHITECTURE.md section 8). The same screen is
// the in-app entry (Customer > Delete account) and the web route /customer/delete-account. Identity is
// confirmed by re-entering the password; the server decides what is erased and what must be kept.
export default function AccountDeletePage({ user, token, onDeleted }) {
  const [password, setPassword] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setError("");
    if (!password) return setError("Enter your password to confirm it is you.");
    if (!confirmed) return setError("Tick the box to confirm you want to delete your account.");
    setBusy(true);
    try {
      await api("/api/customer/me/delete-account", { method: "POST", token, body: { password, confirm: "DELETE" }, authRetry: false, clearOnUnauthorized: false });
      setDone(true);
      clearSession("account_deleted", { emit: false });
      onDeleted?.();
    } catch (deleteError) {
      setError(deleteError.message);
    } finally {
      setPassword("");
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="panel mx-auto max-w-xl grid gap-3" role="status">
        <h1 className="panel-title">Your account has been deleted</h1>
        <p className="text-sm text-slate-500">You have been signed out on every device. You can still order as a guest, or create a new account at any time.</p>
        <a className="button-primary justify-center" href="/discover">Browse restaurants</a>
      </div>
    );
  }

  return (
    <form className="panel mx-auto max-w-xl grid gap-4" noValidate onSubmit={submit}>
      <h1 className="panel-title">Delete your account</h1>
      <p className="text-sm text-slate-500">Signed in as {user?.email}. This cannot be undone.</p>
      <div className="rounded-md border border-line p-3 text-sm text-slate-600 grid gap-2">
        <p><strong>Deleted:</strong> your login, name, email, phone, saved addresses, favourites and notes, and the delivery address and notes on your past orders. You are signed out everywhere.</p>
        <p><strong>Kept:</strong> restaurants are required to keep records of past orders and payments (totals, tax, tips, refunds and receipts) for tax and accounting. Those records are no longer linked to your name or contact details.</p>
        <p><strong>Not covered:</strong> orders you placed as a guest are not tied to this account. Contact the restaurant about those.</p>
      </div>
      {error ? <p className="text-sm font-semibold text-rose-600" role="alert">{error}</p> : null}
      <label className="text-sm font-semibold text-slate-600">
        Your password
        <input className="input mt-1" type="password" name="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
      </label>
      <label className="flex items-start gap-2 text-sm text-slate-600">
        <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
        <span>I understand my account will be permanently deleted.</span>
      </label>
      <button className="button-primary justify-center" type="submit" disabled={busy}>{busy ? "Deleting" : "Delete my account"}</button>
      <a className="text-center text-sm font-bold text-mint" href="/customer">Cancel</a>
    </form>
  );
}
