// The table and the kitchen instructions of one open check. Only what changes is sent to the kitchen.
// Removing an item or cancelling the order is a void and uses the void controls.
import { useState } from "react";

export default function OpenCheckPanel({ order, onSaveTable, onSaveInstructions, onClose }) {
  const [table, setTable] = useState(order.tableNumber || "");
  const [notes, setNotes] = useState(() => Object.fromEntries((order.items || []).map((item) => [item.id, item.optionsJson?.specialInstructions || ""])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");

  async function run(action, message) {
    setBusy(true);
    setError("");
    setSaved("");
    const failure = await action();
    setBusy(false);
    if (failure) setError(failure);
    else setSaved(message);
  }

  return (
    <div className="pos-reader-settings pos-refund-form" role="group" aria-label={`Change order ${order.orderNumber}`} data-testid="check-panel">
      <div>
        <strong>Order {order.orderNumber}</strong>
        <span>Changes are sent to the kitchen. To remove an item, void the order.</span>
      </div>
      {order.type === "DINE_IN" ? (
        <>
          <label><span>Table</span><input value={table} maxLength={40} onChange={(event) => setTable(event.target.value)} aria-label="Table number" data-testid="check-table" /></label>
          <button className="button-muted" type="button" data-testid="check-table-save" disabled={busy || !table.trim() || table.trim() === (order.tableNumber || "")} onClick={() => run(() => onSaveTable(order, table.trim()), "Table saved.")}>Save table</button>
        </>
      ) : null}
      {(order.items || []).map((item) => (
        <div key={item.id}>
          <label><span>{item.quantity} × {item.name}</span><input value={notes[item.id] ?? ""} maxLength={500} placeholder="Kitchen instructions" aria-label={`Kitchen instructions for ${item.name}`} onChange={(event) => setNotes((current) => ({ ...current, [item.id]: event.target.value }))} /></label>
          {(notes[item.id] ?? "").trim() !== (item.optionsJson?.specialInstructions || "") ? <button className="button-muted" type="button" disabled={busy} onClick={() => run(() => onSaveInstructions(order, item, notes[item.id].trim()), `The kitchen was told about ${item.name}.`)}>Send change to kitchen</button> : null}
        </div>
      ))}
      {error ? <div className="pos-alert" role="alert">{error}</div> : null}
      {saved ? <div className="success-box" role="status">{saved}</div> : null}
      <div className="pos-workflow-actions">
        <button className="button-muted" type="button" onClick={onClose} disabled={busy}>Close</button>
      </div>
    </div>
  );
}
