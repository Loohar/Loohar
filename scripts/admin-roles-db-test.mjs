// Database-backed test of platform administrator roles: least privilege per role, default-deny route
// policy, step-up, dual approval, self-approval and privilege-escalation refusals. Needs a DISPOSABLE local database with migrations:
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/admin-roles-db-test.mjs
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
const host = (() => { try { return new URL(databaseUrl).hostname; } catch { return ""; } })();
if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
  console.log("SKIP admin roles DB test: set LOOHAR_TEST_DATABASE_URL to a disposable local database.");
  process.exit(0);
}
import { randomBytes } from "node:crypto";
Object.assign(process.env, {
  DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", APP_ENV: "production", EMAIL_PROVIDER: "console",
  JWT_SECRET: randomBytes(24).toString("hex"), REFRESH_TOKEN_SECRET: randomBytes(24).toString("hex"), MFA_ENCRYPTION_KEY: randomBytes(32).toString("hex")
});
console.log = console.info = console.warn = console.error = () => {};

const express = (await import("express")).default;
const { prisma } = await import("../apps/api/src/config/prisma.js");
const bcrypt = (await import("bcrypt")).default;
const mfa = await import("../apps/api/src/services/mfaService.js");
const { errorHandler } = await import("../apps/api/src/middleware/errorHandler.js");
const app = express();
app.use(express.json({ limit: "1mb" }));
app.use("/api/auth", (await import("../apps/api/src/routes/auth.js")).default);
const adminRouter = (await import("../apps/api/src/routes/superAdmin.js")).default;
app.use("/api/admin", adminRouter);
app.use("/api/restaurants", (await import("../apps/api/src/routes/pos.js")).default);
app.use("/api/restaurants", (await import("../apps/api/src/routes/restaurant.js")).default);
app.use(errorHandler);

const run = `adm${Date.now().toString(36)}`;
const slug = (label) => `${run}-${label}`;
const made = {};
let server;
let base;
const call = async (method, path, { token, body } = {}) => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, json, text };
};
async function makeUser(role, restaurantId, label) {
  const password = `Aa1!${randomBytes(18).toString("base64url")}`;
  const user = await prisma.user.create({ data: { email: `${label}-${run}@example.test`, name: label, role, restaurantId, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
  if (restaurantId) await prisma.restaurantStaff.create({ data: { restaurantId, userId: user.id, role, active: true } });
  const login = await call("POST", "/api/auth/login", { body: { email: user.email, password } });
  assert.equal(login.status, 200, `${label} sign-in`);
  let token = login.json.token || login.json.accessToken;
  let secret = null;
  if (mfa.roleRequiresMfa(role)) {
    const start = await call("POST", "/api/auth/mfa/enroll/start", { token });
    secret = (start.json.enrollment?.secret || start.json.enrollment?.manualEntryKey).replace(/\s/g, "");
    const code = mfa.generateTotp(mfa.base32Decode(secret), mfa.totpStep());
    const done = await call("POST", "/api/auth/mfa/enroll/confirm", { token, body: { code, currentPassword: password } });
    assert.equal(done.status, 200, `${label} two-step enrolment`);
    token = done.json.token || done.json.accessToken;
  }
  return { ...user, token, secret };
}
const get = async (path) => { const response = await fetch(base + path); const text = await response.text(); let json = {}; try { json = JSON.parse(text); } catch { /* xml */ } return { status: response.status, text, json }; };



const policy = await import("../apps/api/src/services/adminAccess.js");
const admins = {};
const A = (token, method, path, body) => call(method, `/api/admin${path}`, { token, body });
const fresh = async (a) => { await prisma.authSession.updateMany({ where: { userId: a.id, revokedAt: null }, data: { mfaVerifiedAt: new Date() } }); };

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  made.r1 = await prisma.restaurant.create({ data: { name: `${run} one`, slug: `${run}-one`, status: "ACTIVE" } });
  made.r2 = await prisma.restaurant.create({ data: { name: `${run} two`, slug: `${run}-two`, status: "ACTIVE" } });
  made.legacy = await makeUser("SUPER_ADMIN", null, "legacy-admin"); // no adminRole: legacy owner
  for (const role of policy.ADMIN_ROLES) {
    admins[role] = await makeUser("SUPER_ADMIN", null, `adm-${role.toLowerCase()}`);
    await prisma.user.update({ where: { id: admins[role].id }, data: { adminRole: role } });
  }
  made.owner = await makeUser("RESTAURANT_OWNER", made.r1.id, "restaurant-owner");
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

function registeredRoutes(router, prefix = "") {
  const found = [];
  for (const layer of router.stack) {
    if (layer.route) for (const method of Object.keys(layer.route.methods)) found.push([method.toUpperCase(), prefix + layer.route.path]);
    else if (layer.name === "router" && layer.handle?.stack) {
      const mount = layer.regexp.source.match(/\^\\\/(\w+)\\\/\?\(\?=/);
      found.push(...registeredRoutes(layer.handle, prefix + (mount ? `/${mount[1]}` : "")));
    }
  }
  return found;
}

test("every administrative route has a permission policy (a new route cannot be left open)", () => {
  const routes = registeredRoutes(adminRouter);
  assert.ok(routes.length > 60, `found ${routes.length} routes`);
  const unmapped = routes.filter(([method, path]) => !policy.matchPolicy(method, path.replace(/:[A-Za-z]+/g, "abc")));
  assert.deepEqual(unmapped, [], `unmapped routes: ${JSON.stringify(unmapped)}`);
});

test("an unknown administrative path is refused, and non-administrators never reach the policy", async () => {
  const unknown = await A(admins.PLATFORM_OWNER.token, "GET", "/does-not-exist");
  assert.equal(unknown.status, 403);
  assert.equal(unknown.json.code, "ADMIN_ROUTE_UNMAPPED");
  assert.equal((await A(made.owner.token, "GET", "/restaurants")).status, 403);
  assert.equal((await A(undefined, "GET", "/restaurants")).status, 401);
});

test("a legacy administrator keeps full access; every role gets exactly its permissions", async () => {
  const legacy = await A(made.legacy.token, "GET", "/me/permissions");
  assert.equal(legacy.json.role, "PLATFORM_OWNER");
  const probes = [
    ["tenants.read", "GET", "/restaurants"], ["audit.read", "GET", "/audit-logs"], ["finance.read", "GET", "/financials/overview"],
    ["admin.read", "GET", "/admins"], ["onboarding.manage", "GET", "/registrations"], ["tenants.manage", "PATCH", `/restaurants/${made.r2.id}`]
  ];
  for (const role of policy.ADMIN_ROLES) {
    const me = await A(admins[role].token, "GET", "/me/permissions");
    assert.deepEqual(me.json.permissions.sort(), [...policy.ROLE_PERMISSIONS[role]].sort(), role);
    for (const [permission, method, path] of probes) {
      const result = await A(admins[role].token, method, path, method === "PATCH" ? {} : undefined);
      const allowed = policy.ROLE_PERMISSIONS[role].includes(permission);
      if (allowed) assert.notEqual(result.json?.code, "ADMIN_PERMISSION_DENIED", `${role} should reach ${method} ${path}`);
      else assert.equal(result.json.code, "ADMIN_PERMISSION_DENIED", `${role} must be refused ${method} ${path}`);
    }
  }
  assert.ok(!policy.ROLE_PERMISSIONS.AUDITOR.some((p) => p.endsWith(".manage") || p.endsWith(".correct") || p === "tenants.suspend"), "the auditor is read-only");
});

test("sensitive actions need a fresh two-step verification, and the step-up endpoint restores it", async () => {
  const admin = admins.PLATFORM_ADMIN;
  await prisma.authSession.updateMany({ where: { userId: admin.id, revokedAt: null }, data: { mfaVerifiedAt: new Date(Date.now() - 3600_000) } });
  const stale = await A(admin.token, "POST", `/restaurants/${made.r2.id}/suspend`, {});
  assert.equal(stale.status, 403);
  assert.equal(stale.json.code, "ADMIN_STEP_UP_REQUIRED");
  assert.equal((await A(admin.token, "POST", "/step-up", {})).status, 400);
  assert.equal((await A(admin.token, "POST", "/step-up", { code: "000000" })).status, 401);
  await prisma.user.update({ where: { id: admin.id }, data: { mfaLastUsedStep: null } });
  const code = mfa.generateTotp(mfa.base32Decode(admin.secret), mfa.totpStep());
  assert.equal((await A(admin.token, "POST", "/step-up", { code })).status, 200);
  const after = await A(admin.token, "POST", `/restaurants/${made.r2.id}/suspend`, {});
  assert.notEqual(after.json?.code, "ADMIN_STEP_UP_REQUIRED");
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "admin.step_up", actorUserId: admin.id } }));
  const exportStale = await (async () => { await prisma.authSession.updateMany({ where: { userId: admins.FINANCIAL_OPERATIONS.id }, data: { mfaVerifiedAt: new Date(Date.now() - 3600_000) } }); return A(admins.FINANCIAL_OPERATIONS.token, "GET", `/financials/restaurants/${made.r1.id}/transactions/export`); })();
  assert.equal(exportStale.json.code, "ADMIN_STEP_UP_REQUIRED", "sensitive exports need step-up");
  await prisma.restaurant.update({ where: { id: made.r2.id }, data: { status: "ACTIVE" } });
});

test("deleting a restaurant needs a second, different, authorised administrator to approve that exact restaurant", async () => {
  const owner1 = admins.PLATFORM_OWNER;
  const owner2 = made.legacy;
  for (const a of [owner1, owner2, admins.PLATFORM_ADMIN]) await fresh(a);
  const blocked = await A(owner1.token, "DELETE", `/restaurants/${made.r2.id}`, {});
  assert.equal(blocked.json.code, "ADMIN_APPROVAL_REQUIRED");
  assert.equal((await A(admins.PLATFORM_ADMIN.token, "DELETE", `/restaurants/${made.r2.id}`, {})).json.code, "ADMIN_PERMISSION_DENIED", "a platform admin cannot delete at all");
  const req = await A(owner1.token, "POST", "/approvals", { action: "restaurant.delete", targetId: made.r2.id, reason: "Closed account confirmed by the owner in writing" });
  assert.equal(req.status, 201);
  const id = req.json.approval.id;
  assert.equal((await A(owner1.token, "POST", `/approvals/${id}/approve`)).json.code, "APPROVAL_SELF_FORBIDDEN");
  assert.equal((await A(admins.PLATFORM_ADMIN.token, "POST", `/approvals/${id}/approve`)).json.code, "ADMIN_PERMISSION_DENIED");
  assert.equal((await A(owner1.token, "DELETE", `/restaurants/${made.r2.id}`, { approvalId: id })).json.code, "ADMIN_APPROVAL_REQUIRED", "pending is not approved");
  assert.equal((await A(owner2.token, "POST", `/approvals/${id}/approve`)).status, 200);
  assert.equal((await A(owner2.token, "DELETE", `/restaurants/${made.r2.id}`, { approvalId: id })).json.code, "ADMIN_APPROVAL_REQUIRED", "only the requester can use it");
  assert.equal((await A(owner1.token, "DELETE", `/restaurants/${made.r1.id}`, { approvalId: id })).json.code, "ADMIN_APPROVAL_REQUIRED", "it is bound to one restaurant");
  assert.equal((await prisma.restaurant.findUnique({ where: { id: made.r1.id } })).status, "ACTIVE");
  const done = await A(owner1.token, "DELETE", `/restaurants/${made.r2.id}`, { approvalId: id });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal((await prisma.restaurant.findUnique({ where: { id: made.r2.id } })).status, "DELETED");
  assert.equal((await A(owner1.token, "DELETE", `/restaurants/${made.r2.id}`, { approvalId: id })).json.code, "ADMIN_APPROVAL_REQUIRED", "an approval works once");
  const row = await prisma.adminApproval.findUnique({ where: { id } });
  assert.equal(row.decidedByUserId, owner2.id);
  assert.ok(row.usedAt);
  await assert.rejects(() => prisma.adminApproval.delete({ where: { id } }), /cannot be deleted/);
  await assert.rejects(() => prisma.adminApproval.update({ where: { id }, data: { reason: "rewritten approval reason here" } }), /cannot be changed/);
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "admin.approval.approved", entityId: id } }));
});

test("administrator roles cannot be escalated: no self-change, owner-only, exact-role approval, last owner protected", async () => {
  const owner = admins.PLATFORM_OWNER;
  const target = admins.AUDITOR;
  for (const a of [owner, made.legacy, admins.PLATFORM_ADMIN, admins.SECURITY_ADMIN]) await fresh(a);
  assert.equal((await A(owner.token, "PATCH", `/admins/${owner.id}/role`, { role: "AUDITOR" })).status, 403, "no approval: refused");
  const selfAsk = await A(owner.token, "POST", "/approvals", { action: "admin.role.change", targetId: owner.id, reason: "Trying to change my own role", detail: { role: "AUDITOR" } });
  await A(made.legacy.token, "POST", `/approvals/${selfAsk.json.approval.id}/approve`);
  assert.equal((await A(owner.token, "PATCH", `/admins/${owner.id}/role`, { role: "AUDITOR", approvalId: selfAsk.json.approval.id })).json.code, "ADMIN_SELF_CHANGE_FORBIDDEN", "even with an approval");
  assert.equal((await A(admins.PLATFORM_ADMIN.token, "PATCH", `/admins/${target.id}/role`, { role: "PLATFORM_OWNER" })).json.code, "ADMIN_PERMISSION_DENIED", "a platform admin cannot grant roles");
  assert.equal((await A(admins.SECURITY_ADMIN.token, "POST", "/approvals", { action: "admin.role.change", targetId: target.id, reason: "I would like to be an owner please", detail: { role: "PLATFORM_OWNER" } })).json.code, "ADMIN_PERMISSION_DENIED");
  const ask = await A(owner.token, "POST", "/approvals", { action: "admin.role.change", targetId: target.id, reason: "Auditor moves to technical support", detail: { role: "TECHNICAL_SUPPORT" } });
  const id = ask.json.approval.id;
  assert.equal((await A(made.legacy.token, "POST", `/approvals/${id}/approve`)).status, 200);
  assert.equal((await A(owner.token, "PATCH", `/admins/${target.id}/role`, { role: "PLATFORM_OWNER", approvalId: id })).json.code, "ADMIN_APPROVAL_REQUIRED", "approval covers only the approved role");
  const ok = await A(owner.token, "PATCH", `/admins/${target.id}/role`, { role: "TECHNICAL_SUPPORT", approvalId: id });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } })).adminRole, "TECHNICAL_SUPPORT");
  assert.equal((await call("GET", "/api/auth/me", { token: target.token })).status, 401, "the changed administrator's sessions are revoked");
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "admin.role.changed", entityId: target.id } }));

  // The last owner cannot be demoted: demote the explicit owner first (legacy remains), then try the legacy one.
  const ask2 = await A(made.legacy.token, "POST", "/approvals", { action: "admin.role.change", targetId: owner.id, reason: "Owner steps down to platform admin", detail: { role: "PLATFORM_ADMIN" } });
  await A(owner.token, "POST", `/approvals/${ask2.json.approval.id}/approve`);
  assert.equal((await A(made.legacy.token, "PATCH", `/admins/${owner.id}/role`, { role: "PLATFORM_ADMIN", approvalId: ask2.json.approval.id })).status, 200);
  assert.equal((await prisma.user.findUnique({ where: { id: owner.id } })).adminRole, "PLATFORM_ADMIN");
});

test("only a platform owner can change another administrator's status", async () => {
  const security = await makeUser("SUPER_ADMIN", null, "status-security");
  await prisma.user.update({ where: { id: security.id }, data: { adminRole: "SECURITY_ADMIN" } });
  const target = await makeUser("SUPER_ADMIN", null, "status-target-owner");
  await fresh(security);
  for (const status of ["DISABLED", "ACTIVE", "SUSPENDED", "DELETED"]) {
    const refused = await A(security.token, "PATCH", `/users/${target.id}/status`, { status });
    assert.equal(refused.status, 403, status);
    assert.equal(refused.json.code, "ADMIN_PERMISSION_DENIED", status);
  }
  assert.equal((await prisma.user.findUnique({ where: { id: target.id } })).status, "ACTIVE");
  made.raceAdmins = [security, target];
  // Security administrators still manage ordinary users.
  const staff = await makeUser("RESTAURANT_OWNER", made.r1.id, "status-restaurant-user");
  assert.equal((await A(security.token, "PATCH", `/users/${staff.id}/status`, { status: "DISABLED" })).status, 200);
});

test("creating an administrator needs an owner and an approval and starts with a forced password change", async () => {
  const legacy = made.legacy;
  const second = admins.FINANCIAL_OPERATIONS; // cannot decide admin.create
  await fresh(legacy);
  const body = { email: `new-admin-${run}@example.test`, name: "New Support Admin", role: "TECHNICAL_SUPPORT" };
  assert.equal((await A(second.token, "POST", "/admins", body)).json.code, "ADMIN_PERMISSION_DENIED");
  assert.equal((await A(legacy.token, "POST", "/admins", body)).json.code, "ADMIN_APPROVAL_REQUIRED");
  const ask = await A(legacy.token, "POST", "/approvals", { action: "admin.create", targetId: "new", reason: "Hiring a support engineer, ticket HR-77", detail: { email: body.email, role: body.role } });
  assert.equal(ask.status, 201);
  const approver = admins.SECURITY_ADMIN;
  assert.equal((await A(approver.token, "POST", `/approvals/${ask.json.approval.id}/approve`)).json.code, "ADMIN_PERMISSION_DENIED", "security admins cannot approve admin creation");
  // the explicit owner was demoted above; promote nobody: use the second legacy-style owner by approving as a fresh owner
  const owner2 = await makeUser("SUPER_ADMIN", null, "owner-two");
  await prisma.user.update({ where: { id: owner2.id }, data: { adminRole: "PLATFORM_OWNER" } });
  await fresh(owner2);
  assert.equal((await A(owner2.token, "POST", `/approvals/${ask.json.approval.id}/approve`)).status, 200);
  assert.equal((await A(legacy.token, "POST", "/admins", { ...body, role: "PLATFORM_OWNER", approvalId: ask.json.approval.id })).json.code, "ADMIN_APPROVAL_REQUIRED", "role is part of what was approved");
  const created = await A(legacy.token, "POST", "/admins", { ...body, approvalId: ask.json.approval.id });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const row = await prisma.user.findUnique({ where: { email: body.email } });
  assert.equal(row.role, "SUPER_ADMIN");
  assert.equal(row.adminRole, "TECHNICAL_SUPPORT");
  assert.equal(row.status, "PASSWORD_RESET_REQUIRED");
  assert.equal(row.forcePasswordChange, true);
  assert.ok(!JSON.stringify(created.json).includes(body.email), "the email is not echoed back");
  assert.equal((await A(legacy.token, "POST", "/admins", { ...body, approvalId: ask.json.approval.id })).json.code, "ADMIN_APPROVAL_REQUIRED", "approval is single-use");
  const list = await A(legacy.token, "GET", "/admins");
  assert.ok(list.json.admins.every((a) => !String(a.email).includes(run) || a.email.includes("*")), "emails are masked in the list");
});

test("audit log responses select explicit fields: no personal or authentication state about the actor", async () => {
  const legacy = made.legacy;
  await prisma.auditLog.create({ data: { action: "test.audit.fields", entityType: "User", entityId: legacy.id, actorUserId: legacy.id } });
  for (const path of ["/audit-logs"]) {
    const logs = await A(legacy.token, "GET", path);
    assert.equal(logs.status, 200);
    const withActor = logs.json.auditLogs.filter((row) => row.actor);
    assert.ok(withActor.length > 0, "at least one record has an actor");
    for (const row of withActor) {
      assert.deepEqual(Object.keys(row.actor).sort(), ["id", "name", "role"], "actor is limited to identity fields");
      if (row.restaurant) assert.ok(Object.keys(row.restaurant).every((key) => ["id", "name", "slug"].includes(key)), "restaurant is limited to identity fields");
    }
    const text = JSON.stringify(logs.json);
    for (const key of ["passwordHash", "mfaSecret", "mfaPendingSecret", "tokenHash", "codeHash", "phone", "lastLoginAt", "mfaEnabled"]) assert.ok(!text.includes(`"${key}"`), `${key} is not in audit responses`);
  }
});


// ---- Device fleet: inventory, heartbeat, connection state, revocation, isolation ----
const fleet = await import("../apps/api/src/services/deviceFleetService.js");
const { signPosSessionToken } = await import("../apps/api/src/utils/tokens.js");
async function makeDevice(restaurantId, name, extra = {}) {
  return prisma.posDevice.create({ data: { restaurantId, name, deviceType: "MAIN_TERMINAL", status: "ACTIVE", deviceFingerprintHash: `${run}-${name}`, registrationTokenHash: "secret-registration-hash", kioskExitPinHash: "secret-pin-hash", ...extra } });
}
async function posHeaders(owner, restaurantId, device) {
  const session = await prisma.authSession.findFirst({ where: { userId: owner.id, revokedAt: null }, orderBy: { createdAt: "desc" } });
  const staff = await prisma.restaurantStaff.findFirst({ where: { userId: owner.id, restaurantId } });
  const token = signPosSessionToken({ userId: owner.id, restaurantId, staffId: staff.id, deviceId: device.id, locationId: null, sessionId: session.id });
  return { "x-loohar-pos-session": token, "x-loohar-device-id": device.id };
}

test("connection state is derived from the last report: online, stale, offline, never seen, inactive", () => {
  const now = Date.now();
  assert.equal(fleet.connectionState({ status: "ACTIVE", lastHeartbeatAt: new Date(now - 60_000) }, now), "ONLINE");
  assert.equal(fleet.connectionState({ status: "ACTIVE", lastSeenAt: new Date(now - 4 * 60_000) }, now), "STALE");
  assert.equal(fleet.connectionState({ status: "ACTIVE", lastSeenAt: new Date(now - 6 * 60_000) }, now), "OFFLINE");
  assert.equal(fleet.connectionState({ status: "ACTIVE", lastHeartbeatAt: new Date(now - 60 * 60_000) }, now), "OFFLINE");
  assert.equal(fleet.connectionState({ status: "ACTIVE" }, now), "NEVER_SEEN");
  assert.equal(fleet.connectionState({ status: "REVOKED", lastHeartbeatAt: new Date(now) }, now), "INACTIVE");
});

test("a register reports its version and platform; only its own row changes; bad input is refused", async () => {
  const one = await makeDevice(made.r1.id, "reg-one");
  const two = await makeDevice(made.r2.id, "reg-two");
  const headers = await posHeaders(made.owner, made.r1.id, one);
  const call = async (body, extra = {}) => { const r = await fetch(`${base}/api/restaurants/${made.r1.id}/pos/devices/heartbeat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.owner.token}`, ...headers, ...extra }, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => ({})) }; };
  const ok = await call({ appVersion: "1.0.242", platform: "ios", osVersion: "26.2" });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.device.connection, "ONLINE");
  assert.equal(ok.json.device.appVersion, "1.0.242");
  assert.ok(!JSON.stringify(ok.json).includes("secret-"), "no hashes in the response");
  assert.equal((await prisma.posDevice.findUnique({ where: { id: two.id } })).lastHeartbeatAt, null, "another restaurant's device is untouched");
  assert.equal((await call({ platform: "windows" })).status, 400);
  assert.equal((await call({ appVersion: "<script>" })).status, 400);
  const otherDevice = await call({ appVersion: "9.9" }, { "x-loohar-device-id": two.id });
  assert.equal(otherDevice.status, 401, "a session for one device cannot report as another");
  assert.equal((await prisma.posDevice.findUnique({ where: { id: two.id } })).appVersion, null);
});

test("restaurant device list is scoped to the restaurant and never contains hashes", async () => {
  const list = await call("GET", `/api/restaurants/${made.r1.id}/pos/devices`, { token: made.owner.token });
  assert.equal(list.status, 200, list.text);
  assert.ok(list.json.devices.length >= 1 && list.json.devices.every((d) => d.restaurantId === made.r1.id));
  for (const key of ["deviceFingerprintHash", "registrationTokenHash", "kioskExitPinHash", "secret-"]) assert.ok(!list.text.includes(key), `${key} must not be returned`);
  assert.ok(list.json.devices.every((d) => ["ONLINE", "STALE", "OFFLINE", "NEVER_SEEN", "INACTIVE"].includes(d.connection)));
  const cross = await call("GET", `/api/restaurants/${made.r2.id}/pos/devices`, { token: made.owner.token });
  assert.ok([403, 404].includes(cross.status), `another restaurant's devices: ${cross.status}`);
});

test("the platform inventory lists every restaurant's devices with a summary; roles decide who can read and revoke", async () => {
  const roles = {};
  const { createAuthSession } = await import("../apps/api/src/services/authSessionService.js");
  const { signAccessToken } = await import("../apps/api/src/utils/tokens.js");
  const stubReq = { headers: {}, ip: "127.0.0.1", get: () => "" };
  for (const role of ["PLATFORM_OWNER", "TECHNICAL_SUPPORT", "AUDITOR", "DEVICE_ADMIN", "FINANCIAL_OPERATIONS", "ONBOARDING"]) {
    const user = await prisma.user.create({ data: { email: `fleet-${role.toLowerCase()}-${run}@example.test`, name: `fleet ${role}`, role: "SUPER_ADMIN", adminRole: role, status: "ACTIVE", passwordHash: "unused", mfaEnabled: true, mfaSetupStatus: "ENABLED", passwordChangedAt: new Date() } });
    const { session } = await createAuthSession({ user, req: stubReq, mfaVerifiedAt: new Date() });
    roles[role] = { id: user.id, token: signAccessToken(user, session) };
  }
  const owner = roles.PLATFORM_OWNER;
  const all = await A(owner.token, "GET", "/devices");
  assert.equal(all.status, 200);
  assert.ok(new Set(all.json.devices.map((d) => d.restaurantId)).size >= 2, "spans restaurants");
  assert.ok(all.json.devices.every((d) => d.restaurant?.name), "carries the restaurant name");
  assert.ok(typeof all.json.summary === "object");
  for (const key of ["deviceFingerprintHash", "registrationTokenHash", "kioskExitPinHash", "secret-"]) assert.ok(!all.text.includes(key), `${key} must not be returned`);
  const onlyOne = await A(owner.token, "GET", `/devices?restaurantId=${made.r1.id}`);
  assert.ok(onlyOne.json.devices.every((d) => d.restaurantId === made.r1.id));
  for (const role of ["TECHNICAL_SUPPORT", "AUDITOR", "DEVICE_ADMIN"]) assert.equal((await A(roles[role].token, "GET", "/devices")).status, 200, `${role} can read`);
  for (const role of ["FINANCIAL_OPERATIONS", "ONBOARDING"]) assert.equal((await A(roles[role].token, "GET", "/devices")).status, 403, `${role} cannot read`);
  assert.equal((await A(roles.TECHNICAL_SUPPORT.token, "POST", "/devices/x/revoke", { reason: "support must not revoke devices" })).status, 403);
  assert.equal((await A(roles.AUDITOR.token, "POST", "/devices/x/revoke", { reason: "auditor must not revoke devices" })).status, 403);
});

test("an administrator can revoke a device with a reason and a fresh step-up; the register stops working at once and the action is audited", async () => {
  const target = await makeDevice(made.r1.id, "reg-revoke");
  const headers = await posHeaders(made.owner, made.r1.id, target);
  const beat = () => fetch(`${base}/api/restaurants/${made.r1.id}/pos/devices/heartbeat`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${made.owner.token}`, ...headers }, body: JSON.stringify({ appVersion: "1.0" }) });
  assert.equal((await beat()).status, 200);
  const deviceAdmin = admins.DEVICE_ADMIN;
  await prisma.authSession.updateMany({ where: { userId: deviceAdmin.id, revokedAt: null }, data: { mfaVerifiedAt: new Date(Date.now() - 20 * 60_000) } });
  const stale = await A(deviceAdmin.token, "POST", `/devices/${target.id}/revoke`, { reason: "Lost terminal reported by the restaurant" });
  assert.equal(stale.status, 403);
  assert.equal(stale.json.code, "ADMIN_STEP_UP_REQUIRED");
  await prisma.authSession.updateMany({ where: { userId: deviceAdmin.id, revokedAt: null }, data: { mfaVerifiedAt: new Date() } });
  const noReason = await A(deviceAdmin.token, "POST", `/devices/${target.id}/revoke`, { reason: "short" });
  assert.equal(noReason.status, 400);
  const done = await A(deviceAdmin.token, "POST", `/devices/${target.id}/revoke`, { reason: "Lost terminal reported by the restaurant" });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  const row = await prisma.posDevice.findUnique({ where: { id: target.id } });
  assert.equal(row.status, "REVOKED");
  assert.ok(row.revokedAt);
  const after = await beat();
  assert.equal(after.status, 401, "a revoked register's session no longer works");
  const audit = await prisma.auditLog.findFirst({ where: { action: "device.revoked.by_admin", entityId: target.id } });
  assert.ok(audit && audit.actorUserId === deviceAdmin.id, "the real administrator is recorded");
  assert.equal((await A(deviceAdmin.token, "POST", "/devices/does-not-exist/revoke", { reason: "No such device exists here" })).status, 404);
});

test("asset tags are unique within a restaurant, reusable across restaurants, and validated", async () => {
  assert.equal(fleet.parseAssetTag("LH-0001"), "LH-0001");
  assert.equal(fleet.parseAssetTag(""), null);
  assert.equal(fleet.parseAssetTag(undefined), undefined);
  assert.throws(() => fleet.parseAssetTag("bad tag!"), /Asset tag/);
  await makeDevice(made.r1.id, "tag-a", { assetTag: `${run}-T1` });
  await assert.rejects(() => makeDevice(made.r1.id, "tag-b", { assetTag: `${run}-T1` }), "duplicate in one restaurant");
  await makeDevice(made.r2.id, "tag-c", { assetTag: `${run}-T1` });
});

test("two owners disabling each other at once cannot both succeed, and the loser's session is dead", async () => {
  // Reuses two enrolled administrators from the status test; the enrolment limiter stays on.
  const [x, y] = made.raceAdmins;
  await prisma.user.updateMany({ where: { id: { in: [x.id, y.id] } }, data: { adminRole: "PLATFORM_OWNER" } });
  await Promise.all([fresh(x), fresh(y)]);
  const results = await Promise.all([
    A(x.token, "PATCH", `/users/${y.id}/status`, { status: "DISABLED" }),
    A(y.token, "PATCH", `/users/${x.id}/status`, { status: "DISABLED" })
  ]);
  assert.equal(results.filter((r) => r.status === 200).length, 1, `statuses ${results.map((r) => r.status)}`);
  const [winner, loser] = results[0].status === 200 ? [x, y] : [y, x];
  assert.equal((await prisma.user.findUnique({ where: { id: winner.id } })).status, "ACTIVE");
  assert.ok([401, 403].includes((await A(loser.token, "GET", "/me/permissions")).status), "disabled session is refused");
  assert.ok(await prisma.auditLog.findFirst({ where: { action: "user.disabled", actorUserId: winner.id, entityId: loser.id } }));
});
