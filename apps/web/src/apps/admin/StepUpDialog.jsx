import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api.js";
import { getAccessToken } from "../../shared/auth.js";
import { setStepUpHandler } from "../../lib/stepUp.js";

// Mounted once, outside the app (main.jsx). When the API asks for a fresh authenticator code, this asks the administrator for it,
// confirms it with POST /api/admin/step-up, and lets the original action repeat. The code is never stored or logged.
export default function StepUpDialog() {
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const resolver = useRef(null);

  const ask = useCallback(() => new Promise((resolve) => { resolver.current = resolve; setCode(""); setError(""); setOpen(true); }), []);
  useEffect(() => setStepUpHandler(ask), [ask]);

  function finish(ok) { setOpen(false); setCode(""); const r = resolver.current; resolver.current = null; if (r) r(ok); }
  async function submit(event) {
    event.preventDefault();
    if (!/^\d{6}$/.test(code.trim())) { setError("Enter the 6-digit code from your authenticator app."); return; }
    setBusy(true); setError("");
    try {
      await api("/api/admin/step-up", { method: "POST", token: getAccessToken(), body: { code: code.trim() }, authRetry: false, clearOnUnauthorized: false });
      finish(true);
    } catch (e) {
      setError(e.status === 429 ? "Too many attempts. Wait a moment and try again." : "That code was not accepted. Wait for the next code and try again.");
    } finally { setBusy(false); }
  }
  if (!open) return null;
  return (
    <div role="dialog" aria-modal="true" aria-labelledby="stepup-title" data-testid="step-up-dialog"
      style={{ position: "fixed", inset: 0, zIndex: 2147483100, background: "rgba(15,23,42,.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <form onSubmit={submit} className="panel" style={{ background: "#fff", maxWidth: 420, width: "100%", padding: 20, borderRadius: 12 }}>
        <h2 id="stepup-title" className="text-lg font-bold text-ink">Confirm with your authenticator</h2>
        <p className="mt-1 text-sm text-slate-500">This action needs a fresh two-step code. Enter the current 6-digit code from your authenticator app.</p>
        <input autoFocus inputMode="numeric" autoComplete="one-time-code" name="step-up-code" aria-label="Authenticator code" maxLength={6}
          value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} className="mt-3 w-full rounded border px-3 py-2 text-lg tracking-widest" />
        {error ? <p role="alert" className="mt-2 text-sm text-red-700">{error}</p> : null}
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" className="button-muted" onClick={() => finish(false)} disabled={busy}>Cancel</button>
          <button type="submit" disabled={busy || code.length !== 6}>{busy ? "Checking…" : "Confirm"}</button>
        </div>
      </form>
    </div>
  );
}
