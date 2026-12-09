// End of day, for a manager or owner on the register. Every figure and every refusal comes from the
// server; this screen only asks, shows what came back, and asks again to confirm. A closed day is final.
import { useState } from "react";
import { PosScreenHeader } from "./PosWorkflowScreens.jsx";
import { canCloseBusinessDay, closeBody, isBusinessDateText, money, previousBusinessDate, summarizeDay } from "./dayClose.js";

export default function DayCloseScreen({ role, locationId = null, loadPreview, closeDay, onBack }) {
  const [date, setDate] = useState(() => previousBusinessDate());
  const [summary, setSummary] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [note, setNote] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  if (!canCloseBusinessDay(role)) {
    return (
      <section className="pos-workflow-screen">
        <PosScreenHeader eyebrow="Manager" title="End of day" onBack={onBack} />
        <div className="pos-alert" role="alert" data-testid="day-close-denied">Only a manager or owner can close a business day.</div>
      </section>
    );
  }

  function reset() {
    setSummary(null); setConfirming(false); setNote(""); setAcknowledged(false); setError(""); setDone("");
  }

  async function review(event) {
    event.preventDefault();
    reset();
    if (!isBusinessDateText(date)) { setError("Choose the business date to close."); return; }
    setBusy(true);
    try {
      setSummary(summarizeDay(await loadPreview(date, locationId)));
    } catch (failure) {
      setError(failure?.message || "The day could not be loaded.");
    } finally {
      setBusy(false);
    }
  }

  async function confirmClose() {
    setBusy(true);
    setError("");
    try {
      const result = await closeDay(date, closeBody({ locationId, discrepancyCents: summary.discrepancyCents, note, acknowledged }));
      setDone(result?.replayed ? `${date} was already closed.` : `${date} is closed. Its totals are now frozen.`);
      setSummary((current) => ({ ...current, closed: true, canTryClose: false }));
      setConfirming(false);
    } catch (failure) {
      // The server's own sentence, for example that the day has not ended or a drawer is still open.
      setError(failure?.message || "The day was not closed.");
      setConfirming(false);
    } finally {
      setBusy(false);
    }
  }

  const differs = Boolean(summary && summary.discrepancyCents !== 0);
  const needsNote = differs && (!acknowledged || note.trim().length < 3);
  return (
    <section className="pos-workflow-screen" data-testid="day-close">
      <PosScreenHeader eyebrow="Manager" title="End of day" detail="Review the day's totals, then close it. A closed day is never reopened." onBack={onBack} />
      <form className="pos-reader-settings pos-refund-form" onSubmit={review} aria-label="Choose business day">
        <label><span>Business date</span>
          <input type="date" value={date} onChange={(event) => { setDate(event.target.value); reset(); }} aria-label="Business date" data-testid="day-close-date" required />
        </label>
        <div className="pos-workflow-actions"><button className="button-primary" type="submit" disabled={busy} data-testid="day-close-review">{busy && !summary ? "Loading..." : "Review day"}</button></div>
      </form>
      {error ? <div className="pos-alert" role="alert" data-testid="day-close-error">{error}</div> : null}
      {done ? <div className="success-box" role="status" data-testid="day-close-done">{done}</div> : null}
      {summary ? (
        <div className="pos-reader-settings pos-refund-form" data-testid="day-close-summary">
          <strong>{date}{summary.closed ? " (closed)" : ""}</strong>
          <dl>{summary.rows.map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd className="text-right font-semibold">{value}</dd></div>)}</dl>
          {summary.blockers.length ? (
            <div className="pos-alert" role="alert" data-testid="day-close-blockers">
              <strong>Not ready to close</strong>
              <ul>{summary.blockers.map((b) => <li key={b.code}>{b.label}: {b.count}</li>)}</ul>
            </div>
          ) : null}
          {differs ? (
            <div className="pos-alert" role="alert" data-testid="day-close-discrepancy">
              <strong>Unreconciled: {money(summary.discrepancyCents)}</strong>
              {summary.unledgeredRefundCount ? <span> {summary.unledgeredRefundCount} refund(s) are not in the correction ledger.</span> : null}
              <span> An owner must acknowledge and explain this before the day can close.</span>
            </div>
          ) : null}
          {!summary.closed && differs ? (
            <>
              <label><span>Explanation</span><input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} aria-label="Explanation for the difference" data-testid="day-close-note" /></label>
              <label className="checkbox-row"><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} data-testid="day-close-ack" /><span>I have reviewed this difference</span></label>
            </>
          ) : null}
          {summary.canTryClose && !confirming ? (
            <div className="pos-workflow-actions"><button className="button-danger" type="button" disabled={busy || needsNote} onClick={() => setConfirming(true)} data-testid="day-close-start">Close this day</button></div>
          ) : null}
          {confirming ? (
            <div className="pos-workflow-actions" data-testid="day-close-confirm">
              <span>Close {date}? This cannot be undone.</span>
              <button className="button-danger" type="button" disabled={busy} onClick={confirmClose} data-testid="day-close-confirm-yes">{busy ? "Closing..." : "Yes, close the day"}</button>
              <button className="button-muted" type="button" disabled={busy} onClick={() => setConfirming(false)} data-testid="day-close-confirm-no">Cancel</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
