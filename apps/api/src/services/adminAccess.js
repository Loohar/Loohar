// Least-privilege access for platform administrators.
//
// Every /api/admin route is mapped here to one named permission, and a route with no mapping is
// refused, so a new route cannot be reachable by accident. Sensitive actions additionally need a
// recent two-step verification (step-up), and the most dangerous ones need a second, different
// administrator to approve the exact action first. All of this is enforced on the server.
import crypto from "node:crypto";
import { prisma } from "../config/prisma.js";

export const ADMIN_ROLES = ["PLATFORM_OWNER", "PLATFORM_ADMIN", "TECHNICAL_SUPPORT", "SECURITY_ADMIN", "FINANCIAL_OPERATIONS", "DEVICE_ADMIN", "ONBOARDING", "AUDITOR"];

export const PERMISSIONS = [
  "tenants.read", "tenants.manage", "tenants.suspend", "tenants.delete", "onboarding.manage",
  "support.open", "security.manage", "finance.read", "finance.correct", "exports.sensitive",
  "devices.read", "devices.manage", "audit.read", "admin.read", "admin.manage"
];
const without = (...removed) => PERMISSIONS.filter((permission) => !removed.includes(permission));

export const ROLE_PERMISSIONS = {
  PLATFORM_OWNER: [...PERMISSIONS],
  PLATFORM_ADMIN: without("admin.manage", "security.manage", "finance.correct", "exports.sensitive", "tenants.delete"),
  TECHNICAL_SUPPORT: ["tenants.read", "support.open", "devices.read", "audit.read"],
  SECURITY_ADMIN: ["tenants.read", "security.manage", "audit.read", "admin.read"],
  FINANCIAL_OPERATIONS: ["tenants.read", "finance.read", "finance.correct", "exports.sensitive"],
  DEVICE_ADMIN: ["tenants.read", "devices.read", "devices.manage"],
  ONBOARDING: ["tenants.read", "onboarding.manage"],
  AUDITOR: ["tenants.read", "finance.read", "devices.read", "audit.read", "admin.read"]
};

// A SUPER_ADMIN account created before roles existed has no adminRole and keeps full access, so the
// rollout cannot lock anyone out. The owner is expected to assign real roles.
export function effectiveAdminRole(user) {
  return user?.adminRole || "PLATFORM_OWNER";
}
export function permissionsFor(role) {
  return ROLE_PERMISSIONS[role] || [];
}

export const STEP_UP_WINDOW_MS = Number(process.env.ADMIN_STEP_UP_MINUTES || 10) * 60_000;
export const APPROVAL_TTL_MS = 24 * 3600_000;

const T = "(?:restaurants|businesses|tenants)";
const rule = (method, pattern, permission, extra = {}) => ({ method, pattern: new RegExp(`^${pattern}/?$`), permission, ...extra });

// First match wins. `stepUp` and `approval` may be functions of the request.
export const ROUTE_POLICY = [
  rule("POST", "/step-up", null),
  rule("GET", "/me/permissions", null),
  rule("GET", "/(?:restaurants|businesses|tenants)", "tenants.read"),
  rule("GET", "/dashboard-summary", "tenants.read"),
  rule("GET", "/orders", "tenants.read"),
  rule("GET", "/analytics", "tenants.read"),
  rule("GET", "/subscriptions", "tenants.read"),
  rule("GET", "/tax-status", "tenants.read"),
  rule("GET", `/${T}/[^/]+`, "tenants.read"),
  rule("GET", `/${T}/[^/]+/users`, "tenants.read"),
  rule("GET", `/${T}/[^/]+/(?:website|domain|indexing|purpose-history)`, "tenants.read"),
  rule("GET", `/${T}/[^/]+/audit`, "audit.read"),
  rule("GET", "/audit-logs", "audit.read"),
  rule("GET", "/registrations", "onboarding.manage"),
  rule("POST", `/${T}`, "onboarding.manage"),
  rule("PATCH", `/restaurants/[^/]+/purpose`, "tenants.manage", { stepUp: (req) => req.body?.purpose === "LIVE" || req.body?.searchIndexingAuthorized === true }),
  rule("PATCH", `/${T}/[^/]+`, "tenants.manage"),
  rule("PATCH", `/${T}/[^/]+/(?:website|domain|plan|subscription)`, "tenants.manage"),
  rule("PATCH", "/businesses/[^/]+/subscription", "tenants.manage"),
  rule("POST", `/${T}/[^/]+/domain/verify`, "tenants.manage"),
  rule("POST", `/${T}/[^/]+/activate`, "tenants.manage"),
  rule("POST", `/${T}/[^/]+/suspend`, "tenants.suspend", { stepUp: true }),
  rule("PATCH", `/${T}/[^/]+/status`, "tenants.suspend", { stepUp: true, approval: (req) => (req.body?.status === "DELETED" ? { action: "restaurant.delete", permission: "tenants.delete" } : null) }),
  rule("DELETE", `/${T}/[^/]+`, "tenants.delete", { stepUp: true, approval: () => ({ action: "restaurant.delete", permission: "tenants.delete" }) }),
  rule("POST", `/${T}/[^/]+/(?:support-sessions|impersonate)`, "support.open", { stepUp: () => process.env.ADMIN_SUPPORT_STEP_UP === "true" }),
  rule("GET", "/devices", "devices.read"),
  rule("POST", "/devices/[^/]+/revoke", "devices.manage", { stepUp: true }),
  rule("POST", "/devices/[^/]+/reactivate", "devices.manage", { stepUp: true }),
  // Remote commands: allowlisted types only. Destructive types additionally need a second, different administrator to approve
  // the command record itself (see deviceCommandService), and every decision needs fresh step-up.
  rule("GET", "/devices/[^/]+/commands", "devices.read"),
  rule("POST", "/devices/[^/]+/commands", "devices.manage", { stepUp: true }),
  rule("POST", "/device-commands/[^/]+/(?:approve|reject)", "devices.manage", { stepUp: true }),
  rule("GET", "/support-sessions", "audit.read"),
  rule("POST", "/support-sessions/[^/]+/end", "support.open"),
  rule("POST", "/users/[^/]+/(?:mfa/reset|reset-password)", "security.manage", { stepUp: true }),
  rule("PATCH", "/users/[^/]+/status", "security.manage", { stepUp: true }),
  rule("GET", "/financials/(?:overview|restaurants/[^/]+/(?:report|transactions))", "finance.read"),
  rule("GET", "/financials/restaurants/[^/]+/transactions/export", "exports.sensitive", { stepUp: true }),
  rule("GET", "/admins", "admin.read"),
  rule("POST", "/admins", "admin.manage", { stepUp: true, approval: () => ({ action: "admin.create", permission: "admin.manage" }) }),
  rule("PATCH", "/admins/[^/]+/role", "admin.manage", { stepUp: true, approval: () => ({ action: "admin.role.change", permission: "admin.manage" }) }),
  rule("GET", "/approvals", "admin.read"),
  rule("POST", "/approvals", null),
  rule("POST", "/approvals/[^/]+/(?:approve|reject)", null)
];

export function matchPolicy(method, path) {
  return ROUTE_POLICY.find((entry) => entry.method === method && entry.pattern.test(path)) || null;
}

function deny(res, status, code, message) {
  return res.status(status).json({ error: message, code });
}
const resolve = (value, req) => (typeof value === "function" ? value(req) : value);

export function stepUpIsFresh(req, at = Date.now()) {
  const at0 = req.user?.sessionMfaVerifiedAt ? new Date(req.user.sessionMfaVerifiedAt).getTime() : 0;
  return at0 > 0 && at - at0 <= STEP_UP_WINDOW_MS;
}

export function detailHash(detail) {
  const stable = JSON.stringify(detail ?? {}, Object.keys(detail ?? {}).sort());
  return crypto.createHash("sha256").update(stable).digest("hex");
}

// Router-level guard: deny by default.
export async function enforceAdminPolicy(req, res, next) {
  try {
    const admin = await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, adminRole: true, status: true } });
    if (!admin || admin.status !== "ACTIVE") return deny(res, 403, "ADMIN_INACTIVE", "This administrator account is not active.");
    req.adminRole = effectiveAdminRole(admin);
    req.adminPermissions = permissionsFor(req.adminRole);
    const policy = matchPolicy(req.method, req.path);
    if (!policy) return deny(res, 403, "ADMIN_ROUTE_UNMAPPED", "This administrative action has no permission policy and is refused.");
    if (policy.permission && !req.adminPermissions.includes(policy.permission)) {
      return deny(res, 403, "ADMIN_PERMISSION_DENIED", `Your administrator role (${req.adminRole}) does not allow this action.`);
    }
    if (resolve(policy.stepUp, req) && !stepUpIsFresh(req)) {
      return deny(res, 403, "ADMIN_STEP_UP_REQUIRED", "Confirm with your authenticator code to continue (POST /api/admin/step-up).");
    }
    const approval = resolve(policy.approval, req);
    if (approval) {
      if (!req.adminPermissions.includes(approval.permission)) return deny(res, 403, "ADMIN_PERMISSION_DENIED", "Your administrator role does not allow this action.");
      const targetId = req.path.split("/")[2] || "new";
      const detail = approval.action === "restaurant.delete" ? {} : approval.action === "admin.role.change" ? { role: req.body?.role } : { email: String(req.body?.email || "").toLowerCase(), role: req.body?.role };
      const approvalId = req.body?.approvalId || req.headers["x-loohar-approval-id"];
      const ok = approvalId && await consumeApproval({ approvalId: String(approvalId), action: approval.action, targetId, detail, userId: req.user.id });
      if (!ok) return deny(res, 403, "ADMIN_APPROVAL_REQUIRED", "A second administrator must approve this exact action first (POST /api/admin/approvals).");
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

export async function consumeApproval({ approvalId, action, targetId, detail, userId }) {
  const row = await prisma.adminApproval.findUnique({ where: { id: approvalId } });
  if (!row || row.status !== "APPROVED" || row.usedAt || row.action !== action || row.targetId !== targetId || row.requestedByUserId !== userId) return false;
  if (new Date(row.expiresAt).getTime() <= Date.now() || row.detailHash !== detailHash(detail)) return false;
  const taken = await prisma.adminApproval.updateMany({ where: { id: row.id, usedAt: null, status: "APPROVED" }, data: { usedAt: new Date() } });
  return taken.count === 1;
}

export const APPROVAL_ACTIONS = {
  "restaurant.delete": { permission: "tenants.delete" },
  "admin.create": { permission: "admin.manage" },
  "admin.role.change": { permission: "admin.manage" }
};
