import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import test from "node:test";
import express from "express";
import cspReportRoutes from "../apps/api/src/routes/cspReport.js";
import { summarizeCspReports } from "../apps/api/src/services/cspReport.js";

test("a legacy report keeps only the directive, the blocked origin and the page path", () => {
  const out = summarizeCspReports({ "csp-report": { "document-uri": "https://app.loohar.com/order/abc?token=SECRET#frag", "violated-directive": "script-src-elem", "effective-directive": "script-src-elem", "blocked-uri": "https://evil.example/x.js?k=SECRET", disposition: "report", "script-sample": "alert(document.cookie)" } });
  assert.deepEqual(out, [{ directive: "script-src-elem", blocked: "https://evil.example", page: "/order/abc", disposition: "report" }]);
  assert.ok(!JSON.stringify(out).includes("SECRET"));
});
test("a Reporting API array is accepted, capped at 10, and bad entries are dropped", () => {
  const entry = { type: "csp-violation", body: { documentURL: "https://x.test/a", effectiveDirective: "img-src", blockedURL: "inline", disposition: "enforce" } };
  assert.equal(summarizeCspReports(Array.from({ length: 50 }, () => entry)).length, 10);
  assert.deepEqual(summarizeCspReports([entry, null, 5, { body: { effectiveDirective: "<script>" } }]).map((x) => x.blocked), ["inline"]);
});
test("hostile values never pass through", () => {
  const [v] = summarizeCspReports({ "csp-report": { "effective-directive": "connect-src", "blocked-uri": "javascript:alert(1)", "document-uri": "not a url", disposition: "<b>" } });
  assert.equal(v.blocked, "javascript"); assert.equal(v.page, "unparsed"); assert.equal(v.disposition, "report");
});

async function withServer(fn) {
  const app = express(); app.use("/api", cspReportRoutes);
  const server = http.createServer(app); await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const logs = []; const original = console.warn; console.warn = (m) => logs.push(m);
  try { await fn(`http://127.0.0.1:${server.address().port}`, logs); } finally { console.warn = original; server.close(); }
}
const post = (base, body, type = "application/csp-report") => fetch(`${base}/api/csp-report`, { method: "POST", headers: { "Content-Type": type }, body });

test("the endpoint answers 204, logs one sanitized line, and ignores malformed or oversized bodies", async () => {
  await withServer(async (base, logs) => {
    const good = JSON.stringify({ "csp-report": { "document-uri": "https://staging.loohar.com/admin?x=1", "effective-directive": "style-src", "blocked-uri": "https://cdn.test/a.css?y=2" } });
    assert.equal((await post(base, good)).status, 204);
    assert.equal(logs.length, 1);
    const line = JSON.parse(logs[0]); assert.equal(line.event, "csp.violation"); assert.equal(line.blocked, "https://cdn.test"); assert.equal(line.page, "/admin");
    assert.equal((await post(base, "{not json")).status, 204);
    assert.equal((await post(base, JSON.stringify({ pad: "x".repeat(40000) }))).status, 204);
    assert.equal(logs.length, 1, "nothing is logged for bad bodies");
  });
});
test("a flood is limited: every request still gets 204 but logging stops", async () => {
  await withServer(async (base, logs) => {
    const body = JSON.stringify({ "csp-report": { "effective-directive": "img-src", "blocked-uri": "https://a.test/x" } });
    for (let i = 0; i < 45; i++) assert.equal((await post(base, body)).status, 204);
    assert.ok(logs.length > 0 && logs.length <= 30, `logged ${logs.length}`); // the limiter is shared with the previous test, so fewer than 30 remain
  });
});
test("the web policy is report-only, restrictive, and has no unsafe-eval or script unsafe-inline", () => {
  const config = JSON.parse(readFileSync(new URL("../apps/web/vercel.json", import.meta.url), "utf8"));
  const headers = config.headers.flatMap((h) => h.headers);
  const ro = headers.find((h) => h.key === "Content-Security-Policy-Report-Only")?.value || "";
  const enforced = headers.find((h) => h.key === "Content-Security-Policy")?.value || "";
  assert.equal(enforced, "frame-ancestors 'self'", "the enforced policy is unchanged in this step");
  for (const d of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "report-uri /api/csp-report"]) assert.ok(ro.includes(d), d);
  const script = ro.split(";").map((x) => x.trim()).find((x) => x.startsWith("script-src")) || "";
  assert.ok(!/unsafe-eval|unsafe-inline|\*/.test(script), script);
  assert.ok(!/unsafe-eval/.test(ro));
});
