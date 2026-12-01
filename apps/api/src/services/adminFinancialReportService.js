// Platform administrator view of restaurant sales.
//
// This is the restaurants' own money. Loohar subscription billing and hardware sales are never read
// here. Every figure is computed from stored payment, refund, tax, order, shift and cash ledger rows.
//
// Basis: a sale counts on the local day its payment was taken (paidAt); a refund counts on the local
// day it was completed, even when the sale is older. Nothing here writes to the database.
import { prisma } from "../config/prisma.js";
import { paymentMethod } from "./basicReportingService.js";
import { refundTaxShareCents } from "./cashRefundService.js";
import { addDays, bucketKey, isReportDay, localDay, localRange, REPORT_GROUPS } from "./reportTime.js";
import { TEMPORARY_TEST_TAX_PROVIDER } from "./temporaryTestTax.js";

const SETTLED = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"];
const CLOSED_ORDER = ["CANCELLED", "REJECTED"];
const TEST_CLASSIFICATIONS = ["INTERNAL_DEVELOPMENT", "DEMO"];
const DEFAULT_TIMEZONE = "America/Denver";
export const MAX_REPORT_ROWS = 50000;
const MAX_RANGE_DAYS = 366 * 5;
const MAX_HOURLY_DAYS = 31;
const MAX_LISTED = 100;

function fail(message, code, status = 400) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

const sum = (rows, pick) => rows.reduce((total, row) => total + (Number(pick(row)) || 0), 0);

export function resolveReportDays({ from, to, timezone, now = new Date() }) {
  const today = localDay(now, timezone);
  const toDay = to || from || today;
  const fromDay = from || toDay;
  if (!isReportDay(fromDay) || !isReportDay(toDay)) throw fail("Dates must look like 2026-09-18.", "REPORT_DAY_INVALID");
  if (fromDay > toDay) throw fail("The start date is after the end date.", "REPORT_RANGE_INVALID");
  if (addDays(fromDay, MAX_RANGE_DAYS) < toDay) throw fail("Choose a range of five years or less.", "REPORT_RANGE_TOO_LARGE");
  return { fromDay, toDay };
}

// What one refund returned, split the way the sale was made up. Each part is computed from running
// totals, so any series of partial refunds adds back to exactly the original parts.
export function refundAllocation(payment, refundedBeforeCents, refundCents) {
  const share = (part) => refundTaxShareCents({ taxCents: part, totalCents: payment.totalCents, refundedBeforeCents, refundCents });
  const restaurantTip = payment.restaurantTipCents || 0;
  const driverTip = payment.driverTipCents || 0;
  const goods = (payment.subtotalCents || 0) - (payment.discountCents || 0);
  const fees = payment.totalCents - goods - (payment.taxCents || 0) - restaurantTip - driverTip;
  const taxCents = share(payment.taxCents || 0);
  const tipCents = share(restaurantTip) + share(driverTip);
  const feeCents = share(fees);
  return { taxCents, tipCents, feeCents, salesCents: refundCents - taxCents - tipCents - feeCents };
}

const refundDate = (refund) => refund.completedAt || refund.processedAt || refund.createdAt;
const saleDate = (payment) => payment.paidAt || payment.createdAt;

function withAllocations(refunds) {
  const refundedSoFar = new Map();
  return [...refunds]
    .sort((a, b) => refundDate(a) - refundDate(b) || String(a.id).localeCompare(String(b.id)))
    .map((refund) => {
      const before = refundedSoFar.get(refund.orderPaymentId) || 0;
      refundedSoFar.set(refund.orderPaymentId, before + refund.amountCents);
      return { ...refund, allocation: refundAllocation(refund.orderPayment, before, refund.amountCents) };
    });
}

const paymentSelect = {
  id: true, restaurantId: true, orderId: true, provider: true, status: true, currency: true, quoteJson: true,
  subtotalCents: true, discountCents: true, taxCents: true, deliveryFeeCents: true, serviceFeeCents: true,
  restaurantTipCents: true, driverTipCents: true, totalCents: true, paidAt: true, createdAt: true,
  order: {
    select: {
      id: true, orderNumber: true, status: true, type: true, locationId: true, totalCents: true,
      customer: { select: { name: true } },
      taxSnapshot: { select: { provider: true, taxRateBps: true, taxableAmountCents: true, taxCents: true } }
    }
  }
};

function paidWithin(range) {
  return { OR: [{ paidAt: { gte: range.from, lt: range.to } }, { paidAt: null, createdAt: { gte: range.from, lt: range.to } }] };
}

// Sales and refunds inside one UTC range. A refund brings every earlier refund of the same sale with
// it, which the allocation needs.
async function loadMoney({ restaurantWhere, locationId, range }) {
  const locationFilter = locationId ? { order: { locationId } } : {};
  const [payments, refundsInRange] = await Promise.all([
    prisma.restaurantOrderPayment.findMany({
      where: { ...restaurantWhere, status: { in: SETTLED }, ...paidWithin(range), ...locationFilter },
      select: paymentSelect,
      take: MAX_REPORT_ROWS + 1
    }),
    prisma.restaurantRefund.findMany({
      where: {
        ...restaurantWhere,
        status: "SUCCEEDED",
        OR: [
          { completedAt: { gte: range.from, lt: range.to } },
          { completedAt: null, createdAt: { gte: range.from, lt: range.to } }
        ],
        ...(locationId ? { orderPayment: { order: { locationId } } } : {})
      },
      select: { orderPaymentId: true },
      take: MAX_REPORT_ROWS + 1
    })
  ]);
  if (payments.length > MAX_REPORT_ROWS || refundsInRange.length > MAX_REPORT_ROWS) {
    throw fail("This range holds too many records for one report. Choose a shorter range.", "REPORT_TOO_MANY_ROWS", 422);
  }
  const refundedPaymentIds = [...new Set(refundsInRange.map((refund) => refund.orderPaymentId))];
  const history = refundedPaymentIds.length
    ? await prisma.restaurantRefund.findMany({
      where: { orderPaymentId: { in: refundedPaymentIds }, status: "SUCCEEDED" },
      include: { orderPayment: { select: paymentSelect } }
    })
    : [];
  const refunds = withAllocations(history).filter((refund) => refundDate(refund) >= range.from && refundDate(refund) < range.to);
  return { payments, refunds };
}

export function totalsFor(payments, refunds) {
  const cash = payments.filter((payment) => paymentMethod(payment) === "POS_CASH");
  const card = payments.filter((payment) => payment.provider !== "MANUAL");
  const grossSalesCents = sum(payments, (p) => p.subtotalCents);
  const discountCents = sum(payments, (p) => p.discountCents);
  const refundedSalesCents = sum(refunds, (r) => r.allocation.salesCents);
  const taxCollectedCents = sum(payments, (p) => p.taxCents);
  const taxRefundedCents = sum(refunds, (r) => r.allocation.taxCents);
  const restaurantTipsCents = sum(payments, (p) => p.restaurantTipCents);
  const driverTipsCents = sum(payments, (p) => p.driverTipCents);
  const collectedCents = sum(payments, (p) => p.totalCents);
  const refundedCents = sum(refunds, (r) => r.amountCents);
  const cashSalesCents = sum(cash, (p) => p.totalCents);
  const cashRefundsCents = sum(refunds.filter((r) => paymentMethod(r.orderPayment) === "POS_CASH"), (r) => r.amountCents);
  const cardSalesCents = sum(card, (p) => p.totalCents);
  return {
    saleCount: payments.length,
    grossSalesCents,
    discountCents,
    refundedSalesCents,
    netSalesCents: grossSalesCents - discountCents - refundedSalesCents,
    feeCents: collectedCents - grossSalesCents + discountCents - taxCollectedCents - restaurantTipsCents - driverTipsCents,
    taxCollectedCents,
    taxRefundedCents,
    netTaxCents: taxCollectedCents - taxRefundedCents,
    restaurantTipsCents,
    driverTipsCents,
    tipsCents: restaurantTipsCents + driverTipsCents,
    tipsRefundedCents: sum(refunds, (r) => r.allocation.tipCents),
    collectedCents,
    refundCount: refunds.length,
    refundedCents,
    netCollectedCents: collectedCents - refundedCents,
    cashSaleCount: cash.length,
    cashSalesCents,
    cashRefundsCents,
    netCashCents: cashSalesCents - cashRefundsCents,
    cardSaleCount: card.length,
    cardSalesCents,
    otherSalesCents: collectedCents - cashSalesCents - cardSalesCents
  };
}

function groupBy(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
}

function seriesFor(payments, refunds, timezone, group) {
  const sales = groupBy(payments, (payment) => bucketKey(saleDate(payment), timezone, group));
  const returns = groupBy(refunds, (refund) => bucketKey(refundDate(refund), timezone, group));
  return [...new Set([...sales.keys(), ...returns.keys()])].sort()
    .map((period) => ({ period, ...totalsFor(sales.get(period) || [], returns.get(period) || []) }));
}

function taxByRate(payments) {
  const groups = groupBy(payments, (p) => `${p.order?.taxSnapshot?.provider || "NOT_RECORDED"}|${p.order?.taxSnapshot?.taxRateBps ?? ""}`);
  return [...groups.values()].map((rows) => {
    const snapshot = rows[0].order?.taxSnapshot;
    return {
      provider: snapshot?.provider || "NOT_RECORDED",
      rateBps: snapshot?.taxRateBps ?? null,
      testing: snapshot?.provider === TEMPORARY_TEST_TAX_PROVIDER,
      saleCount: rows.length,
      taxableCents: sum(rows, (r) => r.order?.taxSnapshot?.taxableAmountCents),
      taxCents: sum(rows, (r) => r.taxCents)
    };
  }).sort((a, b) => b.taxCents - a.taxCents);
}

const cashierIdOf = (payment) => payment.quoteJson?.cashTender?.cashierUserId || null;

async function employeeSales(payments, refunds) {
  const sales = groupBy(payments, cashierIdOf);
  const processed = groupBy(refunds, (refund) => refund.requestedByUserId || null);
  const ids = [...new Set([...sales.keys(), ...processed.keys()])];
  const names = await userNames(ids);
  return ids.map((id) => {
    const rows = sales.get(id) || [];
    const returned = processed.get(id) || [];
    return {
      userId: id,
      name: id ? names.get(id) || "Removed account" : "Not recorded (online or card)",
      saleCount: rows.length,
      collectedCents: sum(rows, (p) => p.totalCents),
      taxCents: sum(rows, (p) => p.taxCents),
      tipsCents: sum(rows, (p) => (p.restaurantTipCents || 0) + (p.driverTipCents || 0)),
      refundsProcessedCount: returned.length,
      refundsProcessedCents: sum(returned, (r) => r.amountCents)
    };
  }).sort((a, b) => b.collectedCents - a.collectedCents);
}

async function userNames(ids) {
  const wanted = ids.filter(Boolean);
  if (!wanted.length) return new Map();
  const users = await prisma.user.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } });
  return new Map(users.map((user) => [user.id, user.name]));
}

// Disagreements between records that should say the same thing. An empty list means these particular
// checks passed for the sales and refunds in the range, nothing more.
async function integrityChecks({ restaurantId, payments, refunds, locationId, range }) {
  const findings = [];
  const add = (code, message, orderNumbers) => {
    if (orderNumbers.length) findings.push({ code, message, count: orderNumbers.length, orderNumbers: orderNumbers.slice(0, 10) });
  };
  const number = (payment) => payment.order?.orderNumber || payment.orderId;

  add("TAX_RECORD_MISSING", "A sale with tax has no stored tax record.",
    payments.filter((p) => p.taxCents > 0 && !p.order?.taxSnapshot).map(number));
  add("TAX_RECORD_MISMATCH", "The stored tax record does not equal the tax on the payment.",
    payments.filter((p) => p.order?.taxSnapshot && p.order.taxSnapshot.taxCents !== p.taxCents).map(number));
  add("ORDER_TOTAL_MISMATCH", "The order total does not equal the amount paid.",
    payments.filter((p) => p.order && p.order.totalCents !== p.totalCents).map(number));
  add("SALE_PARTS_MISMATCH", "Subtotal, discount, tax, tips and fees do not add up to the total.",
    payments.filter((p) => p.subtotalCents - p.discountCents + p.taxCents + p.deliveryFeeCents + p.serviceFeeCents + p.restaurantTipCents + p.driverTipCents !== p.totalCents).map(number));

  const cashPayments = new Map();
  for (const payment of [...payments, ...refunds.map((refund) => refund.orderPayment)]) {
    if (paymentMethod(payment) === "POS_CASH") cashPayments.set(payment.id, payment);
  }
  if (cashPayments.size) {
    const orderIds = [...cashPayments.values()].map((payment) => payment.orderId);
    const [ledger, allRefunds] = await Promise.all([
      prisma.cashLedgerEntry.groupBy({ by: ["orderId", "entryType"], where: { restaurantId, orderId: { in: orderIds } }, _sum: { amountCents: true } }),
      prisma.restaurantRefund.groupBy({ by: ["orderPaymentId"], where: { restaurantId, status: "SUCCEEDED", orderPaymentId: { in: [...cashPayments.keys()] } }, _sum: { amountCents: true } })
    ]);
    const ledgerSum = new Map(ledger.map((row) => [`${row.orderId}|${row.entryType}`, row._sum.amountCents || 0]));
    const refundSum = new Map(allRefunds.map((row) => [row.orderPaymentId, row._sum.amountCents || 0]));
    const rows = [...cashPayments.values()];
    add("CASH_LEDGER_SALE_MISMATCH", "The cash drawer ledger does not match a cash sale.",
      rows.filter((p) => (ledgerSum.get(`${p.orderId}|SALE_CASH`) || 0) !== p.totalCents).map(number));
    add("CASH_LEDGER_REFUND_MISMATCH", "The cash drawer ledger does not match the cash refunded.",
      rows.filter((p) => -(ledgerSum.get(`${p.orderId}|REFUND_CASH`) || 0) !== (refundSum.get(p.id) || 0)).map(number));
  }

  const marked = payments.filter((p) => ["REFUNDED", "PARTIALLY_REFUNDED"].includes(p.status));
  const withRefundRows = marked.length
    ? new Set((await prisma.restaurantRefund.findMany({ where: { orderPaymentId: { in: marked.map((p) => p.id) }, status: "SUCCEEDED" }, select: { orderPaymentId: true } })).map((r) => r.orderPaymentId))
    : new Set();
  add("REFUND_RECORD_MISSING", "A sale is marked refunded but has no refund record.", marked.filter((p) => !withRefundRows.has(p.id)).map(number));
  add("CANCELLED_BUT_PAID", "A cancelled or rejected order still holds money.",
    payments.filter((p) => p.status !== "REFUNDED" && CLOSED_ORDER.includes(p.order?.status)).map(number));

  const orphaned = await prisma.payment.findMany({
    where: { status: "PAID", paidAt: { gte: range.from, lt: range.to }, order: { restaurantId, ...(locationId ? { locationId } : {}), restaurantOrderPayment: null } },
    select: { order: { select: { orderNumber: true } } },
    take: 200
  });
  add("PAYMENT_NOT_IN_REPORT", "An older-style payment has no restaurant payment record and is not counted above.", orphaned.map((p) => p.order.orderNumber));
  return findings;
}

async function restaurantAndLocation(restaurantId, locationId) {
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: String(restaurantId || "") },
    select: { id: true, name: true, businessName: true, slug: true, status: true, timezone: true, tenantClassification: true, locations: { select: { id: true, name: true, timezone: true, active: true } } }
  });
  if (!restaurant) throw fail("Restaurant not found.", "RESTAURANT_NOT_FOUND", 404);
  const location = locationId ? restaurant.locations.find((row) => row.id === locationId) : null;
  if (locationId && !location) throw fail("Location not found for this restaurant.", "LOCATION_NOT_FOUND", 404);
  const timezone = location?.timezone || restaurant.timezone || DEFAULT_TIMEZONE;
  return { restaurant, location, timezone };
}

const restaurantShape = (restaurant) => ({
  id: restaurant.id,
  name: restaurant.businessName || restaurant.name,
  slug: restaurant.slug,
  status: restaurant.status,
  testRestaurant: TEST_CLASSIFICATIONS.includes(restaurant.tenantClassification)
});

// Cash position now, plus the shifts counted inside the range.
async function cashControl({ restaurantId, locationId, range }) {
  const scope = { restaurantId, ...(locationId ? { locationId } : {}) };
  const [drawers, closed, open] = await Promise.all([
    prisma.cashDrawer.findMany({ where: scope, select: { id: true, name: true, status: true, currentBalanceCents: true, active: true, locationId: true }, orderBy: { name: "asc" } }),
    prisma.employeeShift.findMany({ where: { ...scope, status: "CLOSED", closedAt: { gte: range.from, lt: range.to } }, orderBy: { closedAt: "desc" }, take: 1000 }),
    prisma.employeeShift.findMany({ where: { ...scope, status: { not: "CLOSED" } }, orderBy: { openedAt: "desc" }, take: MAX_LISTED })
  ]);
  const names = await userNames([...new Set([...closed, ...open].map((shift) => shift.employeeUserId))]);
  const shape = (shift) => ({
    id: shift.id, status: shift.status, employee: names.get(shift.employeeUserId) || "Removed account",
    openedAt: shift.openedAt, closedAt: shift.closedAt, openingCashCents: shift.openingCashCents,
    expectedCashCents: shift.expectedCashCents, countedCashCents: shift.closingCashCents, differenceCents: shift.discrepancyCents
  });
  return {
    drawers,
    openShifts: open.map(shape),
    closedShifts: closed.slice(0, MAX_LISTED).map(shape),
    closedShiftCount: closed.length,
    countedDifferenceCents: sum(closed, (shift) => shift.discrepancyCents)
  };
}

export async function buildRestaurantFinancialReport({ restaurantId, locationId = null, from, to, group = "day" }) {
  if (!REPORT_GROUPS.includes(group)) throw fail("Group by hour, day, week, month or year.", "REPORT_GROUP_INVALID");
  const { restaurant, location, timezone } = await restaurantAndLocation(restaurantId, locationId);
  const { fromDay, toDay } = resolveReportDays({ from, to, timezone });
  if (group === "hour" && addDays(fromDay, MAX_HOURLY_DAYS - 1) < toDay) throw fail("Hourly figures cover up to 31 days.", "REPORT_RANGE_TOO_LARGE");
  const range = localRange(fromDay, toDay, timezone);
  const scope = { restaurantId: restaurant.id, ...(location ? { locationId: location.id } : {}) };

  const { payments, refunds } = await loadMoney({ restaurantWhere: { restaurantId: restaurant.id }, locationId: location?.id, range });
  const unpaidWhere = {
    ...scope,
    status: { notIn: CLOSED_ORDER },
    OR: [{ restaurantOrderPayment: null }, { restaurantOrderPayment: { status: { notIn: SETTLED } } }]
  };
  const [voided, openSummary, openOrders, pendingRefunds, cash, integrity, employees] = await Promise.all([
    prisma.order.aggregate({ where: { ...scope, status: { in: CLOSED_ORDER }, createdAt: { gte: range.from, lt: range.to } }, _count: true, _sum: { totalCents: true } }),
    prisma.order.aggregate({ where: unpaidWhere, _count: true, _sum: { totalCents: true } }),
    prisma.order.findMany({ where: unpaidWhere, select: { id: true, orderNumber: true, status: true, type: true, totalCents: true, createdAt: true }, orderBy: { createdAt: "asc" }, take: MAX_LISTED }),
    prisma.restaurantRefund.aggregate({ where: { restaurantId: restaurant.id, status: "PENDING", ...(location ? { orderPayment: { order: { locationId: location.id } } } : {}) }, _count: true, _sum: { amountCents: true } }),
    cashControl({ restaurantId: restaurant.id, locationId: location?.id, range }),
    integrityChecks({ restaurantId: restaurant.id, payments, refunds, locationId: location?.id, range }),
    employeeSales(payments, refunds)
  ]);
  const currencies = [...new Set(payments.map((payment) => payment.currency.toLowerCase()))];

  return {
    restaurant: restaurantShape(restaurant),
    locations: restaurant.locations,
    locationId: location?.id || null,
    range: { from: fromDay, to: toDay, group, timezone, startsAt: range.from.toISOString(), endsBefore: range.to.toISOString() },
    currencies,
    totals: totalsFor(payments, refunds),
    series: seriesFor(payments, refunds, timezone, group),
    dailyCash: seriesFor(payments, refunds, timezone, "day").map(({ period, cashSaleCount, cashSalesCents, cashRefundsCents, netCashCents }) => ({ day: period, cashSaleCount, cashSalesCents, cashRefundsCents, netCashCents })),
    tax: { byRate: taxByRate(payments) },
    employees,
    voidedOrders: { count: voided._count, totalCents: voided._sum.totalCents || 0 },
    checks: {
      closedInRange: payments.length,
      // Current state, not limited to the date range.
      openNow: { count: openSummary._count, totalCents: openSummary._sum.totalCents || 0, oldest: openOrders }
    },
    pendingRefunds: { count: pendingRefunds._count, amountCents: pendingRefunds._sum.amountCents || 0 },
    cash,
    integrity,
    notIncluded: ["Loohar subscription revenue", "Loohar hardware sales", "Card processor fees and payouts"]
  };
}

// One row per restaurant, each measured in its own time zone. Test and demo restaurants are totalled
// apart so their sales never inflate the commercial figures.
export async function buildPlatformSalesOverview({ from, to }) {
  const restaurants = await prisma.restaurant.findMany({
    select: { id: true, name: true, businessName: true, slug: true, status: true, timezone: true, tenantClassification: true },
    orderBy: { name: "asc" }
  });
  const { fromDay, toDay } = resolveReportDays({ from, to, timezone: DEFAULT_TIMEZONE });
  // Wide enough to hold the local days of every time zone; each restaurant is then cut precisely.
  const window = { from: new Date(`${addDays(fromDay, -1)}T00:00:00Z`), to: new Date(`${addDays(toDay, 2)}T00:00:00Z`) };
  const { payments, refunds } = await loadMoney({ restaurantWhere: {}, range: window });
  const salesBy = groupBy(payments, (payment) => payment.restaurantId);
  const refundsBy = groupBy(refunds, (refund) => refund.restaurantId);
  const included = [];
  const rows = restaurants.map((restaurant) => {
    const timezone = restaurant.timezone || DEFAULT_TIMEZONE;
    const range = localRange(fromDay, toDay, timezone);
    const inside = (instant) => instant >= range.from && instant < range.to;
    const sales = (salesBy.get(restaurant.id) || []).filter((payment) => inside(saleDate(payment)));
    const returns = (refundsBy.get(restaurant.id) || []).filter((refund) => inside(refundDate(refund)));
    const shaped = restaurantShape(restaurant);
    included.push({ test: shaped.testRestaurant, sales, returns });
    return { ...shaped, timezone, totals: totalsFor(sales, returns) };
  });
  const combined = (test) => {
    const group = included.filter((entry) => entry.test === test);
    return totalsFor(group.flatMap((entry) => entry.sales), group.flatMap((entry) => entry.returns));
  };
  return {
    range: { from: fromDay, to: toDay },
    commercial: combined(false),
    test: combined(true),
    restaurants: rows.sort((a, b) => b.totals.collectedCents - a.totals.collectedCents || a.name.localeCompare(b.name)),
    notIncluded: ["Loohar subscription revenue", "Loohar hardware sales", "Card processor fees and payouts"]
  };
}

function transactionRow(payment, names) {
  const succeeded = payment.refunds.filter((refund) => refund.status === "SUCCEEDED");
  const refundedCents = sum(succeeded, (refund) => refund.amountCents);
  return {
    id: payment.id,
    orderId: payment.orderId,
    orderNumber: payment.order?.orderNumber || null,
    orderStatus: payment.order?.status || null,
    locationId: payment.order?.locationId || null,
    customerName: payment.order?.customer?.name || null,
    employee: cashierIdOf(payment) ? names.get(cashierIdOf(payment)) || "Removed account" : null,
    method: paymentMethod(payment),
    status: payment.status,
    paidAt: payment.paidAt,
    createdAt: payment.createdAt,
    subtotalCents: payment.subtotalCents,
    discountCents: payment.discountCents,
    taxCents: payment.taxCents,
    tipCents: (payment.restaurantTipCents || 0) + (payment.driverTipCents || 0),
    totalCents: payment.totalCents,
    refundedCents,
    refunds: payment.refunds.map(({ id, amountCents, status, reason, createdAt }) => ({ id, amountCents, status, reason, createdAt }))
  };
}

function searchFilter(query) {
  const text = String(query || "").trim().slice(0, 100);
  if (!text) return {};
  const matches = [
    { id: text },
    { orderId: text },
    { order: { orderNumber: { contains: text, mode: "insensitive" } } },
    { order: { customer: { name: { contains: text, mode: "insensitive" } } } }
  ];
  const amount = /^\$?(\d{1,7})(?:\.(\d{2}))?$/.exec(text);
  if (amount) matches.push({ totalCents: Number(amount[1]) * 100 + Number(amount[2] || 0) });
  return { OR: matches };
}

// Finding one sale does not require knowing its date: with no dates, all history is searched.
export async function searchRestaurantTransactions({ restaurantId, locationId = null, from, to, query, status, page = 1, pageSize = 50 }) {
  const { restaurant, location, timezone } = await restaurantAndLocation(restaurantId, locationId);
  const days = from || to ? resolveReportDays({ from, to, timezone }) : null;
  const range = days ? localRange(days.fromDay, days.toDay, timezone) : null;
  const size = Math.min(Math.max(Math.trunc(Number(pageSize)) || 50, 1), 200);
  const current = Math.max(Math.trunc(Number(page)) || 1, 1);
  const where = {
    restaurantId: restaurant.id,
    ...(location ? { order: { locationId: location.id } } : {}),
    ...(status ? { status } : {}),
    AND: [searchFilter(query), range ? paidWithin(range) : {}]
  };
  const [total, payments] = await Promise.all([
    prisma.restaurantOrderPayment.count({ where }),
    prisma.restaurantOrderPayment.findMany({
      where,
      select: { ...paymentSelect, refunds: { select: { id: true, amountCents: true, status: true, reason: true, createdAt: true }, orderBy: { createdAt: "asc" } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (current - 1) * size,
      take: size
    })
  ]);
  const names = await userNames([...new Set(payments.map(cashierIdOf))]);
  return {
    restaurant: restaurantShape(restaurant),
    timezone,
    range: days ? { from: days.fromDay, to: days.toDay } : null,
    page: current,
    pageSize: size,
    total,
    transactions: payments.map((payment) => transactionRow(payment, names))
  };
}

// A cell that starts like a formula is quoted as text, so opening an export cannot run anything.
export function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, "\"\"")}"` : text;
}

const money = (cents) => Number((cents / 100).toFixed(2));

export async function exportRestaurantTransactionsCsv(options) {
  const rows = [];
  let page = 1;
  let result;
  do {
    result = await searchRestaurantTransactions({ ...options, page, pageSize: 200 });
    if (result.total > MAX_REPORT_ROWS) throw fail("Too many records to export. Choose a shorter range.", "REPORT_TOO_MANY_ROWS", 422);
    rows.push(...result.transactions);
    page += 1;
  } while (result.transactions.length === result.pageSize);
  const header = ["Paid at (UTC)", "Order", "Method", "Status", "Employee", "Customer", "Subtotal", "Discount", "Tax", "Tip", "Total", "Refunded"];
  const lines = rows.map((row) => [
    (row.paidAt || row.createdAt).toISOString(), row.orderNumber, row.method, row.status, row.employee, row.customerName,
    money(row.subtotalCents), money(row.discountCents), money(row.taxCents), money(row.tipCents), money(row.totalCents), money(row.refundedCents)
  ]);
  const suffix = result.range ? `${result.range.from}_to_${result.range.to}` : "all-dates";
  return {
    restaurantId: result.restaurant.id,
    filename: `${result.restaurant.slug}-transactions-${suffix}.csv`,
    rowCount: rows.length,
    csv: [header, ...lines].map((line) => line.map(csvCell).join(",")).join("\r\n")
  };
}
