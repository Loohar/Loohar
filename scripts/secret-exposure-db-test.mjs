// Walks the API as every kind of account and fails if a stored password, PIN, token, code or device
// secret reaches a response or a realtime message. It runs the real server, so it sees exactly what a
// client would. Every GET route of every mounted router is visited automatically; writes that answer
// with database rows are listed below. Findings name fields only and never print a value.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL;
if (!databaseUrl) {
  console.log("SKIP: LOOHAR_TEST_DATABASE_URL is not set.");
  process.exit(0);
}
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(databaseUrl)) throw new Error("This test only runs against a local database.");
process.env.DATABASE_URL = databaseUrl;
process.env.DIRECT_URL = databaseUrl;
process.env.NODE_ENV = "test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "apps/api/src");
const api = (file) => import(pathToFileURL(join(src, file)).href);
const { prisma } = await api("config/prisma.js");
const mfa = await api("services/mfaService.js");
const { default: bcrypt } = await import("bcryptjs").catch(() => import("bcrypt"));
const { io: connectSocket } = await import("socket.io-client");

// Field names that must never leave the server.
const FORBIDDEN_FIELDS = new Set([
  "passwordHash", "posPinHash", "mfaSecret", "mfaPendingSecret", "codeHash", "tokenHash",
  "trackingTokenHash", "refreshTokenHash", "previousRefreshTokenHash", "userAgentHash", "secretHash",
  "deviceFingerprintHash", "registrationTokenHash", "kioskExitPinHash", "providerClientSecret",
  "checkoutIdempotencyKeyHash", "checkoutRequestHash", "idempotencyKeyHash"
]);

const run = `exp${Date.now().toString(36)}`;
const sentinel = (field) => `stored-${field}-${randomBytes(12).toString("hex")}`;
const findings = [];
const visited = [];
const secretValues = new Map(); // value -> field name
const S = {};
let child;
let base;
let workdir;
let ip = 0;
let serverLog = "";

const nextIp = () => { ip += 1; return `10.${(ip >> 16) & 255}.${(ip >> 8) & 255}.${ip & 255}`; };

function forbiddenIn(payload, text) {
  const found = new Set();
  const walk = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) return value.forEach(walk);
    for (const [key, nested] of Object.entries(value)) {
      if (FORBIDDEN_FIELDS.has(key)) found.add(key);
      walk(nested);
    }
  };
  walk(payload);
  for (const [value, field] of secretValues) if (text.includes(value)) found.add(`${field} (value)`);
  return [...found].sort();
}

async function call(method, path, { actor, headers = {}, body, record = true, label } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", "x-forwarded-for": nextIp(), ...(actor?.token ? { authorization: `Bearer ${actor.token}` } : {}), ...headers },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(30000)
  });
  const text = await response.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (record) {
    const entry = { transport: "http", method, route: label || path, actor: actor?.label || "anonymous", status: response.status };
    visited.push(entry);
    const fields = forbiddenIn(json, text);
    if (fields.length) findings.push({ ...entry, fields });
  }
  return { status: response.status, json, text };
}

async function makeUser(label, role, restaurantId, { staff = true } = {}) {
  const password = `Aa1!${randomBytes(18).toString("base64url")}`;
  const email = `${label}-${run}@example.test`;
  const user = await prisma.user.create({ data: { email, name: label, role, restaurantId, passwordHash: await bcrypt.hash(password, 10), passwordChangedAt: new Date() } });
  let staffRow = null;
  if (staff && restaurantId) staffRow = await prisma.restaurantStaff.create({ data: { restaurantId, userId: user.id, role, active: true } });
  const actor = { ...user, label, password, staffRow };
  const login = await call("POST", "/api/auth/login", { body: { email, password }, record: false });
  assert.equal(login.status, 200, `${label} sign-in: ${login.json.code || login.json.error}`);
  actor.token = login.json.token || login.json.accessToken;
  if (mfa.roleRequiresMfa(role)) {
    const start = await call("POST", "/api/auth/mfa/enroll/start", { actor, record: false });
    const secret = start.json.enrollment?.secret || start.json.enrollment?.manualEntryKey;
    const code = mfa.generateTotp(mfa.base32Decode(secret.replace(/\s/g, "")), mfa.totpStep());
    const done = await call("POST", "/api/auth/mfa/enroll/confirm", { actor, body: { code, currentPassword: password }, record: false });
    assert.equal(done.status, 200, `${label} two-step enrolment`);
    actor.token = done.json.token || done.json.accessToken;
  }
  return actor;
}

async function makeRestaurant(label) {
  const restaurant = await prisma.restaurant.create({
    data: { name: `${run} ${label}`, slug: `${run}-${label}`, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT", locations: { create: { name: "Main", address: "100 Test Street" } } },
    include: { locations: true }
  });
  const category = await prisma.menuCategory.create({ data: { restaurantId: restaurant.id, name: "Mains" } });
  const item = await prisma.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: category.id, name: "Soup", priceCents: 900 } });
  return { restaurant, location: restaurant.locations[0], item };
}

let orderNumber = 0;
async function makeDeliveryOrder(r, customer, driver) {
  orderNumber += 1;
  const trackingTokenHash = sentinel("trackingTokenHash");
  const checkoutIdempotencyKeyHash = sentinel("checkoutIdempotencyKeyHash");
  const checkoutRequestHash = sentinel("checkoutRequestHash");
  const providerClientSecret = sentinel("providerClientSecret");
  const order = await prisma.order.create({
    data: {
      restaurantId: r.restaurant.id, locationId: r.location.id, customerId: customer.id, orderNumber: `${run}-${orderNumber}`,
      type: "DELIVERY", status: "ACCEPTED", subtotalCents: 900, totalCents: 900, deliveryAddress: "1 Test Road", trackingTokenHash,
      items: { create: { menuItemId: r.item.id, name: "Soup", quantity: 1, unitPriceCents: 900 } },
      payment: { create: { amountCents: 900, restaurantNetCents: 900, providerClientSecret } },
      restaurantOrderPayment: { create: { restaurantId: r.restaurant.id, subtotalCents: 900, totalCents: 900, restaurantGrossCents: 900, restaurantNetCents: 900, status: "PAID", checkoutIdempotencyKeyHash, checkoutRequestHash, providerClientSecret } }
    }
  });
  const delivery = driver === undefined ? null : await prisma.delivery.create({ data: { restaurantId: r.restaurant.id, orderId: order.id, driverId: driver?.id || null, pickupAddress: "100 Test Street", dropoffAddress: "1 Test Road" } });
  return { order, delivery };
}

// Fills every secret column and remembers the stored values, so a renamed or copied value is caught too.
async function collectSecretValues() {
  const remember = (rows) => {
    for (const row of rows) for (const [key, value] of Object.entries(row)) {
      if (FORBIDDEN_FIELDS.has(key) && typeof value === "string" && value.length >= 16) secretValues.set(value, key);
    }
  };
  const ids = { in: Object.values(S.users).map((user) => user.id) };
  const restaurantId = { in: [S.a.restaurant.id, S.b.restaurant.id] };
  remember(await prisma.user.findMany({ where: { OR: [{ id: ids }, { restaurantId }] } }));
  remember(await prisma.restaurantStaff.findMany({ where: { restaurantId } }));
  remember(await prisma.posDevice.findMany({ where: { restaurantId } }));
  remember(await prisma.authSession.findMany({ where: { userId: ids } }));
  remember(await prisma.order.findMany({ where: { restaurantId } }));
  remember(await prisma.payment.findMany({ where: { order: { restaurantId } } }));
  remember(await prisma.restaurantOrderPayment.findMany({ where: { restaurantId } }));
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startServer() {
  const port = await freePort();
  workdir = mkdtempSync(join(tmpdir(), "loohar-exposure-"));
  // An empty working directory and a minimal environment: no local settings file is picked up.
  // The service name makes the server trust the forwarded address, so each request is limited on its own.
  child = spawn(process.execPath, [join(src, "server.js")], {
    cwd: workdir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test", PORT: String(port), DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, RENDER_SERVICE_NAME: "local-test" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (chunk) => { serverLog += chunk; });
  child.stderr.on("data", (chunk) => { serverLog += chunk; });
  base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      await fetch(`${base}/version`);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`The server did not start: ${serverLog.slice(-800)}`);
}

// Every GET route the server mounts, read from server.js and the routers themselves.
async function getRoutes() {
  const source = readFileSync(join(src, "server.js"), "utf8");
  const files = new Map([...source.matchAll(/^import (?:(\w+)|\{ ([^}]+) \}) from "\.\/(routes\/\w+\.js)";/gm)].filter((match) => match[1]).map((match) => [match[1], match[3]]));
  const routes = new Set();
  const walk = (router, prefix) => {
    for (const layer of router.stack || []) {
      if (layer.route) {
        if (!layer.route.methods.get) continue;
        for (const path of [].concat(layer.route.path)) if (typeof path === "string") routes.add(`${prefix}${path === "/" ? "" : path}`);
      } else if (layer.handle?.stack) {
        const mounted = layer.regexp.source.match(/^\^((?:\\\/[\w-]+)+)/)?.[1]?.replaceAll("\\/", "/") || "";
        walk(layer.handle, `${prefix}${mounted}`);
      }
    }
  };
  for (const match of source.matchAll(/^app\.use\("(\/[^"]*)",\s*(\w+)\);/gm)) {
    const [, prefix, name] = match;
    // Aliases of the same router (singular and unprefixed paths) are walked once, under /api.
    if (!files.has(name) || prefix === "/api/restaurant" || ["/admin", "/restaurant", "/public", "/uploads"].includes(prefix)) continue;
    walk((await api(files.get(name))).default, prefix);
  }
  return [...routes].sort();
}

function fillRoute(route) {
  const values = {
    restaurantId: S.a.restaurant.id, id: S.a.restaurant.id, slug: S.a.restaurant.slug, restaurantSlug: S.a.restaurant.slug,
    orderId: S.assigned.order.id, deliveryId: S.assigned.delivery.id, customerId: S.customer.id, locationId: S.a.location.id,
    itemId: S.a.item.id, userId: S.users.cashier.id, employeeId: S.users.cashier.id, deviceId: S.device.id, shiftId: S.shiftId || "none"
  };
  return route.replace(/:(\w+)\??/g, (_all, name) => values[name] || "none");
}

const ACTORS = ["owner", "manager", "cashier", "server", "kitchen", "driver", "customer", "otherManager", "otherCashier", "otherDriver", "platformAdmin"];
const everyone = () => [...ACTORS.map((name) => S.users[name]), null];

const sockets = [];
async function openSocket(actor, scope, restaurantId) {
  const socket = connectSocket(base, { auth: { token: actor.token, scope, restaurantId }, transports: ["websocket"], reconnection: false, forceNew: true });
  const joined = await new Promise((resolve) => {
    socket.once("realtime:ready", () => resolve(true));
    socket.once("connect_error", () => resolve(false));
    setTimeout(() => resolve(false), 8000).unref();
  });
  if (!joined) { socket.close(); return false; }
  socket.onAny((event, ...args) => {
    const entry = { transport: "socket", method: "EVENT", route: `${scope} room: ${event}`, actor: actor.label, status: 200 };
    visited.push(entry);
    const fields = forbiddenIn(args, JSON.stringify(args));
    if (fields.length) findings.push({ ...entry, fields });
  });
  sockets.push(socket);
  return true;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 700));

before(async () => {
  await startServer();
  S.a = await makeRestaurant("a");
  S.b = await makeRestaurant("b");
  const a = S.a.restaurant.id;
  const b = S.b.restaurant.id;
  S.users = {
    platformAdmin: await makeUser("platformAdmin", "SUPER_ADMIN", null),
    owner: await makeUser("owner", "RESTAURANT_ADMIN", a),
    manager: await makeUser("manager", "RESTAURANT_MANAGER", a),
    cashier: await makeUser("cashier", "CASHIER", a),
    server: await makeUser("server", "SERVER", a),
    kitchen: await makeUser("kitchen", "KITCHEN_STAFF", a),
    driver: await makeUser("driver", "DRIVER", a, { staff: false }),
    secondDriver: await makeUser("secondDriver", "DRIVER", a, { staff: false }),
    customer: await makeUser("customer", "CUSTOMER", null, { staff: false }),
    otherManager: await makeUser("otherManager", "RESTAURANT_MANAGER", b),
    otherCashier: await makeUser("otherCashier", "CASHIER", b),
    otherDriver: await makeUser("otherDriver", "DRIVER", b, { staff: false })
  };
  S.drivers = {};
  for (const [name, restaurantId] of [["driver", a], ["secondDriver", a], ["otherDriver", b]]) {
    S.drivers[name] = await prisma.driver.create({ data: { restaurantId, userId: S.users[name].id, available: true } });
  }
  // Stored secrets that sign-in does not create on its own.
  for (const user of Object.values(S.users)) {
    await prisma.user.update({ where: { id: user.id }, data: { mfaPendingSecret: sentinel("mfaPendingSecret") } });
    if (!mfa.roleRequiresMfa(user.role)) await prisma.user.update({ where: { id: user.id }, data: { mfaSecret: sentinel("mfaSecret") } });
    if (user.staffRow) await prisma.restaurantStaff.update({ where: { id: user.staffRow.id }, data: { posPinHash: sentinel("posPinHash") } });
  }
  S.customer = await prisma.customer.create({ data: { restaurantId: a, userId: S.users.customer.id, name: "Casey", email: S.users.customer.email } });
  S.assigned = await makeDeliveryOrder(S.a, S.customer, S.drivers.driver);
  S.toAssign = await makeDeliveryOrder(S.a, S.customer);
  S.toClaim = await makeDeliveryOrder(S.a, S.customer);

  const registered = await call("POST", `/api/restaurants/${a}/pos/devices`, { actor: S.users.manager, headers: { "x-loohar-device-fingerprint": `${run}-register` }, body: { name: "Front", deviceType: "MAIN_TERMINAL", locationId: S.a.location.id }, label: "/api/restaurants/:restaurantId/pos/devices" });
  assert.ok(registered.status < 300, `register device: ${registered.status} ${registered.json.code || registered.json.error}`);
  S.device = registered.json.device;
  await prisma.posDevice.update({ where: { id: S.device.id }, data: { registrationTokenHash: sentinel("registrationTokenHash"), kioskExitPinHash: sentinel("kioskExitPinHash") } });
  await collectSecretValues();
});

after(async () => {
  for (const socket of sockets) socket.close();
  child?.kill("SIGTERM");
  if (workdir) rmSync(workdir, { recursive: true, force: true });
  await prisma.$disconnect();
  if (process.env.LOOHAR_EXPOSURE_REPORT) writeFileSync(process.env.LOOHAR_EXPOSURE_REPORT, JSON.stringify({ findings, visited }, null, 1));
});

// One line per leaking route: which fields, and which accounts received them.
function summary(rows) {
  const grouped = new Map();
  for (const row of rows) {
    const key = `${row.method} ${row.route} -> ${row.fields.join(", ")}`;
    grouped.set(key, new Set([...(grouped.get(key) || []), row.actor]));
  }
  return [...grouped].map(([key, actors]) => `${key}  [${[...actors].join(", ")}]`).join("\n");
}
const assertClean = (from) => {
  const leaks = findings.slice(from);
  assert.equal(leaks.length, 0, `stored secrets reached a client:\n${summary(leaks)}`);
};

const POS = "/api/restaurants/:restaurantId/pos";

test("realtime messages carry no stored secrets", async () => {
  const from = findings.length;
  const a = S.a.restaurant.id;
  const joined = {};
  for (const name of ["owner", "manager", "cashier", "kitchen", "server", "customer", "otherManager", "otherCashier"]) {
    joined[name] = await openSocket(S.users[name], "restaurant", a);
  }
  for (const name of ["driver", "otherDriver"]) await openSocket(S.users[name], "driver");
  await openSocket(S.users.kitchen, "kitchen", a);
  assert.ok(joined.manager && joined.cashier, "staff can listen to their own restaurant");
  assert.ok(!joined.otherManager && !joined.otherCashier, "another restaurant cannot listen");

  const { manager, driver } = S.users;
  const prefix = `/api/restaurants/${a}`;
  const write = async (method, path, actor, body, label) => {
    const response = await call(method, path, { actor, body, label });
    assert.ok(response.status < 300, `${method} ${label}: ${response.status} ${response.json.code || response.json.error}`);
    await settle();
    return response;
  };
  const assigned = await write("POST", `${prefix}/orders/${S.toAssign.order.id}/assign-driver`, manager, { driverId: S.drivers.driver.id }, "/api/restaurants/:restaurantId/orders/:orderId/assign-driver");
  const deliveryId = assigned.json.delivery.id;
  await write("PATCH", `${prefix}/deliveries/${deliveryId}/assign-driver`, manager, { driverId: S.drivers.driver.id }, "/api/restaurants/:restaurantId/deliveries/:deliveryId/assign-driver");
  await write("POST", `/api/driver/deliveries/${deliveryId}/accept`, driver, {}, "/api/driver/deliveries/:deliveryId/accept");
  await write("PATCH", `/api/driver/deliveries/${deliveryId}/status`, driver, { status: "ARRIVED_AT_RESTAURANT" }, "/api/driver/deliveries/:deliveryId/status");
  await write("PATCH", `/api/driver/orders/${S.toAssign.order.id}/status`, driver, { status: "PICKED_UP" }, "/api/driver/orders/:orderId/status");
  await write("POST", `/api/driver/orders/${S.toClaim.order.id}/claim`, driver, {}, "/api/driver/orders/:orderId/claim");
  await write("PATCH", `${prefix}/deliveries/${S.assigned.delivery.id}/cancel-assignment`, manager, {}, "/api/restaurants/:restaurantId/deliveries/:deliveryId/cancel-assignment");
  await write("PATCH", `${prefix}/deliveries/${S.assigned.delivery.id}/assign-driver`, manager, { driverId: S.drivers.driver.id }, "/api/restaurants/:restaurantId/deliveries/:deliveryId/assign-driver");
  await call("PATCH", `/api/kitchen/orders/${S.assigned.order.id}/status`, { actor: S.users.kitchen, body: { status: "PREPARING" }, label: "/api/kitchen/orders/:orderId/status" });
  await call("PATCH", `${prefix}/orders/${S.assigned.order.id}/status`, { actor: manager, body: { status: "READY" }, label: "/api/restaurants/:restaurantId/orders/:orderId/status" });
  await settle();
  assert.ok(visited.some((entry) => entry.transport === "socket" && entry.route.endsWith("delivery:update")), "delivery messages were observed");
  assertClean(from);
});

test("register, shift and kiosk responses carry no stored secrets", async () => {
  const from = findings.length;
  const a = S.a.restaurant.id;
  const prefix = `/api/restaurants/${a}/pos`;
  const { manager, cashier } = S.users;
  const device = { "x-loohar-device-id": S.device.id, "x-loohar-device-fingerprint": `${run}-register` };
  const open = async (actor) => {
    await prisma.restaurantStaff.updateMany({ where: { userId: actor.id }, data: { posPinHash: null, posPinFailedAttempts: 0, posPinLockedUntil: null } });
    const pinned = await call("PATCH", `${prefix}/pin`, { actor, headers: device, body: { pin: "482173" }, label: `${POS}/pin` });
    assert.ok(pinned.status < 300, `${actor.label} PIN: ${pinned.status} ${pinned.json.code}`);
    const unlocked = await call("POST", `${prefix}/unlock`, { actor, headers: device, body: { pin: "482173" }, label: `${POS}/unlock` });
    assert.equal(unlocked.status, 200, `${actor.label} unlock: ${unlocked.json.code}`);
    S.posHeaders = { ...S.posHeaders, [actor.label]: { ...device, "x-loohar-pos-session": unlocked.json.posSessionToken } };
    return S.posHeaders[actor.label];
  };
  const managerHeaders = await open(manager);
  const clockIn = () => call("POST", `${prefix}/shifts/clock-in`, { actor: manager, headers: managerHeaders, body: { cashDrawerId: S.device.cashDrawerId, openingCashCents: 1000 }, label: `${POS}/shifts/clock-in` });
  const first = await clockIn();
  assert.ok(first.status < 300, `clock in: ${first.status} ${first.json.code || first.json.error}`);
  await clockIn();
  const read = (actor, headers, path) => call("GET", `${prefix}${path}`, { actor, headers, label: `${POS}${path}` });
  for (const path of ["/config", "/shifts/current", "/devices", "/bootstrap"]) await read(manager, managerHeaders, path);
  const cashierHeaders = await open(cashier);
  for (const path of ["/config", "/shifts/current", "/devices", "/bootstrap"]) await read(cashier, cashierHeaders, path);

  const post = (method, path, body, label) => call(method, `${prefix}${path}`, { actor: manager, headers: managerHeaders, body, label: `${POS}${label || path}` });
  const kiosk = await post("POST", `/devices/${S.device.id}/kiosk`, { enabled: true, exitPin: "593817" }, "/devices/:deviceId/kiosk");
  assert.ok(kiosk.status < 300, `kiosk enable: ${kiosk.status} ${kiosk.json.code || kiosk.json.error}`);
  await collectSecretValues();
  await clockIn();
  await read(manager, managerHeaders, "/config");
  await read(manager, managerHeaders, "/shifts/current");
  const exit = await post("POST", `/devices/${S.device.id}/kiosk/exit`, { pin: "593817" }, "/devices/:deviceId/kiosk/exit");
  assert.ok(exit.status < 300, `kiosk exit: ${exit.status} ${exit.json.code || exit.json.error}`);
  // Not every release has these two routes; a missing route answers 404 with nothing in it.
  await post("POST", "/devices/heartbeat", {}, "/devices/heartbeat");
  await post("PATCH", `/devices/${S.device.id}/assignment`, { locationId: S.a.location.id }, "/devices/:deviceId/assignment");
  await call("GET", `/api/restaurants/${a}/settings/pos-kiosk`, { actor: manager, label: "/api/restaurants/:restaurantId/settings/pos-kiosk" });
  await post("PATCH", `/devices/${S.device.id}`, { name: "Front counter" }, "/devices/:deviceId");
  await call("POST", `${prefix}/devices`, { actor: manager, headers: { "x-loohar-device-fingerprint": `${run}-register` }, body: { name: "Front", deviceType: "MAIN_TERMINAL", locationId: S.a.location.id }, label: `${POS}/devices` });
  await call("POST", `${prefix}/devices/${S.device.id}/reactivate`, { actor: manager, body: { reason: "Back in service" }, label: `${POS}/devices/:deviceId/reactivate` });

  // Who else reaches these: a cashier or server at the register, and every other kind of account.
  await post("POST", `/devices/${S.device.id}/kiosk`, { enabled: true, exitPin: "593817" }, "/devices/:deviceId/kiosk");
  const serverHeaders = await open(S.users.server).catch(() => null);
  for (const [actor, headers] of [[cashier, cashierHeaders], [S.users.server, serverHeaders]]) {
    if (!headers) continue;
    await call("POST", `${prefix}/devices/${S.device.id}/kiosk/exit`, { actor, headers, body: { pin: "593817" }, label: `${POS}/devices/:deviceId/kiosk/exit` });
    await call("POST", `${prefix}/shifts/clock-in`, { actor, headers, body: { openingCashCents: 0 }, label: `${POS}/shifts/clock-in` });
    await read(actor, headers, "/shifts/current");
    await read(actor, headers, "/config");
  }
  for (const actor of everyone()) {
    await call("GET", `/api/restaurants/${a}/settings/pos-kiosk`, { actor, label: "/api/restaurants/:restaurantId/settings/pos-kiosk" });
    for (const path of ["/config", "/bootstrap", "/devices"]) await call("GET", `${prefix}${path}`, { actor, label: `${POS}${path}` });
  }
  assertClean(from);
});

test("staff and employee changes answer without stored secrets", async () => {
  const from = findings.length;
  const prefix = `/api/restaurants/${S.a.restaurant.id}`;
  const { owner, customer, platformAdmin } = S.users;
  const write = async (method, path, actor, body, label) => {
    const response = await call(method, path, { actor, body, label });
    assert.ok(response.status < 300, `${method} ${label}: ${response.status} ${response.json.code || response.json.error}`);
    return response;
  };
  await write("POST", `${prefix}/staff`, owner, { name: "New Server", email: `staff-${run}@example.test`, role: "SERVER" }, "/api/restaurants/:restaurantId/staff");
  await write("POST", `${prefix}/drivers`, owner, { name: "New Driver", email: `drv-${run}@example.test` }, "/api/restaurants/:restaurantId/drivers");
  const employee = await write("POST", `${prefix}/employees`, owner, { name: "New Cook", email: `cook-${run}@example.test`, role: "KITCHEN_STAFF" }, "/api/restaurants/:restaurantId/employees");
  await write("PATCH", `${prefix}/employees/${employee.json.employee.id}`, owner, { name: "Cook", role: "KITCHEN_STAFF" }, "/api/restaurants/:restaurantId/employees/:employeeId");
  await write("PATCH", `${prefix}/employees/${employee.json.employee.id}/disable`, owner, {}, "/api/restaurants/:restaurantId/employees/:employeeId/disable");
  await call("PATCH", `${prefix}/customers/${S.customer.id}/notes`, { actor: owner, body: { notes: "Regular" }, label: "/api/restaurants/:restaurantId/customers/:customerId/notes" });
  await write("POST", `/api/customer/orders/${S.assigned.order.id}/reorder`, customer, {}, "/api/customer/orders/:orderId/reorder");
  await call("PATCH", "/api/driver/availability", { actor: S.users.driver, body: { available: true }, label: "/api/driver/availability" });
  await call("PATCH", "/api/driver/location", { actor: S.users.driver, body: { lat: 1, lng: 1 }, label: "/api/driver/location" });
  await call("POST", "/api/auth/login", { body: { email: customer.email, password: customer.password }, label: "/api/auth/login" });
  await call("PATCH", `/api/admin/users/${S.users.server.id}`, { actor: platformAdmin, body: { name: "Server" }, label: "/api/admin/users/:userId" });
  assertClean(from);
});

test("every GET route, as every kind of account, answers without stored secrets", async () => {
  const from = findings.length;
  const routes = await getRoutes();
  assert.ok(routes.length > 100, `routes found: ${routes.length}`);
  await collectSecretValues();
  const answered = new Set();
  for (const route of routes) {
    const path = fillRoute(route);
    for (const actor of everyone()) {
      // Register-only routes answer the accounts that unlocked the register above.
      const response = await call("GET", path, { actor, label: route, headers: (route.includes("/pos/") && S.posHeaders?.[actor?.label]) || {} });
      if (response.status === 200) answered.add(route);
    }
  }
  for (const route of ["/api/restaurants/:restaurantId/staff", "/api/restaurants/:restaurantId/employees", "/api/restaurants/:restaurantId/orders", "/api/restaurants/:restaurantId/drivers", "/api/driver/orders/:orderId", "/api/kitchen/orders", "/api/customer/orders/:orderId/status", "/api/customer/me/orders", "/api/admin/orders"]) {
    if (routes.includes(route)) assert.ok(answered.has(route), `the walk reached real data on ${route}`);
  }
  console.log(`walked ${routes.length} GET routes, ${answered.size} answered with data`);
  assertClean(from);
});
