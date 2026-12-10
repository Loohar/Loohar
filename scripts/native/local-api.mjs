// Starts the API for simulator and emulator testing: disposable local database, nothing leaves this machine.
// Stripe is simulated in-process (card reader, settlement webhook, refunds). Keys are made up at each start.
//
//   DATABASE_URL=postgresql://postgres@127.0.0.1:55437/loohar_native_e2e node scripts/native/local-api.mjs
import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

const database = new URL(process.env.DATABASE_URL || "postgresql://invalid.invalid/none");
if (!["127.0.0.1", "localhost"].includes(database.hostname) || !database.pathname.includes("e2e")) {
  console.error("DATABASE_URL must be a disposable local database whose name contains e2e.");
  process.exit(1);
}
const port = Number(process.env.PORT || 5731);
const random = () => randomBytes(32).toString("hex");
const webhookKey = random();
Object.assign(process.env, {
  DIRECT_URL: process.env.DATABASE_URL,
  NODE_ENV: "development",
  PORT: String(port),
  EMAIL_PROVIDER: "console",
  SMS_PROVIDER: "console",
  ALLOW_NATIVE_APP_ORIGINS: "true",
  POS_PIN_SIGNIN_ENABLED: "true",
  LOOHAR_TEST_TAX_ENABLED: "true",
  LOOHAR_TEST_TAX_RESTAURANT_IDS: "native-e2e-kitchen",
  JWT_SECRET: random(),
  REFRESH_TOKEN_SECRET: random(),
  MFA_ENCRYPTION_KEY: random(),
  STRIPE_CONNECT_SECRET_KEY: ["sk", "test", random()].join("_"),
  STRIPE_CONNECT_WEBHOOK_SECRET: webhookKey
});

const intents = new Map();
const realFetch = globalThis.fetch;
let counter = 0;
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

async function settle(intent, account) {
  intent.status = "succeeded";
  intent.amount_received = intent.amount;
  const event = JSON.stringify({ id: `evt_local_${Date.now()}`, type: "payment_intent.succeeded", account, data: { object: intent } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", webhookKey).update(`${timestamp}.${event}`).digest("hex");
  const response = await realFetch(`http://127.0.0.1:${port}/api/webhooks/stripe-connect`, {
    method: "POST",
    headers: { "content-type": "application/json", "stripe-signature": `t=${timestamp},v1=${signature}` },
    body: event
  });
  console.log(`[simulated stripe] settlement webhook for ${intent.id}: ${response.status}`);
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return realFetch(input, options);
  if (url.hostname !== "api.stripe.com") throw new Error(`Local test API: outbound request to ${url.hostname} is blocked.`);
  const body = Object.fromEntries(new URLSearchParams(String(options.body || "")));
  const path = url.pathname.replace(/^\/v1/, "");
  const account = options.headers?.["Stripe-Account"];
  counter += 1;
  console.log(`[simulated stripe] ${options.method || "POST"} ${path}`);
  if (path === "/terminal/connection_tokens") return reply({ object: "terminal.connection_token", secret: random() });
  if (path === "/payment_intents") {
    const metadata = {};
    for (const [name, value] of Object.entries(body)) {
      const match = name.match(/^metadata\[(.+)\]$/);
      if (match) metadata[match[1]] = value;
    }
    const intent = { id: `pi_local_${Date.now()}_${counter}`, object: "payment_intent", status: "requires_payment_method", amount: Number(body.amount), currency: body.currency || "usd", metadata, payment_method_types: ["card_present"], account };
    intents.set(intent.id, intent);
    return reply(intent);
  }
  const intentPath = path.match(/^\/payment_intents\/([^/]+)(\/cancel)?$/);
  if (intentPath) {
    const intent = intents.get(intentPath[1]);
    if (!intent) return reply({ error: { message: "No such payment_intent" } }, 404);
    if (intentPath[2]) intent.status = "canceled";
    return reply(intent);
  }
  const readerPath = path.match(/^\/terminal\/readers\/([^/]+)\/process_payment_intent$/);
  if (readerPath) {
    const intent = intents.get(body.payment_intent);
    if (intent) intents.set(`reader:${readerPath[1]}`, intent);
    return reply({ id: readerPath[1], action: { status: "in_progress", type: "process_payment_intent" } });
  }
  const presented = path.match(/^\/test_helpers\/terminal\/readers\/([^/]+)\/present_payment_method$/);
  if (presented) {
    const intent = intents.get(`reader:${presented[1]}`);
    if (intent) setTimeout(() => settle(intent, intent.account).catch((error) => console.error(error.message)), 1500);
    return reply({ id: presented[1], action: { status: "succeeded" } });
  }
  if (path.endsWith("/cancel_action")) return reply({ status: "online" });
  if (path === "/refunds") return reply({ id: `re_local_${Date.now()}_${counter}`, object: "refund", status: "succeeded", amount: Number(body.amount) });
  return reply({ error: { message: `Not simulated: ${path}` } }, 400);
};

// Run from an empty folder so no settings file on disk is picked up.
const root = resolve(import.meta.dirname, "../..");
const workingDirectory = join(root, ".native-build/api");
mkdirSync(workingDirectory, { recursive: true });
process.chdir(workingDirectory);
await import(join(root, "apps/api/src/server.js"));
