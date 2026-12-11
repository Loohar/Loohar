// No credential or database-call argument may reach the server log, and a fault must stay diagnosable.
import assert from "node:assert/strict";
import { test } from "node:test";
import { errorHandler } from "../apps/api/src/middleware/errorHandler.js";
import { emitPrismaErrorLog } from "../apps/api/src/utils/prismaLogFilter.js";
import { redactSecrets, safeErrorMessage, safeStack } from "../apps/api/src/utils/safeLog.js";

// Synthetic values. None may ever appear in log output.
const SECRETS = {
  hash: "$2b$12$" + "Abc1./".repeat(9).slice(0, 53),
  mfaSecret: "enc:v1:SYNTHETICMFASEEDVALUE",
  password: "Synthetic-Plaintext-Pass-1!",
  email: "private.person@example.test",
  phone: "+13035550199"
};

// The shape Prisma produces: header, echoed arguments (indented), then the reason at column 0.
const validation = (reason) => `
Invalid \`prisma.user.create()\` invocation:

{
  data: {
    email: "${SECRETS.email}",
    phone: "${SECRETS.phone}",
    passwordHash: "${SECRETS.hash}",
    mfaSecret: "${SECRETS.mfaSecret}",
    note: "${SECRETS.password}",
+   name: String
  }
}

${reason}`;

function prismaError(reason) {
  const error = new Error(validation(reason));
  error.name = "PrismaClientValidationError";
  error.stack = `PrismaClientValidationError: ${error.message}\n    at wn (/srv/node_modules/@prisma/client/runtime/library.js:116:5888)\n    at async file:///srv/apps/api/src/routes/restaurant.js:2138:20`;
  return error;
}

function capture(run) {
  const lines = [];
  const saved = { error: console.error, warn: console.warn, info: console.info, log: console.log };
  for (const key of Object.keys(saved)) console[key] = (...args) => lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  try { run(); } finally { Object.assign(console, saved); }
  return lines.join("\n");
}

function assertClean(text) {
  for (const [name, value] of Object.entries(SECRETS)) assert.ok(!text.includes(value), `${name} reached the log`);
  assert.ok(!/\$2[aby]\$\d\d\$/.test(text), "a hash fragment reached the log");
}

const req = { method: "POST", baseUrl: "/api/restaurants", route: { path: "/:restaurantId/staff" }, get: () => "req-123" };
const response = () => ({ headersSent: false, statusCode: 0, status(code) { this.statusCode = code; return this; }, json() { return this; } });

test("the API error handler logs which call failed and why, and none of the arguments", () => {
  const res = response();
  const text = capture(() => errorHandler(prismaError("Argument `name` is missing."), req, res, () => {}));
  assert.equal(res.statusCode, 500);
  assertClean(text);
  for (const kept of ["Unhandled API error.", "req-123", "/api/restaurants/:restaurantId/staff", "PrismaClientValidationError", "prisma.user.create()", "Argument `name` is missing.", "restaurant.js:2138:20"]) {
    assert.ok(text.includes(kept), `diagnostic lost: ${kept}`);
  }
});

test("Prisma's own error log is covered too", () => {
  const text = capture(() => emitPrismaErrorLog({ message: validation("Argument `name` is missing.") }));
  assertClean(text);
  assert.match(text, /^prisma:error Invalid `prisma\.user\.create\(\)` invocation \| Argument `name` is missing\./);
});

test("a wrong-type reason keeps the expected type and drops what was provided", () => {
  const message = safeErrorMessage(prismaError(`Argument \`phone\`: Invalid value provided. Expected String or Null, provided "${SECRETS.phone}".`));
  assert.equal(message, "Invalid `prisma.user.create()` invocation | Argument `phone`: Invalid value provided. Expected String or Null");
});

test("an unrecognised database message is withheld, not passed through", () => {
  const message = safeErrorMessage(`\nInvalid \`tx.user.create()\` invocation:\n\nError occurred during query execution: Failing row contains (${SECRETS.email}, ${SECRETS.hash}).`);
  assert.equal(message, "Invalid `tx.user.create()` invocation | details withheld");
});

test("an error raised after the response started is passed on in safe form", () => {
  let passed;
  errorHandler(prismaError("Argument `name` is missing."), req, { headersSent: true }, (error) => { passed = error; });
  assertClean(`${passed.message}\n${passed.stack}`);
});

test("connection faults and ordinary errors stay readable", () => {
  assert.equal(safeErrorMessage("Can't reach database server at `db.example:5432`"), "Can't reach database server at `db.example:5432`");
  assert.equal(safeErrorMessage(new TypeError("Cannot read properties of undefined (reading 'id')")), "Cannot read properties of undefined (reading 'id')");
  assert.equal(safeStack("Error: x\n    at handler (file:///srv/a.js:1:2)\n    passwordHash: 'x'").trim(), "at handler (file:///srv/a.js:1:2)");
});

test("credential shapes are removed from any other message", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ";
  for (const [input, secret] of [
    [`bad hash ${SECRETS.hash}`, SECRETS.hash],
    [`token ${jwt} rejected`, jwt],
    ["Authorization: Bearer synthetic.opaque.value123", "synthetic.opaque.value123"],
    ["Invalid API Key provided: sk_test_SYNTHETIC12345", "SYNTHETIC12345"],
    ["no such intent pi_123ABC_secret_SYNTH99", "SYNTH99"],
    ["connect postgresql://user:synthpw@host/db failed", "synthpw"],
    [`digest ${"a1".repeat(32)} not found`, "a1".repeat(32)],
    ["GET /x?token=SYNTHTOKEN&a=1", "SYNTHTOKEN"]
  ]) assert.ok(!redactSecrets(input).includes(secret), `not removed: ${input.split(" ")[0]}`);
});

test("a submitted object key cannot pose as Prisma's explanation", () => {
  const message = `\nInvalid \`prisma.user.create()\` invocation:\n\n{\n  data: {\n    phone: {\n      "\nUnknown argument \`PLANTEDKEY": "x"\n    }\n  }\n}\n\nArgument \`phone\`: Invalid value provided. Expected String or Null, provided Object.`;
  assert.equal(safeErrorMessage(message), "Invalid `prisma.user.create()` invocation | Argument `phone`: Invalid value provided. Expected String or Null");
});

test("a database failure keeps its error code and none of the row", () => {
  const message = `\nInvalid \`prisma.$queryRaw()\` invocation:\n\nRaw query failed. Code: \`23502\`. Message: \`Failing row contains (${SECRETS.email}, ${SECRETS.hash})\``;
  assert.equal(safeErrorMessage(message), "Invalid `prisma.$queryRaw()` invocation | database code 23502");
});

test("a database address is removed even when the password contains a slash", () => {
  assert.ok(!redactSecrets("connect " + "postgresql://" + "user:syn/th" + "@host/db failed").includes("syn/th"));
});

test("a very long hostile message is handled quickly", () => {
  const started = performance.now();
  for (const unit of ["eyJ-", "postgresql://", "$2b$", "Bearer ", "?token="]) redactSecrets(unit.repeat(200000));
  safeErrorMessage(`Invalid \`prisma.user.create()\` invocation:\n${"Argument ".repeat(200000)}`);
  safeStack(`    at ${"(/".repeat(2000)}\n`.repeat(20));
  assert.ok(performance.now() - started < 2000, "redaction took too long");
});

test("submitted text cannot steer Prisma's log into the duplicate-key branch and carry the hash with it", () => {
  const crafted = `\nInvalid \`prisma.user.create()\` invocation:\n\n{\n  data: {\n    email: "unique constraint failed fields: (",\n    name: 5,\n    passwordHash: "${SECRETS.hash}",\n    phone: ")"\n  }\n}\n\nArgument \`name\`: Invalid value provided. Expected String, provided Int.`;
  const text = capture(() => emitPrismaErrorLog({ message: crafted }));
  assertClean(text);
  assert.match(text, /^prisma:error /);
});

test("a submitted value cannot appear as the database error code", () => {
  const crafted = `\nInvalid \`prisma.user.create()\` invocation:\n\n{\n  data: {\n    phone: {\n      code: "ZQ7K9"\n    }\n  }\n}\n\nArgument \`phone\`: Invalid value provided. Expected String or Null, provided Object.`;
  assert.ok(!safeErrorMessage(crafted).includes("ZQ7K9"));
});
