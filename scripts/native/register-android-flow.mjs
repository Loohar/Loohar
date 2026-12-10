// Operational run of the native Android register against a local API and a disposable copy of the demo
// restaurant: sale, manager-authorized refund, shift close and records. Day close and the kitchen feed have
// no register screen, so they are checked through the server and reported as such.
//   DATABASE_URL=... EVIDENCE_DIR=... node scripts/native/register-android-flow.mjs   (app freshly installed)
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const db = new URL(process.env.DATABASE_URL || "");
assert.ok(["127.0.0.1", "localhost"].includes(db.hostname) && db.pathname.includes("e2e"), "Disposable local e2e database only.");
const dir = process.env.EVIDENCE_DIR;
assert.ok(dir && !(existsSync(dir) && readdirSync(dir).length), "EVIDENCE_DIR must be new: evidence is never overwritten.");
mkdirSync(dir, { recursive: true });

const root = new URL("../../", import.meta.url);
const req = createRequire(new URL("package.json", root));
const apiReq = createRequire(new URL("apps/api/package.json", root));
const bcrypt = apiReq("bcrypt");
const api = (path) => import(new URL(`apps/api/src/${path}`, root).href);
const { prisma } = await api("config/prisma.js");
const { createEnrolmentCode } = await api("services/deviceCredentialService.js");
const { registerPosDevice } = await api("services/posService.js");
const { closeBusinessDay, previewBusinessDay } = await api("services/businessDayService.js");
const { businessDateFor, resolveTimeZone } = await api("services/correctionLedgerService.js");
const adb = `${process.env.ANDROID_HOME}/platform-tools/adb`;

const r = await prisma.restaurant.findUnique({ where: { slug: "demo-kitchen" }, include: { locations: true } });
const person = (email) => prisma.user.findUnique({ where: { email: `${email}@demo.example.test` } });
const cashier = await person("cashier");
const manager = await person("manager");
const owner = await person("owner");
const PINS = { cashier: "482915", manager: "551177" };
for (const [user, pin] of [[cashier, PINS.cashier], [manager, PINS.manager]]) {
  await prisma.restaurantStaff.update({ where: { userId: user.id }, data: { posPinHash: await bcrypt.hash(pin, 10), posPinFailedAttempts: 0, posPinLockedUntil: null, active: true } });
}
// Leftovers from earlier runs in the copied database must not block today's close.
await prisma.employeeShift.updateMany({ where: { restaurantId: r.id, status: { in: ["OPEN", "PAUSED"] } }, data: { status: "CLOSED", closedAt: new Date(0) } });
await prisma.cashDrawerSession.updateMany({ where: { restaurantId: r.id, closedAt: null }, data: { closedAt: new Date(0) } });
await prisma.cashDrawer.updateMany({ where: { restaurantId: r.id }, data: { status: "CLOSED" } });
const registered = await registerPosDevice({ restaurantId: r.id, user: owner, fingerprint: `e2e-${Date.now()}`, body: { name: `E2E ${Date.now() % 10000}`, deviceType: "MAIN_TERMINAL", locationId: r.locations[0].id } });
const device = registered.device || registered;
const { code } = await createEnrolmentCode({ restaurantId: r.id, deviceId: device.id, actorUserId: owner.id });

execFileSync(adb, ["shell", "am", "start", "-W", "-n", "com.loohar.pos/.MainActivity"], { stdio: "ignore" });
const [phone] = await req("playwright")._android.devices();
const page = await (await phone.webView({ pkg: "com.loohar.pos" })).page();
const id = (name) => page.getByTestId(name);
const button = (name) => page.getByRole("button", { name }).first();
const click = async (name) => { await button(name).click({ timeout: 30000 }); };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const shot = async (name) => {
  await pause(1200);
  writeFileSync(`${dir}/${name}.png`, execFileSync(adb, ["exec-out", "screencap", "-p"], { maxBuffer: 3e7 }));
};
const until = async (label, probe) => {
  for (let i = 0; i < 60; i += 1) { const value = await probe(); if (value) return value; await pause(500); }
  throw new Error(`Timed out waiting for ${label}`);
};
const log = [];
const step = (text) => { log.push(text); console.log(text); };
const started = new Date();
let failed = false;
try {
  await page.getByLabel("Activation code").fill(code, { timeout: 60000 });
  await page.getByRole("button", { name: "Activate", exact: true }).click();
  await button(/Casey/).waitFor({ timeout: 30000 });
  step("PASS 1 register activated");
  await click(/Casey/);
  for (const digit of PINS.cashier) await page.getByRole("button", { name: digit, exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await button("Switch or lock").waitFor({ timeout: 60000 });
  step("PASS 2 employee PIN sign-in");

  await click(/^Shift/);
  await id("shift-open").click();
  const shift = await until("an open shift", () => prisma.employeeShift.findFirst({ where: { employeeUserId: cashier.id, status: "OPEN" } }));
  await shot("03-shift-open");
  step(`PASS 3 shift open, opening cash ${shift.openingCashCents}`);
  await click(/back/i);

  await click(/^New order/);
  if (await button(/^Walk-in/).count()) await click(/^Walk-in/);
  await click(/^Start order/);
  await click(/Chicken Momo/);
  await click(/View current order/);
  step("PASS 4 order created");
  await click(/(charge|^pay|checkout|take payment)/i);
  await click(/^cash/i);
  await click(/exact/i);
  await click(/(complete cash|take cash|record cash|confirm|complete sale|complete payment)/i);
  const order = await until("the paid order", () => prisma.order.findFirst({ where: { restaurantId: r.id, createdAt: { gte: started }, restaurantOrderPayment: { status: "PAID" } }, include: { restaurantOrderPayment: true } }));
  await shot("07-sale-complete");
  step(`PASS 7 cash payment ${order.orderNumber} ${order.totalCents}`);

  // Kitchen feed, as a kitchen employee would receive it.
  const password = `Aa1!${randomBytes(18).toString("base64url")}`;
  const email = `kitchen-${Date.now()}@demo.example.test`;
  const kitchen = await prisma.user.create({ data: { email, name: "E2E Kitchen", role: "KITCHEN_STAFF", restaurantId: r.id, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
  await prisma.restaurantStaff.create({ data: { restaurantId: r.id, userId: kitchen.id, role: "KITCHEN_STAFF", active: true } });
  const apiUrl = `${process.env.LOOHAR_LOCAL_API_ORIGIN || "http://127.0.0.1:5731"}/api`;
  assert.ok(["127.0.0.1", "localhost"].includes(new URL(apiUrl).hostname), "Local API only.");
  const login = await (await fetch(`${apiUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) })).json();
  const feed = await fetch(`${apiUrl}/kitchen/orders`, { headers: { authorization: `Bearer ${login.token || login.accessToken}` } });
  assert.ok(feed.ok && JSON.stringify(await feed.json()).includes(order.orderNumber), `kitchen feed lists the order (${feed.status})`);
  step("PASS 5-6 order is in the kitchen feed (server check; KDS screen not exercised)");
  const receipts = await prisma.posReceipt.findMany({ where: { orderId: order.id } });
  assert.ok(receipts.length >= 1, "receipt record");
  step(`PASS 8 receipt generated (${receipts.map((x) => x.kind).join(", ")}); not printed`);

  await page.reload();
  // A reload is a restarted app: the register asks for the PIN again.
  await click(/Casey/);
  for (const digit of PINS.cashier) await page.getByRole("button", { name: digit, exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await button("Switch or lock").waitFor({ timeout: 60000 });
  await click(/^Recent/);
  await id(`order-row-${order.orderNumber}`).getByTestId("order-refund").click();
  await id("refund-amount").fill("5.00");
  await id("refund-reason").fill("Guest returned one item");
  await id("refund-handed-back").check();
  await id("refund-submit").click();
  await id("manager-approval").waitFor({ timeout: 30000 });
  assert.equal(await id("approval-amount").innerText(), "$5.00");
  assert.equal(await id("approval-requested-by").innerText(), cashier.name);
  assert.equal(await prisma.restaurantRefund.count({ where: { orderPaymentId: order.restaurantOrderPayment.id } }), 0, "nothing refunded before approval");
  await shot("09a-manager-authorization");
  const managerStaff = await prisma.restaurantStaff.findUnique({ where: { userId: manager.id } });
  await id("approval-manager").selectOption(managerStaff.id);
  await id("approval-pin").fill(PINS.manager);
  await id("approval-approve").click();
  await id("refund-done").waitFor({ timeout: 30000 });
  await shot("09b-refund-recorded");
  step("PASS 9 manager-authorized refund of 500");

  const entry = await prisma.financialCorrectionEntry.findFirst({ where: { orderId: order.id } });
  const approval = await prisma.financialCorrectionApproval.findFirst({ where: { consumedByEntryId: entry.id } });
  const payment = await prisma.restaurantOrderPayment.findUnique({ where: { orderId: order.id } });
  assert.deepEqual([entry.kind, entry.amountCents, entry.createdByUserId, approval.approverUserId, approval.requestedByUserId, payment.status, payment.totalCents],
    ["REFUND_PARTIAL", -500, cashier.id, manager.id, cashier.id, "PARTIALLY_REFUNDED", order.totalCents]);
  assert.equal(await prisma.authSession.count({ where: { userId: manager.id, createdAt: { gte: started } } }), 0, "the manager was never signed in");
  step("PASS 10 correction, approval, payment and sale records");

  const expected = shift.openingCashCents + order.totalCents - 500;
  await click(/back/i);
  await click(/^Shift/);
  await id("shift-counted-cash").fill((expected / 100).toFixed(2));
  await id("shift-close").click();
  const closed = await until("the closed shift", () => prisma.employeeShift.findFirst({ where: { id: shift.id, status: "CLOSED" } }));
  await shot("11-shift-closed");
  assert.deepEqual([closed.expectedCashCents, closed.closingCashCents, closed.discrepancyCents], [expected, expected, 0]);
  step(`PASS 11-12 shift closed and drawer reconciles at ${expected}`);

  const timeZone = await resolveTimeZone(prisma, r.id, device.locationId);
  const businessDate = businessDateFor(new Date(), timeZone).toISOString?.().slice(0, 10) ?? businessDateFor(new Date(), timeZone);
  const actor = { id: manager.id, role: manager.role, restaurantId: r.id };
  const preview = await previewBusinessDay({ restaurantId: r.id, user: actor, businessDate, locationId: device.locationId });
  await assert.rejects(() => closeBusinessDay({ restaurantId: r.id, user: actor, businessDate, locationId: device.locationId }), /after it has ended/);
  const day = await closeBusinessDay({ restaurantId: r.id, user: actor, businessDate, locationId: device.locationId, now: new Date(Date.now() + 36 * 3600_000) });
  assert.equal(day.close.discrepancyCents, 0, JSON.stringify(preview.reconciliation));
  step(`PASS 13-14 business day ${businessDate} closed by the manager through the server with a simulated next-day clock: ${JSON.stringify(day.close.totalsJson)}`);

  const audit = await prisma.auditLog.findMany({ where: { restaurantId: r.id, createdAt: { gte: started } }, include: { actor: true }, orderBy: { createdAt: "asc" } });
  step(`AUDIT ${audit.map((a) => `${a.action}:${a.actor?.name || "-"}`).join(", ")}`);
} catch (error) {
  failed = true;
  step(`FAIL ${error.message.split("\n").slice(0, 5).join(" / ")}`);
  await shot("failure");
} finally {
  writeFileSync(`${dir}/result.txt`, `${log.join("\n")}\n`);
  await phone.close().catch(() => {});
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}
