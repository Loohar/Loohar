// Regression tests for money defects found in the integration review. Local disposable database only.
//   LOOHAR_TEST_DATABASE_URL=postgresql://user@127.0.0.1:5432/db node scripts/financial-integrity-db-test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";

const url = process.env.LOOHAR_TEST_DATABASE_URL || "";
if (!url) { console.log("SKIP: LOOHAR_TEST_DATABASE_URL is not set"); process.exit(0); }
if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("Local database only.");
Object.assign(process.env, { DATABASE_URL: url, DIRECT_URL: url, NODE_ENV: "test", EMAIL_PROVIDER: "console", JWT_SECRET: "test-only", REFRESH_TOKEN_SECRET: "test-only-2" });
const src = new URL("../apps/api/src", import.meta.url).href;
const { prisma } = await import(`${src}/config/prisma.js`);
const tipS = await import(`${src}/services/tipAdjustmentService.js`);
const pos = await import(`${src}/services/posService.js`);
const bd = await import(`${src}/services/businessDayService.js`);
const led = await import(`${src}/services/correctionLedgerService.js`);
const op = await import(`${src}/modules/orderPayments/orderPaymentService.js`);
const run="fi"+Date.now().toString(36); let n=0;
const owner={role:"RESTAURANT_OWNER"};
async function tenant(){const k=run+(++n);const r=await prisma.restaurant.create({data:{name:k,slug:k,status:"ACTIVE",tenantClassification:"INTERNAL_DEVELOPMENT",timezone:"UTC"}});
 const u=await prisma.user.create({data:{email:k+"@e.test",passwordHash:"x",name:"a",role:"RESTAURANT_MANAGER",restaurantId:r.id}});
 const c=await prisma.customer.create({data:{restaurantId:r.id,name:"g",email:"g"+k+"@e.test"}});return{r,u,c}}
async function order(t){const k=run+"o"+(++n);return prisma.order.create({data:{restaurantId:t.r.id,customerId:t.c.id,orderNumber:k,type:"PICKUP",status:"PENDING",subtotalCents:2000,totalCents:2000,payment:{create:{amountCents:2000,restaurantNetCents:2000,status:"PENDING"}}},include:{payment:true,restaurantOrderPayment:true,items:true}})}
async function till(t){const d=await prisma.cashDrawer.create({data:{restaurantId:t.r.id,name:"d"+(++n),status:"OPEN"}});
 const s=await prisma.employeeShift.create({data:{restaurantId:t.r.id,employeeUserId:t.u.id,cashDrawerId:d.id}});
 const dev=await prisma.posDevice.create({data:{restaurantId:t.r.id,name:"dev"+n,deviceType:"REGISTER",fingerprintHash:"f"+run+n}}).catch(e=>({id:null}));return{d,s,dev}}
const cash=(t,o,k,total)=>prisma.$transaction(tx=>pos.settleCashOrderTransaction({tx,restaurantId:t.r.id,user:t.u,order:o,device:k.dev,shift:k.s,cashDrawer:k.d,settlement:{cashAppliedCents:total,cashTenderedCents:total,changeDueCents:0},cashTender:{}}));
const today=new Date().toISOString().slice(0,10);
const preview=(t)=>bd.previewBusinessDay({restaurantId:t.r.id,user:owner,businessDate:today});
const card=(t,o,extra={})=>prisma.restaurantOrderPayment.create({data:{restaurantId:t.r.id,orderId:o.id,provider:"STRIPE_CONNECT",status:"PAID",paidAt:new Date(),subtotalCents:2000,discountCents:0,taxableAmountCents:2000,taxCents:0,deliveryFeeCents:0,restaurantTipCents:0,driverTipCents:0,totalCents:2000,platformFeeCents:0,restaurantGrossCents:2000,restaurantNetCents:2000,providerPaymentIntentId:"pi_"+o.id,...extra}});

after(() => prisma.$disconnect());
const fresh = (id) => prisma.order.findUnique({ where: { id }, include: { payment: true, restaurantOrderPayment: true, items: true } });

test("a tip chosen before payment is counted once in the day totals", async () => {
  const t = await tenant(), o = await order(t), k = await till(t);
  await tipS.setTipBeforePayment({ orderId: o.id, body: { tipCents: 300 } });
  const paid = await fresh(o.id);
  await cash(t, paid, k, paid.totalCents);
  const v = await preview(t);
  assert.equal(v.totals.netCollectedCents, v.totals.sales.capturedCents);
});

test("a late retry of an older tip request does not undo the newer tip", async () => {
  const t = await tenant(), o = await order(t);
  const go = (tipCents, idempotencyKey) => tipS.setTipBeforePayment({ orderId: o.id, body: { tipCents }, idempotencyKey });
  await go(300, "key-first-00000000000");
  await go(500, "key-second-0000000000");
  assert.equal((await go(300, "key-first-00000000000")).replayed, true);
  assert.equal((await fresh(o.id)).tipCents, 500);
});

test("a failed refund does not reduce the day totals", async () => {
  const t = await tenant(), o = await order(t), p = await card(t, o);
  const refund = await prisma.restaurantRefund.create({ data: { restaurantId: t.r.id, orderPaymentId: p.id, provider: "STRIPE_CONNECT", status: "FAILED", amountCents: 800 } });
  await prisma.$transaction((tx) => led.appendCorrection(tx, { restaurantId: t.r.id, kind: "REFUND_PARTIAL", orderPaymentId: p.id, refundId: refund.id, idempotencyKey: `${run}-failed`, request: {}, reasonCode: "OTHER_WITH_NOTE", amountCents: -800, before: {}, after: {}, status: "PROCESSING", businessDate: new Date(today), postedBusinessDate: new Date(today), createdByUserId: t.u.id }));
  await led.settleCorrectionForRefund(prisma, refund.id, "FAILED");
  assert.equal((await preview(t)).totals.netCollectedCents, 2000);
});

test("opposite differences do not cancel each other", () => {
  assert.equal(bd.reconcile({ unledgeredRefunds: [{ amountCents: 500 }], drawerDiscrepancyCents: -500 }).balanced, false);
  assert.equal(bd.reconcile({ drawerDiscrepancyCents: 0, drawerAbsoluteCents: 1000 }).discrepancyCents, 1000);
});

test("cash cannot overwrite a paid card payment", async () => {
  const t = await tenant(), o = await order(t), k = await till(t), p = await card(t, o);
  await assert.rejects(cash(t, o, k, 2000), { code: "POS_ORDER_ALREADY_PAID" });
  assert.equal((await prisma.restaurantOrderPayment.findUnique({ where: { id: p.id } })).provider, "STRIPE_CONNECT");
});

test("a cash sale cannot change a drawer whose shift has just closed", async () => {
  const t = await tenant(), o = await order(t), k = await till(t);
  await prisma.employeeShift.update({ where: { id: k.s.id }, data: { status: "CLOSED", closedAt: new Date() } });
  await prisma.cashDrawer.update({ where: { id: k.d.id }, data: { status: "CLOSED", currentBalanceCents: 1000 } });
  await assert.rejects(cash(t, o, k, 2000), { code: "POS_SHIFT_ALREADY_CLOSED" });
  assert.equal((await prisma.cashDrawer.findUnique({ where: { id: k.d.id } })).currentBalanceCents, 1000);
});

test("late refund events do not downgrade a refund or a payment", async () => {
  const t = await tenant(), o = await order(t), p = await card(t, o);
  const refund = await prisma.restaurantRefund.create({ data: { restaurantId: t.r.id, orderPaymentId: p.id, provider: "STRIPE_CONNECT", status: "SUCCEEDED", amountCents: 800, providerRefundId: `re_${run}` } });
  const hook = (type, object, id) => op.handleStripeConnectWebhook({ id: run + Date.now() + id, type, data: { object: { metadata: { orderPaymentId: p.id }, ...object } } });
  await hook("refund.created", { id: `re_${run}`, status: "pending", amount: 800 }, "g1");
  assert.equal((await prisma.restaurantRefund.findUnique({ where: { id: refund.id } })).status, "SUCCEEDED");
  await hook("charge.refunded", { id: "ch", amount_refunded: 2000 }, "g2");
  await hook("charge.refunded", { id: "ch", amount_refunded: 800 }, "g3");
  assert.equal((await prisma.restaurantOrderPayment.findUnique({ where: { id: p.id } })).status, "REFUNDED");
});

test("a refund raised at the payment provider reaches the correction ledger once", async () => {
  const t = await tenant(), o = await order(t), p = await card(t, o);
  const hook = (status, id) => op.handleStripeConnectWebhook({ id: `${run}-${Date.now()}-${id}`, type: "refund.updated", data: { object: { id: `re_ext_${o.id}`, status, amount: 700, metadata: { orderPaymentId: p.id } } } });
  await hook("succeeded", "m1");
  await hook("succeeded", "m2");
  const rows = await prisma.financialCorrectionEntry.findMany({ where: { orderPaymentId: p.id } });
  assert.deepEqual(rows.map((r) => [r.kind, r.amountCents, r.status, r.actorType]), [["REFUND_PARTIAL", -700, "COMPLETED", "SYSTEM"]]);
  const v = await preview(t);
  assert.equal(v.totals.netCollectedCents, 1300);
  assert.equal(v.reconciliation.unledgeredRefundCount, 0);
});

for (const [final, ledger, net] of [["failed", "FAILED", 2000], ["succeeded", "COMPLETED", 1300]]) {
  test(`a pending provider refund that later has ${final} is reflected in the ledger`, async () => {
    const t = await tenant(), o = await order(t), p = await card(t, o);
    const hook = (status) => op.handleStripeConnectWebhook({ id: `${run}-${o.id}-${status}`, type: "refund.updated", data: { object: { id: `re_late_${o.id}`, status, amount: 700, metadata: { orderPaymentId: p.id } } } });
    await hook("pending");
    await hook(final);
    const rows = await prisma.financialCorrectionEntry.findMany({ where: { orderPaymentId: p.id } });
    assert.deepEqual(rows.map((r) => r.status), [ledger]);
    assert.equal((await preview(t)).totals.netCollectedCents, net);
  });
}

test("a dispute removes money once, a won dispute returns it once, in any order, for the right account only", async () => {
  const t = await tenant(), o = await order(t), p = await card(t, o);
  await prisma.restaurantMerchantAccount.create({ data: { restaurantId: t.r.id, provider: "STRIPE_CONNECT", stripeAccountId: `acct_${t.r.id}` } });
  let n = 0;
  const hook = (type, account = `acct_${t.r.id}`) => op.handleStripeConnectWebhook({ id: `${run}-dp-${o.id}-${n += 1}`, type, account, data: { object: { id: `dp_${o.id}`, object: "dispute", payment_intent: p.providerPaymentIntentId, amount: 900, status: "needs_response", reason: "fraudulent" } } });
  await hook("charge.dispute.funds_withdrawn", "acct_someone_else");
  assert.equal((await preview(t)).totals.netCollectedCents, 2000, "another account's event changes nothing");
  await hook("charge.dispute.funds_withdrawn");
  await hook("charge.dispute.funds_withdrawn");
  assert.equal((await preview(t)).totals.netCollectedCents, 1100);
  await hook("charge.dispute.funds_reinstated");
  await hook("charge.dispute.funds_reinstated");
  assert.equal((await preview(t)).totals.netCollectedCents, 2000);
  const rows = await prisma.financialCorrectionEntry.findMany({ where: { orderPaymentId: p.id }, orderBy: { createdAt: "asc" } });
  assert.deepEqual(rows.map((r) => [r.kind, r.amountCents]), [["CHARGEBACK_ADJUSTMENT", -900], ["CHARGEBACK_REVERSAL", 900]]);
});

test("card refunds and refund approvals are refused inside a support session", () => {
  const routes = readFileSync(new URL("../apps/api/src/routes/orderPayments.js", import.meta.url), "utf8");
  assert.match(routes, /"\/refund", requireAuth, forbidInSupportSession,/);
  assert.match(routes, /"\/refund-approvals", requireAuth, forbidInSupportSession,/);
});
