import assert from "node:assert/strict";
import { buildApprovalRequest, canRequest, decisionState, filterAudit, filterDevices, validRevokeReason } from "../apps/web/src/apps/admin/securityCenterModel.js";
const future = new Date(Date.now() + 3600e3).toISOString();
const row = (o = {}) => ({ id: "a", action: "restaurant.delete", status: "PENDING", requestedByUserId: "other", expiresAt: future, ...o });
const t = [];
const test = (n, f) => t.push([n, f]);
test("cannot decide own request", () => assert.equal(decisionState({ approval: row({ requestedByUserId: "me" }), userId: "me", permissions: ["tenants.delete"] }).allowed, false));
test("can decide another's request with permission", () => assert.equal(decisionState({ approval: row(), userId: "me", permissions: ["tenants.delete"] }).allowed, true));
test("cannot decide without permission, expired, or decided", () => {
  assert.equal(decisionState({ approval: row(), userId: "me", permissions: [] }).allowed, false);
  assert.equal(decisionState({ approval: row({ expiresAt: new Date(Date.now() - 1000).toISOString() }), userId: "me", permissions: ["tenants.delete"] }).allowed, false);
  assert.equal(decisionState({ approval: row({ status: "APPROVED" }), userId: "me", permissions: ["tenants.delete"] }).allowed, false);
});
test("request validation", () => {
  assert.ok(buildApprovalRequest({ action: "x", targetId: "t", reason: "long enough reason" }).error);
  assert.ok(buildApprovalRequest({ action: "restaurant.delete", targetId: "", reason: "long enough reason" }).error);
  assert.ok(buildApprovalRequest({ action: "restaurant.delete", targetId: "t", reason: "short" }).error);
  assert.ok(buildApprovalRequest({ action: "admin.role.change", targetId: "t", reason: "long enough reason", role: "NOPE" }).error);
  assert.deepEqual(buildApprovalRequest({ action: "admin.role.change", targetId: "t", reason: "long enough reason", role: "AUDITOR" }).body.detail, { role: "AUDITOR" });
  assert.equal(canRequest("restaurant.delete", ["devices.read"]), false);
});
test("filters and revoke reason", () => {
  const d = [{ name: "A", connection: "online", status: "ACTIVE", assetTag: "X1" }, { name: "B", connection: "offline", status: "REVOKED" }];
  assert.equal(filterDevices(d, { connection: "offline" }).length, 1);
  assert.equal(filterDevices(d, { query: "x1" }).length, 1);
  assert.equal(filterAudit([{ action: "a", actor: { name: "Zed" } }, { action: "b" }], { query: "zed" }).length, 1);
  assert.equal(validRevokeReason("too short"), false);
  assert.equal(validRevokeReason("long enough reason"), true);
});
let failed = 0;
for (const [n, f] of t) { try { f(); console.log("PASS", n); } catch (e) { failed++; console.log("FAIL", n, e.message); } }
console.log(`${t.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
