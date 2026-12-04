// Verifies the Super Admin Security Center (step-up dialog, approvals, device fleet, audit) in a real browser WITHOUT touching any live site:
// the browser answers every request to https://staging.loohar.com from a local build and every API call from fixtures defined below.
//   node scripts/browser-cert/admin-screens-sandbox-test.mjs --dist <vite build output> [--out dir]
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { chromium } from "playwright";

const arg = (n, d = "") => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const dist = arg("dist"), out = arg("out", "/tmp/admin-screens-shots");
if (!dist) { console.error("usage: --dist D"); process.exit(2); }
mkdirSync(out, { recursive: true });
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
const results = []; const record = (ok, name, ev = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${ev ? `  (${ev})` : ""}`); };
const json = (route, status, body) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const FUTURE = new Date(Date.now() + 20 * 3600e3).toISOString();
const ALL = ["admin.read", "admin.manage", "tenants.delete", "devices.read", "devices.manage", "audit.read"];

async function run({ role, permissions, viewport = { width: 1366, height: 900 } }) {
  const state = { stepUpNeeded: true, approveCalls: 0, stepUpCalls: 0, revokeBodies: [], stepUpCodeOk: "123456" };
  const user = { id: "u-me", email: "me@example.test", name: "Test Administrator", role: "SUPER_ADMIN", status: "ACTIVE", mfaEnabled: true };
  const browser = await chromium.launch({ channel: "chrome" });
  const context = await browser.newContext({ viewport }); const page = await context.newPage();
  const errors = []; page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", async (route) => {
    const req = route.request(); const u = new URL(req.url()); const p = u.pathname; const m = req.method();
    if (u.host !== "staging.loohar.com") return route.abort();
    if (p === "/health") return json(route, 200, { ok: true, deployment: { environment: "staging" }, schema: { ok: true } });
    if (p === "/api/auth/login") return json(route, 200, { user, memberships: [], accessToken: "sandbox-access", refreshToken: "sandbox-refresh" });
    if (p === "/api/auth/me") return json(route, 200, { user, memberships: [], supportSession: null });
    if (p === "/api/admin/me/permissions") return json(route, 200, { role, permissions, stepUpWindowMinutes: 10 });
    if (p === "/api/admin/tenants" || p === "/api/admin/businesses") return json(route, 200, { tenants: [], businesses: [] });
    if (p === "/api/admin/dashboard-summary") return json(route, 200, {});
    if (p === "/api/admin/approvals" && m === "GET") return json(route, 200, { approvals: [
      { id: "ap-other", action: "restaurant.delete", targetId: "rest-123456789", reason: "Closing test restaurant per owner request", status: "PENDING", requestedByUserId: "u-other", expiresAt: FUTURE },
      { id: "ap-mine", action: "admin.role.change", targetId: "usr-abcdef123", reason: "Move the auditor to security admin", status: "PENDING", requestedByUserId: "u-me", expiresAt: FUTURE },
      { id: "ap-done", action: "admin.create", targetId: "new@example.test", reason: "Onboarding a new support engineer", status: "APPROVED", requestedByUserId: "u-other", expiresAt: FUTURE }] });
    if (p === "/api/admin/approvals" && m === "POST") return json(route, 201, { approval: { id: "ap-new", status: "PENDING" } });
    if (/\/api\/admin\/approvals\/[^/]+\/approve$/.test(p)) { state.approveCalls += 1; if (state.stepUpNeeded) return json(route, 403, { error: "Confirm with your authenticator code to approve.", code: "ADMIN_STEP_UP_REQUIRED" }); return json(route, 200, { approval: { id: "ap-other", status: "APPROVED" } }); }
    if (p === "/api/admin/step-up") { state.stepUpCalls += 1; const body = JSON.parse(req.postData() || "{}"); if (body.code === state.stepUpCodeOk) { state.stepUpNeeded = false; return json(route, 200, { ok: true }); } return json(route, 401, { error: "bad code", code: "AUTH_MFA_CODE_INVALID" }); }
    if (p === "/api/admin/devices" && m === "GET") return json(route, 200, { summary: { online: 1, stale: 1, offline: 1, never_seen: 1, inactive: 0 }, devices: [
      { id: "d1", name: "Front counter", assetTag: "POS-0001", platform: "android", osVersion: "13", appVersion: "1.0.236", status: "ACTIVE", connection: "online", lastHeartbeatAt: new Date().toISOString(), restaurant: { name: "Alpha Grill", slug: "alpha" } },
      { id: "d2", name: "Kitchen screen", assetTag: "KDS-0002", platform: "ios", osVersion: "17", appVersion: "1.0.243", status: "ACTIVE", connection: "stale", lastHeartbeatAt: new Date(Date.now() - 600e3).toISOString(), restaurant: { name: "Alpha Grill", slug: "alpha" } },
      { id: "d3", name: "Bar tablet", assetTag: null, platform: "android", osVersion: "12", appVersion: "1.0.230", status: "ACTIVE", connection: "offline", lastHeartbeatAt: new Date(Date.now() - 7200e3).toISOString(), restaurant: { name: "Beta Cafe", slug: "beta" } },
      { id: "d4", name: "Spare", assetTag: "POS-0009", platform: null, osVersion: null, appVersion: null, status: "PENDING", connection: "never_seen", lastHeartbeatAt: null, restaurant: { name: "Beta Cafe", slug: "beta" } }] });
    if (/\/api\/admin\/devices\/[^/]+\/revoke$/.test(p)) { state.revokeBodies.push(JSON.parse(req.postData() || "{}")); return json(route, 200, { device: { id: "d3", status: "REVOKED" } }); }
    if (p === "/api/admin/audit-logs") return json(route, 200, { auditLogs: [
      { id: "a1", action: "admin.step_up", entityType: "User", createdAt: new Date().toISOString(), actor: { id: "x", name: "Owner A", role: "SUPER_ADMIN" }, restaurant: null },
      { id: "a2", action: "device.revoked.by_admin", entityType: "PosDevice", createdAt: new Date().toISOString(), actor: { id: "y", name: "Support B", role: "SUPER_ADMIN" }, restaurant: { name: "Alpha Grill", slug: "alpha" } },
      { id: "a3", action: "admin.approval.approved", entityType: "AdminApproval", createdAt: new Date().toISOString(), actor: null, restaurant: null }] });
    if (p.startsWith("/api/")) return json(route, 404, { error: "not in fixture" });
    let file = join(dist, decodeURIComponent(p)); if (!file.startsWith(dist) || !existsSync(file) || statSync(file).isDirectory()) file = join(dist, "index.html");
    return route.fulfill({ status: 200, contentType: types[extname(file)] || "application/octet-stream", body: readFileSync(file) });
  });
  await page.goto("https://staging.loohar.com/login", { waitUntil: "domcontentloaded" });
  await page.locator("input[name=email]").fill("me@example.test"); await page.locator("input[name=password]").fill("sandbox-password");
  await page.getByRole("button", { name: /^login$/i }).click(); await page.waitForTimeout(2500);
  return { browser, page, state, errors };
}
const goSecurity = async (page, tabName) => { await page.getByRole("link", { name: "Security Center" }).first().click(); await page.waitForTimeout(1500); if (tabName) { await page.getByRole("tab", { name: tabName }).click(); await page.waitForTimeout(1200); } };

// ---- Owner: everything
{
  const { browser, page, state, errors } = await run({ role: "PLATFORM_OWNER", permissions: ALL });
  record(await page.getByRole("link", { name: "Security Center" }).count() > 0, "navigation offers the Security Center");
  await goSecurity(page, "Approvals");
  record(await page.getByTestId("approvals-center").count() === 1, "approvals center opens", `path ${new URL(page.url()).pathname}`);
  const approveOther = page.locator("tr", { hasText: "Closing test restaurant" }).getByRole("button", { name: "Approve" });
  const approveMine = page.locator("tr", { hasText: "Move the auditor" }).getByRole("button", { name: "Approve" });
  record(await approveOther.isEnabled() && await approveMine.isDisabled(), "another administrator's request can be approved; your own cannot", `own title: ${await approveMine.getAttribute("title")}`);
  record(await page.locator("tr", { hasText: "Onboarding a new support" }).getByRole("button", { name: "Approve" }).isDisabled(), "an already decided request cannot be decided again");
  await approveOther.click(); await page.waitForTimeout(1200);
  record(await page.getByTestId("step-up-dialog").count() === 1, "approving asks for a fresh authenticator code (step-up dialog)");
  await page.getByLabel("Authenticator code").fill("000000"); await page.getByRole("button", { name: "Confirm" }).click(); await page.waitForTimeout(1000);
  record(await page.getByRole("alert").filter({ hasText: "not accepted" }).count() === 1 && state.approveCalls === 1, "a wrong code is refused on the dialog and the action does not repeat", `approve calls ${state.approveCalls}, step-up calls ${state.stepUpCalls}`);
  await page.getByLabel("Authenticator code").fill("123456"); await page.getByRole("button", { name: "Confirm" }).click(); await page.waitForTimeout(1500);
  record(state.approveCalls === 2 && await page.getByTestId("step-up-dialog").count() === 0 && await page.getByText("Request approved.").count() === 1, "a correct code confirms, then the original approval repeats once and succeeds", `approve calls ${state.approveCalls}`);
  if (process.env.DEBUG_SHOT) { await page.screenshot({ path: join(out, "debug.png") }); console.log(JSON.stringify({ dialog: await page.getByTestId("step-up-dialog").count(), text: (await page.locator("body").innerText()).slice(0, 600), errors })); }
  await page.screenshot({ path: join(out, "approvals-owner.png") });
  // request form validation
  await page.getByLabel("Action").selectOption("restaurant.delete"); await page.getByRole("button", { name: "Request approval" }).click(); await page.waitForTimeout(500);
  record(await page.getByRole("alert").filter({ hasText: "Enter the target" }).count() === 1, "the request form refuses an empty target");
  await page.getByLabel(/Target/).fill("rest-123"); await page.getByLabel(/Reason/).fill("Closing the pilot restaurant at the owner's written request"); await page.getByRole("button", { name: "Request approval" }).click(); await page.waitForTimeout(1000);
  record(await page.getByText("A different administrator must approve it.").count() === 1, "a valid request is sent");
  // devices
  await page.getByRole("tab", { name: "Device fleet" }).click(); await page.waitForTimeout(1500);
  record(await page.locator("tbody tr").count() === 4, "device fleet lists every device", `rows ${await page.locator("tbody tr").count()}`);
  await page.getByRole("button", { name: /^offline:/ }).click(); await page.waitForTimeout(500);
  record(await page.locator("tbody tr").count() === 1 && await page.getByText("Bar tablet").count() === 1, "the offline filter shows only the offline device");
  await page.getByRole("button", { name: /^offline:/ }).click();
  await page.getByPlaceholder("Search devices").fill("kds-0002"); await page.waitForTimeout(400);
  record(await page.locator("tbody tr").count() === 1 && await page.getByText("Kitchen screen").count() === 1, "search finds a device by asset tag");
  await page.getByPlaceholder("Search devices").fill("");
  await page.locator("tr", { hasText: "Bar tablet" }).getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("button", { name: "Confirm revoke" }).click(); await page.waitForTimeout(500);
  record(await page.getByRole("alert").filter({ hasText: "10 to 300" }).count() === 1 && state.revokeBodies.length === 0, "revoking needs a reason of at least 10 characters");
  await page.getByLabel("Reason for revoking").fill("Tablet reported lost by the restaurant"); await page.getByRole("button", { name: "Confirm revoke" }).click(); await page.waitForTimeout(1000);
  record(state.revokeBodies.length === 1 && state.revokeBodies[0].reason.startsWith("Tablet reported lost"), "revocation is sent with its reason", `calls ${state.revokeBodies.length}`);
  await page.screenshot({ path: join(out, "devices-owner.png") });
  // audit
  await page.getByRole("tab", { name: "Audit history" }).click(); await page.waitForTimeout(1500);
  record(await page.locator("tbody tr").count() === 3 && await page.getByText("Owner A").count() === 1 && await page.getByText("System").count() === 1, "audit center lists events with the administrator named (or System)");
  await page.getByLabel("Event").selectOption("device.revoked.by_admin"); await page.waitForTimeout(400);
  record(await page.locator("tbody tr").count() === 1, "the audit event filter works");
  await page.getByLabel("Event").selectOption(""); await page.getByPlaceholder("Search audit history").fill("support b"); await page.waitForTimeout(400);
  record(await page.locator("tbody tr").count() === 1, "audit search matches the administrator's name");
  await page.screenshot({ path: join(out, "audit-owner.png") });
  record(errors.length === 0, "no page errors on the owner's screens", errors.slice(0, 1).join("; "));
  await browser.close();
}
// ---- Auditor: read only, no request form, no revoke
{
  const { browser, page } = await run({ role: "AUDITOR", permissions: ["admin.read", "devices.read", "audit.read"] });
  await goSecurity(page, "Approvals");
  record(await page.getByText("Your role cannot request approvals.").count() === 1 && await page.getByRole("button", { name: "Request approval" }).count() === 0, "an auditor sees no approval request form");
  record(await page.locator("tr", { hasText: "Closing test restaurant" }).getByRole("button", { name: "Approve" }).isDisabled(), "an auditor cannot approve", await page.locator("tr", { hasText: "Closing test restaurant" }).getByRole("button", { name: "Approve" }).getAttribute("title"));
  await page.getByRole("tab", { name: "Device fleet" }).click(); await page.waitForTimeout(1200);
  record(await page.getByRole("button", { name: "Revoke" }).count() === 0 && await page.locator("tbody tr").count() === 4, "an auditor sees the fleet but no Revoke button");
  await browser.close();
}
// ---- Layout at three sizes
for (const [name, viewport] of Object.entries({ desktop: { width: 1366, height: 900 }, tablet: { width: 820, height: 1180 }, mobile: { width: 390, height: 844 } })) {
  const { browser, page } = await run({ role: "PLATFORM_OWNER", permissions: ALL, viewport });
  for (const tab of ["Approvals", "Device fleet", "Audit history"]) {
    await goSecurity(page, tab).catch(async () => { await page.goto("https://staging.loohar.com/admin/security", { waitUntil: "domcontentloaded" }); });
    const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    const tableBox = await page.locator("table").first().evaluate((el) => { const r = el.parentElement.getBoundingClientRect(); return { right: r.right, vw: window.innerWidth }; }).catch(() => ({ right: 0, vw: 0 }));
    record(m.sw <= m.cw + 1 && tableBox.right <= tableBox.vw + 1, `${name}: ${tab} fits the screen (tables scroll inside their panel)`, `page ${m.sw}/${m.cw}`);
  }
  await page.screenshot({ path: join(out, `security-${name}.png`) });
  await browser.close();
}
const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed} passed, ${failed} failed (${results.length} checks); screenshots in ${out}`);
process.exit(failed ? 1 : 0);
