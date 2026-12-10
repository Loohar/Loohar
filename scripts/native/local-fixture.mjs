// Seeds one throwaway restaurant for simulator and emulator testing, and issues register activation codes.
//
//   DATABASE_URL=... node scripts/native/local-fixture.mjs seed     the restaurant, staff, menu, test tax, card reader
//   DATABASE_URL=... node scripts/native/local-fixture.mjs device   a new register and its single-use activation code
//
// Disposable local database only. Passwords are random and written to .native-build/fixture.json, never printed.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const database = new URL(process.env.DATABASE_URL || "postgresql://invalid.invalid/none");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !database.pathname.includes("e2e")) {
  console.error("DATABASE_URL must be a disposable local database whose name contains e2e.");
  process.exit(1);
}
const RESTAURANT_ID = "native-e2e-kitchen";
Object.assign(process.env, { DIRECT_URL: process.env.DATABASE_URL, NODE_ENV: "development", LOOHAR_TEST_TAX_ENABLED: "true", LOOHAR_TEST_TAX_RESTAURANT_IDS: RESTAURANT_ID });

const root = resolve(import.meta.dirname, "../..");
const outFile = join(root, ".native-build/fixture.json");
const bcrypt = createRequire(join(root, "apps/api/package.json"))("bcrypt");
const api = (path) => import(join(root, "apps/api/src", path));
const { prisma } = await api("config/prisma.js");

export const PINS = { cashier: "482915", second: "736184", manager: "551177" };
const STAFF = [
  ["owner", "Olivia Owner", "RESTAURANT_OWNER", null],
  ["manager", "Morgan Manager", "RESTAURANT_MANAGER", PINS.manager],
  ["cashier", "Casey Cashier", "CASHIER", PINS.cashier],
  ["second", "Sam Second", "CASHIER", PINS.second]
];

async function seed() {
  const passwords = {};
  const restaurant = await prisma.restaurant.create({
    data: {
      id: RESTAURANT_ID,
      // Deliberately long: the register header must cope with a real restaurant name on a phone.
      name: "Himalayan Momo House & Grill",
      slug: "demo-kitchen",
      status: "ACTIVE",
      tenantClassification: "INTERNAL_DEVELOPMENT",
      address: "100 Test Street", city: "Denver", state: "CO", zip: "80202",
      locations: { create: { name: "Main", address: "100 Test Street", settingsJson: { city: "Denver", state: "CO", postalCode: "80202", country: "US" } } }
    },
    include: { locations: true }
  });
  const location = restaurant.locations[0];
  const category = await prisma.menuCategory.create({ data: { restaurantId: restaurant.id, name: "Mains" } });
  for (const [name, priceCents] of [["Chicken Momo", 1200], ["Veg Chowmein", 1100], ["Masala Tea", 350]]) {
    await prisma.menuItem.create({ data: { restaurantId: restaurant.id, categoryId: category.id, name, priceCents } });
  }
  const users = {};
  for (const [key, name, role, pin] of STAFF) {
    passwords[key] = `Aa1!${randomBytes(18).toString("base64url")}`;
    users[key] = await prisma.user.create({ data: { email: `${key}@demo.example.test`, name, role, restaurantId: restaurant.id, passwordHash: await bcrypt.hash(passwords[key], 10), passwordChangedAt: new Date() } });
    await prisma.restaurantStaff.create({ data: { restaurantId: restaurant.id, userId: users[key].id, role, active: true, posPinHash: pin ? await bcrypt.hash(pin, 10) : null, posPinUpdatedAt: pin ? new Date() : null } });
  }

  const tax = await api("services/taxProfileService.js");
  const profile = await tax.createTemporaryTestTaxProfile({ restaurantId: restaurant.id, locationId: location.id, actorUserId: users.owner.id });
  await tax.acknowledgeAndActivateTaxProfile({ restaurantId: restaurant.id, locationId: location.id, profileId: profile.id, configurationVersion: profile.configurationVersion, confirmed: true, actorUserId: users.owner.id });

  // A simulated card reader. local-api.mjs answers for Stripe; no real account is involved.
  await prisma.restaurantMerchantAccount.create({ data: { restaurantId: restaurant.id, provider: "STRIPE_CONNECT", status: "ENABLED", stripeAccountId: "acct_local_e2e", stripeChargesEnabled: true, stripeTerminalLocationId: "tml_local_e2e" } });
  await prisma.posTerminalReader.create({ data: { restaurantId: restaurant.id, locationId: location.id, stripeReaderId: "tmr_local_e2e", stripeLocationId: "tml_local_e2e", label: "Simulated reader", simulated: true, registeredByUserId: users.owner.id } });

  mkdirSync(join(root, ".native-build"), { recursive: true });
  writeFileSync(outFile, JSON.stringify({ restaurantId: restaurant.id, locationId: location.id, passwords }), { mode: 0o600 });
  console.log(`Seeded ${restaurant.name} with ${STAFF.length} staff.`);
}

async function device() {
  const { createEnrolmentCode } = await api("services/deviceCredentialService.js");
  const { registerPosDevice } = await api("services/posService.js");
  const fixture = JSON.parse(readFileSync(outFile, "utf8"));
  const owner = await prisma.user.findUnique({ where: { email: "owner@demo.example.test" } });
  const name = `E2E register ${Date.now() % 100000}`;
  const registered = await registerPosDevice({ restaurantId: fixture.restaurantId, user: owner, fingerprint: `e2e-${Date.now()}`, body: { name, deviceType: "MAIN_TERMINAL", locationId: fixture.locationId } });
  const made = registered.device || registered;
  await prisma.posDevice.update({ where: { id: made.id }, data: { cardPaymentsEnabled: true } });
  const { code } = await createEnrolmentCode({ restaurantId: fixture.restaurantId, deviceId: made.id, actorUserId: owner.id });
  // Single use, for the disposable database only; the UI test types it in.
  writeFileSync(join(root, ".native-build/activation.json"), JSON.stringify({ deviceId: made.id, name, code }), { mode: 0o600 });
  console.log(`Registered ${name} (${made.id}). Activation code written to .native-build/activation.json.`);
}

const command = process.argv[2];
if (command !== "seed" && command !== "device") {
  console.error("Usage: local-fixture.mjs seed|device");
  process.exit(1);
}
await (command === "seed" ? seed() : device());
await prisma.$disconnect();
process.exit(0);
