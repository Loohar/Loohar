// Rollback rehearsal against a disposable local database: a PIN session issued by this build is presented
// to a real older build. OLD_BUILD is a checkout of that build with dependencies installed.
//   LOOHAR_TEST_DATABASE_URL=... OLD_BUILD=/path node scripts/rehearse-pos-pin-rollback.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const databaseUrl = process.env.LOOHAR_TEST_DATABASE_URL || "";
if (!["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) throw new Error("Local disposable database only.");
const oldBuild = process.env.OLD_BUILD;
const here = fileURLToPath(new URL("..", import.meta.url));
Object.assign(process.env, { DATABASE_URL: databaseUrl, DIRECT_URL: databaseUrl, NODE_ENV: "test", JWT_SECRET: "rehearsal-access", REFRESH_TOKEN_SECRET: "rehearsal-refresh", POS_PIN_SIGNIN_ENABLED: "true" });

const require = createRequire(new URL("../apps/api/package.json", import.meta.url));
const bcrypt = require("bcrypt");
const { prisma } = await import("../apps/api/src/config/prisma.js");
const { createEnrolmentCode, redeemEnrolmentCode } = await import("../apps/api/src/services/deviceCredentialService.js");

const servers = [];
async function start(root, port) {
  const child = spawn("node", ["apps/api/src/server.js"], { cwd: root, env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i += 1) {
    if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) return base;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`server in ${root} did not start`);
}
const call = async (base, method, path, { token, headers = {}, body } = {}) => {
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) });
  return { status: response.status, json: await response.json().catch(() => ({})) };
};
const check = (name, value, expected) => { assert.ok([].concat(expected).includes(value), `${name}: got ${value}`); console.log(`PASS ${name} (${value})`); };

try {
  const run = `rb${Date.now().toString(36)}`;
  const restaurant = await prisma.restaurant.create({ data: { name: run, slug: run, status: "ACTIVE", tenantClassification: "INTERNAL_DEVELOPMENT", locations: { create: [{ name: "Main" }] } }, include: { locations: true } });
  const user = await prisma.user.create({ data: { email: `${run}@example.test`, name: "Owner", role: "TENANT_OWNER", restaurantId: restaurant.id, passwordHash: await bcrypt.hash("Rehearsal-only-1!", 4) } });
  const staff = await prisma.restaurantStaff.create({ data: { restaurantId: restaurant.id, userId: user.id, role: "TENANT_OWNER", active: true, posPinHash: await bcrypt.hash("482915", 4) } });
  const device = await prisma.posDevice.create({ data: { restaurantId: restaurant.id, locationId: restaurant.locations[0].id, name: "Register", deviceType: "MAIN_TERMINAL", status: "ACTIVE" } });
  const { code } = await createEnrolmentCode({ restaurantId: restaurant.id, deviceId: device.id, actorUserId: user.id });
  const { credential } = await redeemEnrolmentCode({ code });

  const current = await start(here, 4611);
  const signed = await call(current, "POST", "/api/device/staff-session", { headers: { "x-loohar-device-credential": credential }, body: { staffId: staff.id, pin: "482915" } });
  check("this build issues a PIN session", signed.status, 201);
  const { accessToken, posSessionToken } = signed.json;
  servers.pop().kill();

  const old = await start(oldBuild, 4612);
  const orders = `/api/restaurants/${restaurant.id}/orders`;
  check("older build refuses the PIN token on profile", (await call(old, "GET", "/api/auth/me", { token: accessToken })).status, 401);
  check("older build refuses the PIN token on restaurant data", (await call(old, "GET", orders, { token: accessToken })).status, 401);
  check("older build refuses the register token as a sign-in", (await call(old, "GET", "/api/auth/me", { token: posSessionToken })).status, 401);
  for (const [name, refreshToken] of [["access", accessToken], ["register", posSessionToken]]) {
    check(`older build refuses the ${name} token as a refresh token`, (await call(old, "POST", "/api/auth/refresh", { body: { refreshToken } })).status, 401);
  }
  check("older build cannot issue PIN sessions", (await call(old, "POST", "/api/device/staff-session", { headers: { "x-loohar-device-credential": credential }, body: { staffId: staff.id, pin: "482915" } })).status, 404);
  const login = await call(old, "POST", "/api/auth/login", { body: { email: user.email, password: "Rehearsal-only-1!" } });
  check("older build still signs in by password on the new schema", login.status, 200);
  console.log(execFileSync("node", ["scripts/end-pos-pin-sessions.mjs"], { cwd: here, env: process.env }).toString().trim());
  const left = await prisma.authSession.findMany({ where: { userId: user.id, revokedAt: null } });
  check("only the password session remains", left.length, 1);
} finally {
  for (const child of servers) child.kill();
  await prisma.$disconnect();
}
