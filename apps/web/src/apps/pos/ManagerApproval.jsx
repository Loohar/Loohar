// A manager authorizes one cash void or refund on the cashier's own screen. The PIN stays in this form's
// state, is sent once and cleared; nothing here stores or logs it, and the cashier stays signed in.
import { useEffect, useState } from "react";

export default function ManagerApproval({ request, loadApprovers, onApprove, onCancel }) {
  const [approvers, setApprovers] = useState(null);
  const [staffId, setStaffId] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    loadApprovers().then(setApprovers).catch((failure) => setError(failure?.message || "Managers could not be loaded."));
  }, []);

  async function submit(event) {
    event.preventDefault();
    const entered = pin;
    setPin("");
    setBusy(true);
    setError("");
    const failure = await onApprove({ staffId, pin: entered });
    if (failure) {
      setBusy(false);
      setError(failure);
    }
  }

  const rows = [
    ["Order", request.orderNumber], ["Operation", request.operation], ["Amount", request.amount],
    ["Original payment", request.paymentMethod], ["Requested by", request.employee], ["Reason", request.reason]
  ];
  return (
    <form className="pos-reader-settings pos-refund-form" onSubmit={submit} aria-label="Manager authorization" data-testid="manager-approval">
      <strong>Manager authorization</strong>
      <dl>{rows.map(([label, value]) => <div key={label} className="flex justify-between gap-3"><dt>{label}</dt><dd className="text-right font-semibold" data-testid={`approval-${label.toLowerCase().replaceAll(" ", "-")}`}>{value}</dd></div>)}</dl>
      <label><span>Manager</span>
        <select value={staffId} onChange={(event) => setStaffId(event.target.value)} aria-label="Authorizing manager" data-testid="approval-manager" required>
          <option value="">Choose a manager</option>
          {(approvers || []).map((entry) => <option key={entry.staffId} value={entry.staffId}>{entry.name}</option>)}
        </select>
      </label>
      {approvers && !approvers.length ? <small>No manager with a register PIN can authorize here.</small> : null}
      <label><span>Manager PIN</span>
        <input type="password" inputMode="numeric" autoComplete="off" maxLength={8} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, ""))} aria-label="Manager PIN" data-testid="approval-pin" />
      </label>
      {error ? <div className="pos-alert" role="alert">{error}</div> : null}
      <div className="pos-workflow-actions">
        <button className="button-primary" type="submit" disabled={busy || !staffId || pin.length < 6} data-testid="approval-approve">{busy ? "Checking..." : "Approve"}</button>
        <button className="button-muted" type="button" onClick={onCancel} data-testid="approval-cancel">Cancel</button>
      </div>
    </form>
  );
}
