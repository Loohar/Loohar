// A register sale counts as passed only when its order, payment, cash, drawer and audit records agree.
// Local disposable database only.
//   LOOHAR_TEST_DATABASE_URL=... node scripts/verify-register-sale.mjs <orderNumber> "<cashier name>"
const url = process.env.LOOHAR_TEST_DATABASE_URL || "";
if (!["127.0.0.1", "localhost"].includes(new URL(url).hostname)) throw new Error("Local disposable database only.");
Object.assign(process.env, { DATABASE_URL: url, DIRECT_URL: url, NODE_ENV: "test" });
const { prisma } = await import("../apps/api/src/config/prisma.js");
const [orderNumber, cashier] = process.argv.slice(2);
let failed = 0;
const check = (name, ok, got) => { if (!ok) failed += 1; console.log(`${ok ? "PASS" : "FAIL"} ${name}${got === undefined ? "" : ` (${got})`}`); };

const order = await prisma.order.findFirst({ where: { orderNumber } });
check("order exists", Boolean(order), orderNumber);
if (order) {
  const payments = await prisma.restaurantOrderPayment.findMany({ where: { orderId: order.id } });
  const [payment] = payments;
  check("exactly one payment, PAID, equal to the order total", payments.length === 1 && payment.status === "PAID" && payment.totalCents === order.totalCents, `${payments.length} ${payment?.status} ${payment?.totalCents}/${order.totalCents}`);
  check("order is queued for the kitchen", order.status === "PENDING", order.status);
  const cash = await prisma.cashLedgerEntry.findMany({ where: { orderId: order.id } });
  const net = cash.reduce((sum, row) => sum + row.amountCents, 0);
  check("cash ledger nets to the order total", net === order.totalCents, `${cash.map((r) => `${r.entryType} ${r.amountCents}`).join(", ")}`);
  const person = await prisma.user.findFirst({ where: { name: cashier, restaurantId: order.restaurantId } });
  check("every cash row is attributed to the cashier", cash.length > 0 && cash.every((r) => r.actorUserId === person?.id));
  const shift = await prisma.employeeShift.findFirst({ where: { id: cash[0]?.shiftId || "" } });
  check("the cashier's own shift and drawer", shift?.employeeUserId === person?.id && cash.every((r) => r.cashDrawerId === shift?.cashDrawerId));
  const drawer = await prisma.cashDrawer.findFirst({ where: { id: shift?.cashDrawerId || "" } });
  const session = await prisma.cashDrawerSession.findFirst({ where: { cashDrawerId: drawer?.id || "" } });
  check("drawer balance is the opening cash plus this sale", drawer?.currentBalanceCents === (session?.openingCashCents ?? 0) + order.totalCents, `${drawer?.currentBalanceCents} = ${session?.openingCashCents} + ${order.totalCents}`);
  const audit = await prisma.auditLog.findMany({ where: { restaurantId: order.restaurantId, actorUserId: person?.id, createdAt: { gte: new Date(order.createdAt.getTime() - 120_000), lte: new Date(order.createdAt.getTime() + 120_000) } } });
  const actions = new Set(audit.map((a) => a.action));
  for (const action of ["pos.order.submitted", "pos.payment.cash.accepted"]) check(`audit ${action} by the cashier`, actions.has(action));
}
console.log(failed ? `${failed} check(s) failed` : "sale verified");
await prisma.$disconnect();
process.exit(failed ? 1 : 0);
