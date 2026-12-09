// The most a cashier may void or refund on one payment, set per restaurant. The server decides who may read
// or change it and says why when it refuses; this panel never assumes the change took effect until the
// server answers. Changing it needs a full sign-in and an authenticator code.
import { useEffect, useState } from "react";
import { api } from "../../lib/api.js";
import { canEditCashierLimit, dollarsToCents, limitUpdateBody, money } from "../pos/dayClose.js";

export default function CashierLimit({ apiOnline, token, restaurantId, role }) {
  const [limitCents, setLimitCents] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [dollars, setDollars] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ ok: "", error: "" });
  const base = `/api/restaurants/${restaurantId}/pos/corrections/cashier-limit`;
  const editable = canEditCashierLimit(role);

  useEffect(() => {
    if (!apiOnline || !token || !restaurantId) return undefined;
    let live = true;
    api(`${base}/settings`, { token, skipDedupe: true })
      .then((data) => { if (live) { setLimitCents(data.cashierWithManagerLimitCents); setLoadError(""); } })
      .catch((failure) => { if (live) setLoadError(failure?.message || "The limit could not be loaded."); });
    return () => { live = false; };
  }, [apiOnline, token, restaurantId, base]);

  async function save(event) {
    event.preventDefault();
    const body = limitUpdateBody({ dollars, mfaCode });
    if (!body) { setMessage({ ok: "", error: "Enter the limit in dollars and cents, for example 50.00." }); return; }
    setBusy(true);
    setMessage({ ok: "", error: "" });
    try {
      const saved = await api(base, { method: "PUT", token, body, skipDedupe: true, clearOnUnauthorized: false });
      setLimitCents(saved.cashierWithManagerLimitCents);
      setDollars("");
      setMessage({ ok: `Cashier limit is now ${money(saved.cashierWithManagerLimitCents)}.`, error: "" });
    } catch (failure) {
      setMessage({ ok: "", error: failure?.message || "The limit was not changed." });
    } finally {
      setMfaCode("");
      setBusy(false);
    }
  }

  return (
    <div className="mt-5" id="cashier-limit" data-testid="cashier-limit">
      <h4 className="font-semibold text-ink">Cashier void and refund limit</h4>
      <p className="mt-1 text-sm text-slate-500">The most a cashier may void or refund on one payment, counting what was already returned on it. The standard limit is {money(5000)}.</p>
      {loadError ? <div className="error-box mt-3" role="alert">{loadError}</div> : null}
      {limitCents !== null ? <p className="mt-3 text-sm" data-testid="cashier-limit-current">Current limit: <strong>{money(limitCents)}</strong></p> : null}
      {message.ok ? <p role="status" className="mt-3 text-sm text-emerald-700" data-testid="cashier-limit-ok">{message.ok}</p> : null}
      {message.error ? <p role="alert" className="mt-3 text-sm text-red-700" data-testid="cashier-limit-error">{message.error}</p> : null}
      {editable ? (
        <form className="mt-3 grid gap-2 max-w-xs" onSubmit={save} aria-label="Change cashier limit">
          <label className="text-sm"><span>New limit (dollars)</span><input inputMode="decimal" value={dollars} onChange={(event) => setDollars(event.target.value)} aria-label="New cashier limit in dollars" data-testid="cashier-limit-input" /></label>
          <label className="text-sm"><span>Authenticator code</span><input inputMode="numeric" autoComplete="one-time-code" maxLength={8} value={mfaCode} onChange={(event) => setMfaCode(event.target.value.replace(/\D/g, ""))} aria-label="Authenticator code" data-testid="cashier-limit-mfa" /></label>
          <button className="button-primary" type="submit" disabled={busy || dollarsToCents(dollars) === null} data-testid="cashier-limit-save">{busy ? "Saving..." : "Save limit"}</button>
        </form>
      ) : <p className="mt-3 text-sm text-slate-500" data-testid="cashier-limit-readonly">Only an owner or administrator can change this limit.</p>}
    </div>
  );
}
