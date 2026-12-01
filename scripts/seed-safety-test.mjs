import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertLocalSeedTarget } from "../apps/api/prisma/seed-guard.js";

const local = "postgresql://dev@127.0.0.1:5432/loohar_dev";
const remote = "postgresql://app:x@db.example.invalid:5432/postgres";

test("the seed accepts only a local database", () => {
  assert.doesNotThrow(() => assertLocalSeedTarget({ DATABASE_URL: local }));
  assert.doesNotThrow(() => assertLocalSeedTarget({ DATABASE_URL: "postgresql://dev@localhost/loohar_dev", DIRECT_URL: local }));
  for (const env of [
    {},
    { DATABASE_URL: remote },
    { DATABASE_URL: local, DIRECT_URL: remote },
    { DATABASE_URL: `${local}?host=db.example.invalid` },
    { DATABASE_URL: "postgresql://app@127.0.0.1.example.invalid/postgres" },
    { DATABASE_URL: "not a url" },
    { DATABASE_URL: local, NODE_ENV: "production" }
  ]) assert.throws(() => assertLocalSeedTarget(env), /Seed refused/, JSON.stringify(env));
});

test("the seed checks its target before anything else and writes no real administrator account", () => {
  const seed = readFileSync(new URL("../apps/api/prisma/seed.js", import.meta.url), "utf8");
  assert.ok(seed.indexOf("assertLocalSeedTarget();") > 0);
  assert.ok(seed.indexOf("assertLocalSeedTarget();") < seed.indexOf("new PrismaClient("));
  // The only platform administrator it may create or change is the local sample one.
  assert.equal((seed.match(/role: "SUPER_ADMIN"/g) || []).length, 2, "one create and one update");
  assert.deepEqual([...new Set(seed.match(/admin@[a-z.]+/g))], ["admin@platform.local"]);
  assert.ok(!/subash/i.test(seed));
});
