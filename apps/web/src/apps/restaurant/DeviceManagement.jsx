// Restaurant device dashboard: every row comes from the server for the signed-in restaurant; a failed request shows an error, never sample data.
import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api.js";
import { assignmentPayload, connectivityLabel, lastSeenText } from "./deviceModel.js";

export default function DeviceManagement({ apiOnline, token, restaurantId, canManage }) {
  const [state, setState] = useState({ loading: true, data: null, error: "" });
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({});
  const [message, setMessage] = useState({ ok: "", error: "" });
  const [version, setVersion] = useState(0);
  const [enrolment, setEnrolment] = useState(null);
  const base = `/api/restaurants/${restaurantId}/pos/devices`;

  useEffect(() => {
    if (!apiOnline || !token || !restaurantId) { setState({ loading: false, data: null, error: "" }); return undefined; }
    let live = true;
    api(`${base}/dashboard`, { token, skipDedupe: true })
      .then((data) => live && setState({ loading: false, data, error: "" }))
      .catch((e) => live && setState({ loading: false, data: null, error: e.message || "Could not load devices." }));
    return () => { live = false; };
  }, [apiOnline, token, restaurantId, base, version]);

  const startEdit = useCallback((d) => { setEditing(d.id); setForm({ locationId: d.locationId || "", stationName: d.stationName || "", assignedStaffId: d.assignedStaffId || "", assetTag: d.assetTag || "" }); setMessage({ ok: "", error: "" }); }, []);
  async function save(d) {
    try {
      await api(`${base}/${d.id}/assignment`, { method: "PATCH", token, body: assignmentPayload(form) });
      setMessage({ ok: `${d.name} updated.`, error: "" }); setEditing(null); setVersion((v) => v + 1);
    } catch (e) { setMessage({ ok: "", error: e.message || "Could not save." }); }
  }
  async function enrol(d) {
    try {
      const out = await api(`${base}/${d.id}/enrolment-code`, { method: "POST", token, body: {} });
      setEnrolment({ name: d.name, code: out.code, expiresAt: out.expiresAt }); setMessage({ ok: "", error: "" });
    } catch (e) { setMessage({ ok: "", error: e.message || "Could not create a code." }); }
  }
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const data = state.data;

  return (
    <div className="mt-5" id="device-management" data-testid="device-management">
      <h4 className="font-semibold text-ink">Device management</h4>
      <p className="mt-1 text-sm text-slate-500">Registers, kitchen screens and kiosks for this restaurant. Connection is worked out by the server from each device's last check-in: online within 3 minutes, delayed until 5 minutes, offline after that.</p>
      {state.loading ? <p className="mt-3 text-sm text-slate-500">Loading...</p> : null}
      {state.error ? <div className="error-box mt-3" role="alert">{state.error}</div> : null}
      {message.ok ? <p role="status" className="mt-3 text-sm text-emerald-700">{message.ok}</p> : null}
      {message.error ? <p role="alert" className="mt-3 text-sm text-red-700">{message.error}</p> : null}
      {data ? (
        <>
          <div className="mt-3 flex flex-wrap gap-2 text-sm" data-testid="device-summary">
            {["online", "stale", "offline", "never_seen"].map((k) => <span key={k} className="status-pill">{connectivityLabel(k)}: <strong>{data.summary?.[k] ?? 0}</strong></span>)}
          </div>
          {data.devices.length === 0 ? <p className="mt-3 text-sm text-slate-500">No devices are registered yet.</p> : (
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-sm"><thead><tr><th>Device</th><th>Asset tag</th><th>Station</th><th>App</th><th>OS</th><th>Battery</th><th>Printer</th><th>Connection</th><th>Last seen</th>{canManage ? <th /> : null}</tr></thead><tbody>
                {data.devices.map((d) => (
                  <tr key={d.id}>
                    <td>{d.name}</td><td>{d.assetTag || "—"}</td><td>{d.stationName || "—"}</td><td>{d.appVersion || "—"}</td>
                    <td>{[d.platform, d.osVersion].filter(Boolean).join(" ") || "—"}</td>
                    <td>{d.batteryPercent == null ? "—" : `${d.batteryPercent}%${d.batteryCharging ? " charging" : ""}`}</td>
                    <td>{d.printerStatus ? d.printerStatus.replace(/_/g, " ") : "—"}</td>
                    <td data-state={d.connectivity}>{connectivityLabel(d.connectivity)}</td>
                    <td>{lastSeenText(d.lastHeartbeatAt || d.lastSeenAt)}</td>
                    {canManage ? <td className="whitespace-nowrap"><button type="button" className="button-muted" onClick={() => startEdit(d)}>Assign</button> <button type="button" className="button-muted" onClick={() => enrol(d)}>Enrol</button></td> : null}
                  </tr>))}
              </tbody></table>
            </div>)}
          {enrolment ? (
            <div className="panel mt-3 text-sm" role="status" data-testid="enrolment-code">
              <p>Enter this code on {enrolment.name} within 15 minutes. It works once and will not be shown again.</p>
              <p className="mt-2 font-mono text-lg">{enrolment.code}</p>
              <button type="button" className="button-muted mt-2" onClick={() => setEnrolment(null)}>Hide</button>
            </div>) : null}
          {editing ? (
            <form className="panel mt-3 grid gap-3 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save(data.devices.find((x) => x.id === editing)); }}>
              <label className="text-sm font-semibold">Location ID<input value={form.locationId} onChange={set("locationId")} className="mt-1 block w-full rounded border px-2 py-2" /></label>
              <label className="text-sm font-semibold">Station<input value={form.stationName} onChange={set("stationName")} className="mt-1 block w-full rounded border px-2 py-2" /></label>
              <label className="text-sm font-semibold">Employee ID<input value={form.assignedStaffId} onChange={set("assignedStaffId")} className="mt-1 block w-full rounded border px-2 py-2" /></label>
              <label className="text-sm font-semibold">Asset tag<input value={form.assetTag} onChange={set("assetTag")} className="mt-1 block w-full rounded border px-2 py-2" /></label>
              <div className="md:col-span-2"><button type="submit">Save</button> <button type="button" className="button-muted" onClick={() => setEditing(null)}>Cancel</button></div>
            </form>) : null}
        </>) : null}
    </div>
  );
}
