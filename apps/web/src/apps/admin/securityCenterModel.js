// Pure helpers for the Super Admin Security Center (approvals, device fleet, audit). No network, no React: unit tested.
export const APPROVAL_ACTIONS = {
  "restaurant.delete": { label: "Delete a restaurant", permission: "tenants.delete", needsDetail: false },
  "admin.create": { label: "Create an administrator", permission: "admin.manage", needsDetail: true },
  "admin.role.change": { label: "Change an administrator's role", permission: "admin.manage", needsDetail: true }
};
export const ADMIN_ROLES = ["PLATFORM_OWNER", "PLATFORM_ADMIN", "TECHNICAL_SUPPORT", "SECURITY_ADMIN", "FINANCIAL_OPERATIONS", "DEVICE_ADMIN", "ONBOARDING", "AUDITOR"];
export const CONNECTIONS = ["online", "stale", "offline", "never_seen", "inactive"];

// The server enforces all of this again; the screen only avoids offering what it will refuse.
export function canRequest(action, permissions = []) {
  return Boolean(APPROVAL_ACTIONS[action]) && permissions.includes(APPROVAL_ACTIONS[action].permission);
}
export function decisionState({ approval, userId, permissions = [], now = Date.now() }) {
  if (!approval || approval.status !== "PENDING") return { allowed: false, reason: `Already ${String(approval?.status || "decided").toLowerCase()}` };
  if (new Date(approval.expiresAt).getTime() <= now) return { allowed: false, reason: "Expired" };
  if (approval.requestedByUserId === userId) return { allowed: false, reason: "You cannot approve your own request" };
  const needed = APPROVAL_ACTIONS[approval.action]?.permission;
  if (!needed || !permissions.includes(needed)) return { allowed: false, reason: "Your role cannot decide this request" };
  return { allowed: true, reason: "" };
}
export function buildApprovalRequest({ action, targetId, reason, role, email, name }) {
  const why = String(reason || "").trim();
  if (!APPROVAL_ACTIONS[action]) return { error: "Choose an action." };
  if (!String(targetId || "").trim()) return { error: "Enter the target (restaurant id, administrator id or e-mail)." };
  if (why.length < 10 || why.length > 500) return { error: "Give a reason of 10 to 500 characters." };
  let detail;
  if (action === "admin.role.change") { if (!ADMIN_ROLES.includes(role)) return { error: "Choose the new role." }; detail = { role }; }
  if (action === "admin.create") { if (!ADMIN_ROLES.includes(role) || !email || !name) return { error: "Enter name, e-mail and role." }; detail = { role, email: String(email).trim().toLowerCase(), name: String(name).trim() }; }
  return { body: { action, targetId: String(targetId).trim(), reason: why, ...(detail ? { detail } : {}) } };
}
export function filterDevices(devices = [], { connection = "", status = "", query = "" } = {}) {
  const q = String(query).trim().toLowerCase();
  return devices.filter((d) => (!connection || d.connection === connection) && (!status || d.status === status)
    && (!q || [d.name, d.assetTag, d.platform, d.appVersion, d.restaurant?.name, d.restaurant?.slug].some((v) => String(v || "").toLowerCase().includes(q))));
}
export function filterAudit(logs = [], { query = "", action = "" } = {}) {
  const q = String(query).trim().toLowerCase();
  return logs.filter((l) => (!action || l.action === action)
    && (!q || [l.action, l.entityType, l.actor?.name, l.actor?.role, l.restaurant?.name, l.restaurant?.slug].some((v) => String(v || "").toLowerCase().includes(q))));
}
export const distinctActions = (logs = []) => [...new Set(logs.map((l) => l.action))].sort();
export function validRevokeReason(reason) { const r = String(reason || "").trim(); return r.length >= 10 && r.length <= 300; }
export const minutesAgo = (value, now = Date.now()) => (value ? Math.max(0, Math.round((now - new Date(value).getTime()) / 60000)) : null);
