// End-of-day screen and cashier limit panel: helper rules, register routing, who sees what, and that the
// server's own sentence is what the manager reads. No database or network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canCloseBusinessDay, canEditCashierLimit, closeBody, dollarsToCents, isBusinessDateText, limitUpdateBody, money, previousBusinessDate, summarizeDay
} from "../apps/web/src/apps/pos/dayClose.js";
import { POS_EVENT, POS_WORKFLOW, posWorkflowReducer } from "../apps/web/src/apps/pos/stateMachine.js";
import { pinSessionAllows } from "../apps/api/src/services/posPinSessionScope.js";

const read = (path) => readFileSync(join(process.cwd(), path), "utf8");
const app = read("apps/web/src/App.jsx");
const screen = read("apps/web/src/apps/pos/DayCloseScreen.jsx");
const panel = read("apps/web/src/apps/restaurant/CashierLimit.jsx");
const screens = read("apps/web/src/apps/pos/PosWorkflowScreens.jsx");

test("who may close a day and who may change the limit", () => {
  for (const role of ["RESTAURANT_MANAGER", "RESTAURANT_OWNER", "TENANT_OWNER", "RESTAURANT_ADMIN"]) assert.equal(canCloseBusinessDay(role), true, role);
  for (const role of ["CASHIER", "SERVER", "KITCHEN_STAFF", "SUPER_ADMIN", "CUSTOMER", undefined]) assert.equal(canCloseBusinessDay(role), false, String(role));
  assert.equal(canEditCashierLimit("RESTAURANT_OWNER"), true);
  assert.equal(canEditCashierLimit("RESTAURANT_ADMIN"), true);
  assert.equal(canEditCashierLimit("RESTAURANT_MANAGER"), false, "the server lets only an owner or administrator change it");
  assert.equal(canEditCashierLimit("CASHIER"), false);
});

test("dollars become whole cents or are rejected, never rounded", () => {
  assert.equal(dollarsToCents("50"), 5000);
  assert.equal(dollarsToCents("50.5"), 5050);
  assert.equal(dollarsToCents(" 12.34 "), 1234);
  for (const bad of ["", "abc", "-1", "1.234", "1e3", "5,00", "$5", "99999999"]) assert.equal(dollarsToCents(bad), null, bad);
  assert.deepEqual(limitUpdateBody({ cashierDollars: "75", mfaCode: " 123 456 " }), { cashierLimitCents: 7500, mfaCode: "123456" });
  assert.deepEqual(limitUpdateBody({ managerDollars: "300" }), { managerLimitCents: 30000 });
  assert.deepEqual(limitUpdateBody({ cashierDollars: "40", managerDollars: "200" }), { cashierLimitCents: 4000, managerLimitCents: 20000 });
  assert.equal(limitUpdateBody({ cashierDollars: "7.555" }), null);
  assert.equal(limitUpdateBody({ cashierDollars: "40", managerDollars: "abc" }), null, "one unreadable value saves nothing");
  assert.equal(limitUpdateBody({}), null);
  assert.equal(money(5000), "$50.00");
  assert.equal(money(-250), "-$2.50");
});

test("the default date is yesterday and dates are validated", () => {
  assert.equal(previousBusinessDate(new Date(2026, 2, 1, 9, 0)), "2026-02-28");
  assert.equal(previousBusinessDate(new Date(2027, 0, 1, 0, 5)), "2026-12-31");
  assert.equal(isBusinessDateText("2026-03-09"), true);
  for (const bad of ["", "2026-3-9", "not-a-date", "2026-13-40", null]) assert.equal(isBusinessDateText(bad), false, String(bad));
});

const preview = (over = {}) => ({
  closed: false, closedAt: null,
  totals: { businessDate: "2026-03-09", sales: { count: 3, capturedCents: 4500, byTender: { CASH: 1500, CARD: 3000, OTHER: 0 } }, corrections: { count: 1, amountCents: -500 }, netCollectedCents: 4000 },
  reconciliation: { blockers: [], discrepancyCents: 0, unledgeredRefundCount: 0, balanced: true },
  ...over
});

test("the summary shows the server's numbers and blockers; a blocker cannot be closed over", () => {
  const ok = summarizeDay(preview());
  assert.deepEqual(ok.rows.find(([label]) => label === "Net collected"), ["Net collected", "$40.00"]);
  assert.equal(ok.canTryClose, true);
  const blocked = summarizeDay(preview({ reconciliation: { blockers: [{ code: "SHIFTS_OPEN", count: 2 }, { code: "SOMETHING_NEW", count: 1 }], discrepancyCents: 0 } }));
  assert.equal(blocked.canTryClose, false);
  assert.deepEqual(blocked.blockers.map((b) => b.label), ["Shifts still open", "SOMETHING_NEW"]);
  assert.equal(summarizeDay(preview({ closed: true })).canTryClose, false, "a closed day is never closed again");
  assert.equal(summarizeDay(null), null);
  assert.ok(!ok.rows.some(([label]) => label === "Unpaid orders voided"));
  const voided = summarizeDay(preview({ totals: { ...preview().totals, unpaidVoids: { count: 2, originalValueCents: 3100, financialImpactCents: 0 } } }));
  assert.deepEqual(voided.rows.find(([label]) => label === "Unpaid orders voided"), ["Unpaid orders voided", "2, $31.00 never collected"]);
  assert.deepEqual(voided.rows.find(([label]) => label === "Net collected"), ["Net collected", "$40.00"], "an unpaid void changes no money");
  assert.equal(summarizeDay(preview({ reconciliation: { blockers: [], discrepancyCents: 700 } })).discrepancyCents, 700);
});

test("the close request carries a note and acknowledgement only when the day does not reconcile", () => {
  assert.deepEqual(closeBody({ locationId: "loc1" }), { locationId: "loc1" });
  assert.deepEqual(closeBody({ discrepancyCents: 700, note: "  Provider refund  ", acknowledged: true }), { locationId: null, acknowledgeDiscrepancy: true, discrepancyNote: "Provider refund" });
  assert.equal(closeBody({ discrepancyCents: 700, note: "x", acknowledged: "yes" }).acknowledgeDiscrepancy, false, "only a real true acknowledges");
  assert.equal(closeBody({ discrepancyCents: 700, note: "x".repeat(900), acknowledged: true }).discrepancyNote.length, 500);
});

test("the end-of-day screen is reachable from register home and returns there", () => {
  const at = (value) => ({ value });
  const step = (value, type) => posWorkflowReducer(at(value), { type }).value;
  assert.equal(step(POS_WORKFLOW.REGISTER_HOME, POS_EVENT.VIEW_DAY_CLOSE), POS_WORKFLOW.DAY_CLOSE);
  assert.equal(step(POS_WORKFLOW.DAY_CLOSE, POS_EVENT.HOME), POS_WORKFLOW.REGISTER_HOME);
  assert.equal(step(POS_WORKFLOW.DAY_CLOSE, POS_EVENT.LOCK), POS_WORKFLOW.LOCKED);
  assert.equal(step(POS_WORKFLOW.LOCKED, POS_EVENT.VIEW_DAY_CLOSE), POS_WORKFLOW.LOCKED, "a locked register cannot jump to it");
});

test("the register shows End of day only to a manager or owner, and the screen refuses everyone else", () => {
  assert.match(app, /onDayClose=\{canCloseBusinessDay\(user\?\.role\)/);
  assert.match(screens, /onDayClose \? \[\{ label: "End of day"/);
  assert.match(screen, /if \(!canCloseBusinessDay\(role\)\)/);
  assert.match(screen, /data-testid="day-close-denied"/);
});

test("refusals and failures show the server's sentence and nothing is claimed closed on error", () => {
  assert.match(screen, /setError\(failure\?\.message \|\| "The day was not closed\."\)/);
  assert.match(screen, /setError\(failure\?\.message \|\| "The day could not be loaded\."\)/);
  const failed = screen.slice(screen.indexOf("async function confirmClose"), screen.indexOf("const differs"));
  assert.ok(failed.indexOf("setDone(") < failed.indexOf("catch"), "success text is set only on the success path");
  assert.match(screen, /Close \{date\}\? This cannot be undone\./, "closing asks for a second confirmation");
  assert.match(screen, /disabled=\{busy \|\| needsNote\}/, "a difference needs an acknowledgement and an explanation before the close button works");
  assert.match(app, /closeDay=\{\(date, body\) => posApi\(`\/business-day\/\$\{encodeURIComponent\(date\)\}\/close`, \{ method: "POST", body \}\)\}/);
});

test("the limits panel reads with a full sign-in, edits only for owners, sends the code once and shows the server's refusal", () => {
  assert.match(panel, /pos\/corrections\/limits`/);
  assert.match(panel, /api\(base, \{ token/);
  assert.match(panel, /data-testid="manager-limit-input"/);
  assert.match(panel, /canEditCashierLimit\(role\)/);
  // A wrong authenticator code answers 401; the owner must see the message, not be signed out.
  assert.match(panel, /method: "PUT"[^)]*clearOnUnauthorized: false/);
  assert.match(panel, /setMfaCode\(""\)/, "the authenticator code is cleared after every attempt");
  assert.match(panel, /failure\?\.message \|\| "The limits were not changed\."/);
  assert.match(panel, /Only an owner or administrator can change these limits\./);
  assert.match(app, /<CashierLimit apiOnline=\{apiOnline\} token=\{token\} restaurantId=\{restaurantId\} role=\{user\?\.role\}/);
  assert.doesNotMatch(panel + screen, /console\.(log|info|warn|error)|localStorage|sessionStorage/, "nothing here logs or stores a code or PIN");
});

test("a register PIN session can close a day and read the limit but can never change it or open the settings read", () => {
  const ctx = { restaurantId: "r1", restaurantSlug: "r-one" };
  assert.equal(pinSessionAllows({ method: "POST", path: "/api/restaurants/r1/pos/business-day/2026-03-09/close", ...ctx }), true);
  assert.equal(pinSessionAllows({ method: "GET", path: "/api/restaurants/r1/pos/business-day/2026-03-09", ...ctx }), true);
  assert.equal(pinSessionAllows({ method: "GET", path: "/api/restaurants/r1/pos/corrections/cashier-limit", ...ctx }), true);
  assert.equal(pinSessionAllows({ method: "PUT", path: "/api/restaurants/r1/pos/corrections/cashier-limit", ...ctx }), false);
  assert.equal(pinSessionAllows({ method: "GET", path: "/api/restaurants/r1/pos/corrections/cashier-limit/settings", ...ctx }), false);
  assert.equal(pinSessionAllows({ method: "POST", path: "/api/restaurants/r2/pos/business-day/2026-03-09/close", ...ctx }), false, "another restaurant's path is refused");
});
