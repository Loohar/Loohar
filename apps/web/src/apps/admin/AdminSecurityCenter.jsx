// Platform administrator: approvals, device fleet and audit history. Every row comes from the server; a failed request shows an error, never sample data.
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api.js";
import { getStoredSession } from "../../shared/auth.js";
import { ADMIN_ROLES, APPROVAL_ACTIONS, CONNECTIONS, buildApprovalRequest, canRequest, decisionState, distinctActions, filterAudit, filterDevices, minutesAgo, validRevokeReason } from "./securityCenterModel.js";

const label = (v) => String(v || "").toLowerCase().replace(/_/g, " ");
const when = (v) => (v ? new Date(v).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "—");
const TABS = [["approvals", "Approvals"], ["devices", "Device fleet"], ["audit", "Audit history"]];

function useLoad(path, token, version) {
  const [state, setState] = useState({ data: null, error: "", loading: true });
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true, error: "" }));
    api(path, { token, skipDedupe: true }).then((data) => live && setState({ data, error: "", loading: false }))
      .catch((e) => live && setState({ data: null, error: e.message || "Request failed", loading: false }));
    return () => { live = false; };
  }, [path, token, version]);
  return state;
}

function Approvals({ token, permissions, userId }) {
  const [version, setVersion] = useState(0);
  const [form, setForm] = useState({ action: "", targetId: "", reason: "", role: "", email: "", name: "" });
  const [message, setMessage] = useState({ ok: "", error: "" });
  const { data, error, loading } = useLoad("/api/admin/approvals", token, version);
  const rows = data?.approvals || [];
  const allowedActions = Object.keys(APPROVAL_ACTIONS).filter((a) => canRequest(a, permissions));
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function request(e) {
    e.preventDefault(); setMessage({ ok: "", error: "" });
    const built = buildApprovalRequest(form);
    if (built.error) { setMessage({ ok: "", error: built.error }); return; }
    try { await api("/api/admin/approvals", { method: "POST", token, body: built.body }); setMessage({ ok: "Request sent. A different administrator must approve it.", error: "" }); setVersion((v) => v + 1); }
    catch (err) { setMessage({ ok: "", error: err.message }); }
  }
  async function decide(row, decision) {
    setMessage({ ok: "", error: "" });
    try { await api(`/api/admin/approvals/${row.id}/${decision}`, { method: "POST", token, body: {} }); setMessage({ ok: `Request ${decision === "approve" ? "approved" : "rejected"}.`, error: "" }); setVersion((v) => v + 1); }
    catch (err) { setMessage({ ok: "", error: err.message }); }
  }
  return (
    <div className="space-y-4" data-testid="approvals-center">
      <p className="text-sm text-slate-500">Risky actions need a second administrator. Requests last 24 hours, can be used once, and only for the exact action approved.</p>
      {allowedActions.length > 0 ? (
        <form onSubmit={request} className="panel grid gap-3 md:grid-cols-2" aria-label="Request an approval">
          <label className="text-sm font-semibold">Action
            <select value={form.action} onChange={set("action")} className="mt-1 w-full rounded border px-2 py-2"><option value="">Choose…</option>{allowedActions.map((a) => <option key={a} value={a}>{APPROVAL_ACTIONS[a].label}</option>)}</select></label>
          <label className="text-sm font-semibold">Target (restaurant id, or administrator id)
            <input value={form.targetId} onChange={set("targetId")} className="mt-1 w-full rounded border px-2 py-2" /></label>
          {(form.action === "admin.role.change" || form.action === "admin.create") ? (
            <label className="text-sm font-semibold">Role
              <select value={form.role} onChange={set("role")} className="mt-1 w-full rounded border px-2 py-2"><option value="">Choose…</option>{ADMIN_ROLES.map((r) => <option key={r} value={r}>{label(r)}</option>)}</select></label>) : null}
          {form.action === "admin.create" ? (<>
            <label className="text-sm font-semibold">Name<input value={form.name} onChange={set("name")} className="mt-1 w-full rounded border px-2 py-2" /></label>
            <label className="text-sm font-semibold">E-mail<input type="email" value={form.email} onChange={set("email")} className="mt-1 w-full rounded border px-2 py-2" /></label></>) : null}
          <label className="text-sm font-semibold md:col-span-2">Reason (10 to 500 characters)
            <textarea value={form.reason} onChange={set("reason")} rows={2} className="mt-1 w-full rounded border px-2 py-2" /></label>
          <div className="md:col-span-2"><button type="submit">Request approval</button></div>
        </form>
      ) : <p className="panel text-sm text-slate-600">Your role cannot request approvals.</p>}
      {message.ok ? <p role="status" className="text-sm text-emerald-700">{message.ok}</p> : null}
      {message.error ? <p role="alert" className="text-sm text-red-700">{message.error}</p> : null}
      <div className="panel overflow-x-auto">
        {loading ? <p className="text-sm">Loading…</p> : error ? <p role="alert" className="text-sm text-red-700">{error}</p> : rows.length === 0 ? <p className="text-sm text-slate-500">No approval requests.</p> : (
          <table className="w-full text-left text-sm"><thead><tr><th>Action</th><th>Target</th><th>Reason</th><th>Status</th><th>Expires</th><th /></tr></thead><tbody>
            {rows.map((row) => { const state = decisionState({ approval: row, userId, permissions }); return (
              <tr key={row.id}><td>{APPROVAL_ACTIONS[row.action]?.label || row.action}</td><td className="font-mono text-xs">{String(row.targetId).slice(0, 12)}</td><td>{row.reason}</td><td>{label(row.status)}</td><td>{when(row.expiresAt)}</td>
                <td className="whitespace-nowrap">
                  <button type="button" disabled={!state.allowed} title={state.allowed ? "Approve (asks for your authenticator code)" : state.reason} onClick={() => decide(row, "approve")}>Approve</button>{" "}
                  <button type="button" className="button-muted" disabled={!state.allowed} title={state.allowed ? "Reject" : state.reason} onClick={() => decide(row, "reject")}>Reject</button>
                  {!state.allowed && row.status === "PENDING" ? <span className="ml-2 text-xs text-slate-500">{state.reason}</span> : null}
                </td></tr>); })}
          </tbody></table>)}
      </div>
    </div>
  );
}

function Devices({ token, permissions }) {
  const [version, setVersion] = useState(0);
  const [filters, setFilters] = useState({ connection: "", status: "", query: "" });
  const [revoking, setRevoking] = useState({ id: "", reason: "" });
  const [message, setMessage] = useState({ ok: "", error: "" });
  const { data, error, loading } = useLoad("/api/admin/devices", token, version);
  const devices = useMemo(() => filterDevices(data?.devices || [], filters), [data, filters]);
  const summary = data?.summary || {};
  const canRevoke = permissions.includes("devices.manage");
  async function revoke(device) {
    if (!validRevokeReason(revoking.reason)) { setMessage({ ok: "", error: "Give a reason of 10 to 300 characters." }); return; }
    try { await api(`/api/admin/devices/${device.id}/revoke`, { method: "POST", token, body: { reason: revoking.reason.trim() } }); setMessage({ ok: `${device.name} revoked. It must be registered again.`, error: "" }); setRevoking({ id: "", reason: "" }); setVersion((v) => v + 1); }
    catch (err) { setMessage({ ok: "", error: err.message }); }
  }
  return (
    <div className="space-y-4" data-testid="device-fleet">
      <p className="text-sm text-slate-500">Every registered POS, kitchen and kiosk device across restaurants. Connection comes from each device's last heartbeat: online within 3 minutes of the last check-in, delayed until 5 minutes, offline after that.</p>
      <div className="flex flex-wrap gap-2" aria-label="Connection summary">{CONNECTIONS.map((c) => <button key={c} type="button" className={filters.connection === c ? "" : "button-muted"} onClick={() => setFilters((f) => ({ ...f, connection: f.connection === c ? "" : c }))}>{label(c)}: {summary[c] || 0}</button>)}</div>
      <div className="panel flex flex-wrap items-end gap-3">
        <label className="text-sm font-semibold">Search<input placeholder="Search devices" value={filters.query} onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))} className="mt-1 block rounded border px-2 py-2" /></label>
        <label className="text-sm font-semibold">Status<select value={filters.status} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))} className="mt-1 block rounded border px-2 py-2"><option value="">All</option>{["PENDING", "ACTIVE", "SUSPENDED", "REVOKED"].map((s) => <option key={s} value={s}>{label(s)}</option>)}</select></label>
        <button type="button" className="button-muted" onClick={() => setVersion((v) => v + 1)}>Refresh</button>
      </div>
      {message.ok ? <p role="status" className="text-sm text-emerald-700">{message.ok}</p> : null}
      {message.error ? <p role="alert" className="text-sm text-red-700">{message.error}</p> : null}
      <div className="panel overflow-x-auto">
        {loading ? <p className="text-sm">Loading…</p> : error ? <p role="alert" className="text-sm text-red-700">{error}</p> : devices.length === 0 ? <p className="text-sm text-slate-500">No devices match.</p> : (
          <table className="w-full text-left text-sm"><thead><tr><th>Restaurant</th><th>Device</th><th>Asset tag</th><th>Platform</th><th>App</th><th>Status</th><th>Connection</th><th>Last heartbeat</th><th /></tr></thead><tbody>
            {devices.map((d) => { const ago = minutesAgo(d.lastHeartbeatAt); return (
              <tr key={d.id}><td>{d.restaurant?.name || "—"}</td><td>{d.name}</td><td>{d.assetTag || "—"}</td><td>{[d.platform, d.osVersion].filter(Boolean).join(" ") || "—"}</td><td>{d.appVersion || "—"}</td><td>{label(d.status)}</td><td>{label(d.connection)}</td><td>{d.lastHeartbeatAt ? `${ago} min ago` : "never"}</td>
                <td>{canRevoke && d.status !== "REVOKED" ? (revoking.id === d.id ? (
                  <span className="flex flex-wrap items-center gap-2"><input aria-label="Reason for revoking" placeholder="Reason (10+ characters)" value={revoking.reason} onChange={(e) => setRevoking({ id: d.id, reason: e.target.value })} className="rounded border px-2 py-1" />
                    <button type="button" onClick={() => revoke(d)}>Confirm revoke</button><button type="button" className="button-muted" onClick={() => setRevoking({ id: "", reason: "" })}>Cancel</button></span>
                ) : <button type="button" className="button-muted" onClick={() => setRevoking({ id: d.id, reason: "" })}>Revoke</button>) : null}</td></tr>); })}
          </tbody></table>)}
      </div>
    </div>
  );
}

function Audit({ token }) {
  const [filters, setFilters] = useState({ query: "", action: "" });
  const { data, error, loading } = useLoad("/api/admin/audit-logs", token, 0);
  const logs = data?.auditLogs || [];
  const shown = useMemo(() => filterAudit(logs, filters), [logs, filters]);
  const actions = useMemo(() => distinctActions(logs), [logs]);
  return (
    <div className="space-y-4" data-testid="audit-center">
      <p className="text-sm text-slate-500">The latest platform-wide events, with the administrator who did each one. Records are never edited or deleted.</p>
      <div className="panel flex flex-wrap items-end gap-3">
        <label className="text-sm font-semibold">Search<input placeholder="Search audit history" value={filters.query} onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))} className="mt-1 block rounded border px-2 py-2" /></label>
        <label className="text-sm font-semibold">Event<select value={filters.action} onChange={(e) => setFilters((f) => ({ ...f, action: e.target.value }))} className="mt-1 block rounded border px-2 py-2"><option value="">All events</option>{actions.map((a) => <option key={a} value={a}>{a}</option>)}</select></label>
        <span className="text-sm text-slate-500">{shown.length} of {logs.length} shown</span>
      </div>
      <div className="panel overflow-x-auto">
        {loading ? <p className="text-sm">Loading…</p> : error ? <p role="alert" className="text-sm text-red-700">{error}</p> : shown.length === 0 ? <p className="text-sm text-slate-500">No audit events match.</p> : (
          <table className="w-full text-left text-sm"><thead><tr><th>When</th><th>Event</th><th>Administrator</th><th>Restaurant</th><th>Record</th></tr></thead><tbody>
            {shown.map((l) => <tr key={l.id}><td>{when(l.createdAt)}</td><td className="font-mono text-xs">{l.action}</td><td>{l.actor ? `${l.actor.name} (${label(l.actor.role)})` : "System"}</td><td>{l.restaurant?.name || "—"}</td><td>{l.entityType}</td></tr>)}
          </tbody></table>)}
      </div>
    </div>
  );
}

export default function AdminSecurityCenter({ token, initialTab = "approvals" }) {
  const [tab, setTab] = useState(TABS.some(([id]) => id === initialTab) ? initialTab : "approvals");
  const [permissions, setPermissions] = useState([]);
  const [role, setRole] = useState("");
  const userId = useMemo(() => getStoredSession().user?.id || "", []);
  const load = useCallback(async () => { try { const me = await api("/api/admin/me/permissions", { token, skipDedupe: true }); setPermissions(me.permissions || []); setRole(me.role || ""); } catch { setPermissions([]); } }, [token]);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="space-y-5" data-testid="security-center">
      <div>
        <p className="text-xs font-bold uppercase tracking-wide text-mint">Super Admin</p>
        <h2 className="mt-1 text-2xl font-bold text-ink">Security Center</h2>
        <p className="mt-1 text-sm text-slate-500">Signed in as {label(role) || "administrator"}. Actions here are checked again by the server and recorded in the audit history.</p>
      </div>
      <div role="tablist" className="flex flex-wrap gap-2">{TABS.map(([id, text]) => <button key={id} role="tab" aria-selected={tab === id} type="button" className={tab === id ? "" : "button-muted"} onClick={() => { setTab(id); window.history.replaceState(null, "", `/admin/security/${id}`); }}>{text}</button>)}</div>
      {tab === "approvals" ? <Approvals token={token} permissions={permissions} userId={userId} /> : null}
      {tab === "devices" ? <Devices token={token} permissions={permissions} /> : null}
      {tab === "audit" ? <Audit token={token} /> : null}
    </div>
  );
}
