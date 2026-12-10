// The two void and refund limits of a restaurant: what a cashier may do with a manager's PIN, and what a
// manager may do alone. The server decides who may read or change them and says why when it refuses; this
// panel never assumes a change took effect until the server answers. Changing them needs a full sign-in and
// an authenticator code. Managers see both and cannot change either.
import { useEffect, useState } from "react";
import { api } from "../../lib/api.js";
import { canEditCashierLimit, dollarsToCents, limitUpdateBody, money } from "../pos/dayClose.js";

export default function CashierLimit({ apiOnline, token, restaurantId, role }) {
  const [limits, setLimits] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [cashierDollars, setCashierDollars] = useState("");
  const [managerDollars, setManagerDollars] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ ok: "", error: "" });
  const base = `/api/restaurants/${restaurantId}/pos/corrections/limits`;
  const editable = canEditCashierLimit(role);

  useEffect(() => {
    if (!apiOnline || !token || !restaurantId) return undefined;
    let live = true;
    api(base, { token, skipDedupe: true })
      .then((data) => { if (live) { setLimits(data); setLoadError(""); } })
      .catch((failure) => { if (live) setLoadError(failure?.message || "The limits could not be loaded."); });
    return () => { live = false; };
  }, [apiOnline, token, restaurantId, base]);

  async function save(event) {
    event.preventDefault();
    const body = limitUpdateBody({ cashierDollars, managerDollars, mfaCode });
    if (!body) { setMessage({ ok: "", error: "Enter a limit in dollars and cents, for example 50.00." }); return; }
    setBusy(true);
    setMessage({ ok: "", error: "" });
    try {
      const saved = await api(base, { method: "PUT", token, body, skipDedupe: true, clearOnUnauthorized: false });
      setLimits(saved);
      setCashierDollars("");
      setManagerDollars("");
      setMessage({ ok: `Saved. Cashier limit ${money(saved.cashierWithManagerLimitCents)}, manager limit ${money(saved.managerLimitCents)}.`, error: "" });
    } catch (failure) {
      setMessage({ ok: "", error: failure?.message || "The limits were not changed." });
    } finally {
      setMfaCode("");
      setBusy(false);
    }
  }

  const nothingToSave = dollarsToCents(cashierDollars) === null && dollarsToCents(managerDollars) === null;
  return (
    <div className="mt-5" id="cashier-limit" data-testid="cashier-limit">
      <h4 className="font-semibold text-ink">Void and refund limits</h4>
      <p className="mt-1 text-sm text-slate-500">Both limits count everything already returned on an order. A cashier never voids or refunds alone: a manager enters their PIN, up to the cashier limit. A manager acts alone up to the manager limit. Above it, an owner must do it or authorize it.</p>
      {loadError ? <div className="error-box mt-3" role="alert">{loadError}</div> : null}
      {limits ? (
        <>
          <p className="mt-3 text-sm" data-testid="cashier-limit-current">Cashier with manager PIN, up to <strong>{money(limits.cashierWithManagerLimitCents)}</strong></p>
          <p className="mt-1 text-sm" data-testid="manager-limit-current">Manager alone, up to <strong>{money(limits.managerLimitCents)}</strong></p>
        </>
      ) : null}
      {message.ok ? <p role="status" className="mt-3 text-sm text-emerald-700" data-testid="cashier-limit-ok">{message.ok}</p> : null}
      {message.error ? <p role="alert" className="mt-3 text-sm text-red-700" data-testid="cashier-limit-error">{message.error}</p> : null}
      {editable ? (
        <form className="mt-3 grid gap-2 max-w-xs" onSubmit={save} aria-label="Change void and refund limits">
          <label className="text-sm"><span>New cashier limit (dollars)</span><input inputMode="decimal" value={cashierDollars} onChange={(event) => setCashierDollars(event.target.value)} aria-label="New cashier limit in dollars" data-testid="cashier-limit-input" /></label>
          <label className="text-sm"><span>New manager limit (dollars)</span><input inputMode="decimal" value={managerDollars} onChange={(event) => setManagerDollars(event.target.value)} aria-label="New manager limit in dollars" data-testid="manager-limit-input" /></label>
          <label className="text-sm"><span>Authenticator code</span><input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={mfaCode} onChange={(event) => setMfaCode(event.target.value.replace(/\D/g, ""))} aria-label="Authenticator code" data-testid="cashier-limit-mfa" /></label>
          <button className="button-primary" type="submit" disabled={busy || nothingToSave} data-testid="cashier-limit-save">{busy ? "Saving..." : "Save limits"}</button>
        </form>
      ) : <p className="mt-3 text-sm text-slate-500" data-testid="cashier-limit-readonly">Only an owner or administrator can change these limits.</p>}
    </div>
  );
}
