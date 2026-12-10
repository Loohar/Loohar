import express from "express";
import rateLimit from "express-rate-limit";
import { FEATURE } from "../config/entitlements.js";
import { prisma } from "../config/prisma.js";
import { forbidInSupportSession, requireAuth } from "../middleware/auth.js";
import { assertFeatureForRestaurant, featureGuard } from "../middleware/entitlements.js";
import { requirePosSession } from "../middleware/posSession.js";
import { createEnrolmentCode, revokeDeviceCredentials } from "../services/deviceCredentialService.js";
import { DEVICE_PUBLIC_SELECT, assignDevice, publicDevice, recordHeartbeat, restaurantDeviceDashboard, withConnection } from "../services/deviceFleetService.js";
import {
  cancelTerminalPayment,
  collectTerminalPayment,
  createTerminalConnectionToken,
  listTerminalReaders,
  registerTerminalReader,
  removeTerminalReader,
  terminalPaymentStatus
} from "../modules/posTerminal/posTerminalService.js";
import {
  POS_PERMISSION,
  assertPosPermission,
  cardPaymentIntent,
  cashierPinStatus,
  cashPayment,
  closeShift,
  createPosQuote,
  currentShift,
  exitKioskMode,
  holdPosOrder,
  httpError,
  listPosOrders,
  openShift,
  posConfig,
  posMenu,
  posMenuAvailabilityDiagnostics,
  reconcilePosOfflineCashTransaction,
  registerPosDevice,
  restaurantReactivatePosDevice,
  resolveRestaurantForPos,
  setKioskMode,
  setCashierPin,
  setIdleLockMinutes,
  submitPosOrder,
  unlockPosDevice,
  updatePosDevice,
  withPosOfflineMenuProofs
} from "../services/posService.js";
import { refundCashPayment } from "../services/cashRefundService.js";
import { refundCardPaymentAtRegister } from "../services/cardRefundService.js";
import { voidUnpaidOrder } from "../services/orderVoidService.js";
import { buildReceiptPayload, receiptOrderInclude } from "../services/orderWorkflowService.js";
import { addItemsToOpenOrder, assignCheckTable, changeItemInstructions, getCheck } from "../services/posOpenCheckService.js";
import { addCorrectionNote, listCorrections } from "../services/financialCorrectionService.js";
import { approveCorrectionRequest, approveCorrectionWithManagerPin, cashierLimit, correctionLimitsForSettings, registerApprovers, setCashierLimit, setCorrectionLimits } from "../services/correctionAuthorizationService.js";
import { closeBusinessDay, previewBusinessDay } from "../services/businessDayService.js";

const router = express.Router();

function posRequestTimings(req) {
  req.posRequestStartedAt ||= performance.now();
  req.posRequestTimings ||= {};
  return req.posRequestTimings;
}

function timedPosMiddleware(name, middleware) {
  return (req, res, next) => {
    const timings = posRequestTimings(req);
    const startedAt = performance.now();
    middleware(req, res, (error) => {
      timings[name] = Number((performance.now() - startedAt).toFixed(1));
      next(error);
    });
  };
}

async function timedPosOperation(req, name, operation) {
  const timings = posRequestTimings(req);
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    timings[name] = Number((performance.now() - startedAt).toFixed(1));
  }
}

function sendTimedPosJson(req, res, payload) {
  const timings = posRequestTimings(req);
  const serializationStartedAt = performance.now();
  JSON.stringify(payload);
  timings.serialization = Number((performance.now() - serializationStartedAt).toFixed(1));
  timings.total = Number((performance.now() - req.posRequestStartedAt).toFixed(1));
  const header = Object.entries(timings)
    .filter(([, duration]) => Number.isFinite(duration))
    .map(([name, duration]) => `${name};dur=${duration}`)
    .join(", ");
  if (header) res.setHeader("Server-Timing", header);
  return res.json(payload);
}

const kioskExitLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many kiosk exit attempts. Please wait before trying again.", code: "RATE_LIMITED" }
});

const posReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "POS is receiving too many requests. Please wait a moment and try again.",
    code: "RATE_LIMITED"
  }
});

// One heartbeat every 15 seconds per device is plenty; the key is the device the POS session proved, not the client address.
const heartbeatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 6,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `hb:${req.resolvedRestaurantId || "none"}:${req.get("x-loohar-device-id") || "none"}`,
  message: { error: "Heartbeats are arriving too quickly.", code: "RATE_LIMITED" }
});

const enrolmentLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many device enrolment requests. Please wait.", code: "RATE_LIMITED" }
});

const posPinLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many POS PIN attempts. Please wait before trying again.", code: "RATE_LIMITED" }
});

// Per register and employee, so one busy register cannot use up another's approvals. Wrong PINs still lock
// the manager after five attempts.
const managerApprovalLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `${req.user?.id}:${req.get("x-loohar-device-id") || ""}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many approval requests. Please wait before trying again.", code: "RATE_LIMITED" }
});

const posOfflineReconcileLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Offline reconciliation is temporarily rate limited.", code: "RATE_LIMITED" }
});

// Each Terminal write fans out to two or three Stripe calls; keep a register from flooding them.
const terminalWriteLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Card reader requests are temporarily rate limited.", code: "RATE_LIMITED" }
});

function deviceContext(req) {
  return {
    deviceId: req.get("x-loohar-device-id") || req.body?.deviceId || req.query?.deviceId || null,
    fingerprint: req.get("x-loohar-device-fingerprint") || req.body?.deviceFingerprint || null
  };
}

function summarizePosMenu(categories = []) {
  const items = categories.flatMap((category) => category.items || []);
  const optionGroups = items.flatMap((item) => item.optionGroups || []);
  const groupOptions = optionGroups.flatMap((group) => group.options || []);
  const looseOptions = items.flatMap((item) => item.options || []);
  const latestUpdatedAt = [categories, items, optionGroups, groupOptions, looseOptions]
    .flat()
    .map((record) => record?.updatedAt || record?.createdAt)
    .filter(Boolean)
    .map((value) => new Date(value).getTime())
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0] || 0;
  const availableItems = items.filter((item) => item.available !== false).length;

  return {
    categoryCount: categories.length,
    itemCount: items.length,
    modifierGroupCount: optionGroups.length,
    modifierOptionCount: groupOptions.length + looseOptions.filter((option) => !option.optionGroupId).length,
    availableItems,
    menuVersion: `${categories.length}:${items.length}:${optionGroups.length}:${groupOptions.length}:${latestUpdatedAt}`
  };
}

function posEntitlementPayload(req) {
  if (!req.entitlements) return null;
  return {
    planCode: req.entitlements.planCode,
    subscriptionStatus: req.entitlements.subscriptionStatus,
    subscriptionSource: req.entitlements.subscriptionSource,
    fullAccess: Boolean(req.entitlements.fullAccess),
    simulation: req.entitlements.simulation || null
  };
}

async function buildPosMenuPayload(req, categories, requestId = req.get("x-loohar-pos-request-id") || null) {
  const summary = summarizePosMenu(categories);
  const menuDiagnostics = await timedPosOperation(req, "menu-diagnostics", () => (
    posMenuAvailabilityDiagnostics(req.resolvedRestaurantId, categories)
  ));
  return {
    requestId,
    generatedAt: new Date().toISOString(),
    tenantId: req.resolvedRestaurantId,
    restaurantId: req.resolvedRestaurantId,
    restaurantSlug: req.posRestaurant.slug,
    locationId: req.posRestaurant.locations?.[0]?.id || null,
    timezone: req.posRestaurant.timezone || "America/Denver",
    menuVersion: summary.menuVersion,
    availabilitySummary: {
      categories: summary.categoryCount,
      items: summary.itemCount,
      availableItems: summary.availableItems,
      visibleItems: menuDiagnostics.visibleItems,
      totalItems: menuDiagnostics.totalItems,
      availableItemsTotal: menuDiagnostics.availableItemsTotal
    },
    menuDiagnostics,
    entitlement: posEntitlementPayload(req),
    categories: withPosOfflineMenuProofs({
      restaurantId: req.resolvedRestaurantId,
      menuVersion: summary.menuVersion,
      categories
    })
  };
}

async function findHeldOrders(restaurantId, locationId = null) {
  return prisma.posOrderSession.findMany({
    where: { restaurantId, status: "HELD", ...(locationId ? { locationId } : { locationId: null }) },
    orderBy: { updatedAt: "desc" },
    take: 50
  });
}

async function resolvePosContext(req, res, next) {
  try {
    const restaurant = await resolveRestaurantForPos(req.params.restaurantId, req.user);
    req.posRestaurant = restaurant;
    req.resolvedRestaurantId = restaurant.id;
    next();
  } catch (error) {
    next(error);
  }
}

const posFeatureGuard = featureGuard(FEATURE.POS_REGISTER, {
  allowSuperAdmin: false,
  restaurantId: (req) => req.resolvedRestaurantId
});

router.use(
  "/:restaurantId/pos",
  timedPosMiddleware("auth", requireAuth),
  timedPosMiddleware("tenant", resolvePosContext),
  timedPosMiddleware("entitlement", posFeatureGuard)
);

router.get("/:restaurantId/pos/bootstrap", posReadLimiter, async (req, res, next) => {
  const startedAt = Date.now();
  const requestId = req.get("x-loohar-pos-request-id") || `pos:${Date.now()}`;
  try {
    const [config, categories] = await Promise.all([
      timedPosOperation(req, "config-service", () => posConfig({
        restaurant: req.posRestaurant,
        user: req.user,
        ...deviceContext(req),
        entitlementVerified: Boolean(req.entitlementDecision?.allowed),
        timings: posRequestTimings(req)
      })),
      timedPosOperation(req, "menu-query", () => posMenu(
        req.resolvedRestaurantId,
        req.posRestaurant.settingsJson,
        posRequestTimings(req)
      ))
    ]);
    sendTimedPosJson(req, res, {
      requestId,
      generatedAt: new Date().toISOString(),
      performance: { serverDurationMs: Date.now() - startedAt },
      config,
      menu: await buildPosMenuPayload(req, categories, requestId)
    });
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/config", posReadLimiter, async (req, res, next) => {
  try {
    const config = await timedPosOperation(req, "config-service", () => posConfig({
      restaurant: req.posRestaurant,
      user: req.user,
      ...deviceContext(req),
      entitlementVerified: Boolean(req.entitlementDecision?.allowed),
      timings: posRequestTimings(req)
    }));
    sendTimedPosJson(req, res, config);
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/pin", posReadLimiter, async (req, res, next) => {
  try {
    const pinStatus = await cashierPinStatus({ restaurantId: req.resolvedRestaurantId, user: req.user });
    res.json({ pinStatus });
  } catch (error) {
    next(error);
  }
});

router.patch("/:restaurantId/pos/pin", posPinLimiter, async (req, res, next) => {
  try {
    const pinStatus = await setCashierPin({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      pin: req.body?.pin,
      currentPin: req.body?.currentPin
    });
    res.json({ pinStatus });
  } catch (error) {
    next(error);
  }
});

router.patch("/:restaurantId/pos/idle-lock", forbidInSupportSession, async (req, res, next) => {
  try {
    res.json(await setIdleLockMinutes({ restaurantId: req.resolvedRestaurantId, user: req.user, minutes: req.body?.minutes }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/unlock", posPinLimiter, async (req, res, next) => {
  try {
    const result = await unlockPosDevice({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      pin: req.body?.pin,
      ...deviceContext(req),
      ipAddress: req.ip || null,
      userAgent: req.get("user-agent") || null
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/menu", posReadLimiter, async (req, res, next) => {
  try {
    const categories = await timedPosOperation(req, "menu-query", () => posMenu(
      req.resolvedRestaurantId,
      req.posRestaurant.settingsJson,
      posRequestTimings(req)
    ));
    sendTimedPosJson(req, res, await buildPosMenuPayload(req, categories));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/quotes", requirePosSession, async (req, res, next) => {
  try {
    const quote = await createPosQuote({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      body: req.body,
      deviceId: deviceContext(req).deviceId || null,
      sessionId: req.body?.sessionId || null
    });
    res.status(201).json({ quote });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/orders", requirePosSession, async (req, res, next) => {
  try {
    const { quoteId, sessionId, customer, notes } = req.body || {};
    if (!quoteId) throw httpError("quoteId is required.", 400);
    const result = await submitPosOrder({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      quoteId,
      sessionId: sessionId || null,
      customerJson: customer || {},
      notes,
      deviceId: req.posSessionDevice.id,
      registerLocationId: req.posSessionDevice.locationId || null,
      idempotencyKey: req.get("idempotency-key") || null,
      entitlementVerified: Boolean(req.entitlementDecision?.allowed)
    });
    if (result.performance) {
      res.setHeader("Server-Timing", [
        `pos-order-db;dur=${result.performance.dbTransactionMs}`,
        `pos-kds;dur=${result.performance.kdsMs}`,
        `pos-order-total;dur=${result.performance.serviceTotalMs}`
      ].join(", "));
    }
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

// The printer routing the register needs to send kitchen tickets. Null when the plan has no printing.
router.get("/:restaurantId/pos/printing", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    const included = await assertFeatureForRestaurant({ restaurantId: req.resolvedRestaurantId, feature: FEATURE.PRINTING, method: "GET" }).then(() => true, (error) => {
      if (error.status === 403 || error.status === 402) return false;
      throw error;
    });
    const settings = included ? await prisma.restaurantPrinterSettings.findUnique({ where: { restaurantId: req.resolvedRestaurantId } }) : null;
    res.json({ settings });
  } catch (error) {
    next(error);
  }
});

// Open checks: one order with its kitchen tickets and history.
router.get("/:restaurantId/pos/orders/:orderId/check", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await getCheck({ restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.params.orderId, sessionDevice: req.posSessionDevice }));
  } catch (error) {
    next(error);
  }
});

// Adds items to an unpaid order. Only these items go to the kitchen.
router.post("/:restaurantId/pos/orders/:orderId/items", requirePosSession, async (req, res, next) => {
  try {
    const result = await addItemsToOpenOrder({ restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.params.orderId, quoteId: req.body?.quoteId, idempotencyKey: req.get("idempotency-key"), sessionDevice: req.posSessionDevice });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

router.patch("/:restaurantId/pos/orders/:orderId/items/:itemId", requirePosSession, async (req, res, next) => {
  try {
    const result = await changeItemInstructions({ restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.params.orderId, itemId: req.params.itemId, specialInstructions: req.body?.specialInstructions, idempotencyKey: req.get("idempotency-key"), sessionDevice: req.posSessionDevice });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

router.patch("/:restaurantId/pos/orders/:orderId/table", requirePosSession, async (req, res, next) => {
  try {
    res.json(await assignCheckTable({ restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.params.orderId, tableNumber: req.body?.tableNumber, sessionDevice: req.posSessionDevice }));
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/held-orders", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    const config = await posConfig({ restaurant: req.posRestaurant, user: req.user, ...deviceContext(req) });
    const heldOrders = await findHeldOrders(req.resolvedRestaurantId, config.device?.locationId || config.locations?.[0]?.id || null);
    res.json({ heldOrders });
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/open-orders", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await listPosOrders({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      ...deviceContext(req),
      recent: false
    }));
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/recent-orders", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await listPosOrders({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      ...deviceContext(req),
      recent: true,
      search: typeof req.query.search === "string" ? req.query.search : ""
    }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/held-orders", requirePosSession, async (req, res, next) => {
  try {
    const session = await holdPosOrder({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      body: req.body,
      deviceId: deviceContext(req).deviceId || null
    });
    res.status(201).json({ session });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/held-orders/:sessionId/recall", requirePosSession, async (req, res, next) => {
  try {
    const config = await posConfig({ restaurant: req.posRestaurant, user: req.user, ...deviceContext(req) });
    const locationId = config.device?.locationId || config.locations?.[0]?.id || null;
    const session = await prisma.posOrderSession.findFirst({
      where: {
        id: req.params.sessionId,
        restaurantId: req.resolvedRestaurantId,
        status: "HELD",
        ...(locationId ? { locationId } : { locationId: null })
      }
    });
    if (!session) throw httpError("Held POS order not found.", 404);
    res.json({ session });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/held-orders/:sessionId/submit", requirePosSession, async (req, res, next) => {
  try {
    const config = await posConfig({ restaurant: req.posRestaurant, user: req.user, ...deviceContext(req) });
    const locationId = config.device?.locationId || config.locations?.[0]?.id || null;
    const session = await prisma.posOrderSession.findFirst({
      where: {
        id: req.params.sessionId,
        restaurantId: req.resolvedRestaurantId,
        status: "HELD",
        ...(locationId ? { locationId } : { locationId: null })
      }
    });
    if (!session) throw httpError("Held POS order not found.", 404);
    const quote = await createPosQuote({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      body: {
        ...(session.cartJson || {}),
        orderType: session.orderType,
        locationId: session.locationId,
        deliveryZoneId: session.customerJson?.deliveryZoneId || null
      },
      deviceId: session.deviceId || deviceContext(req).deviceId || null,
      sessionId: session.id
    });
    const result = await submitPosOrder({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      quoteId: quote.id,
      sessionId: session.id,
      customerJson: session.customerJson || {},
      notes: req.body?.notes,
      deviceId: session.deviceId || deviceContext(req).deviceId || null,
      entitlementVerified: Boolean(req.entitlementDecision?.allowed)
    });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/payments/cash", requirePosSession, async (req, res, next) => {
  try {
    const result = await cashPayment({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      orderId: req.body?.orderId,
      quoteId: req.body?.quoteId || null,
      customerJson: req.body?.customer || {},
      notes: req.body?.notes || "",
      amountCents: req.body?.amountCents ?? null,
      entitlementVerified: Boolean(req.entitlementDecision?.allowed),
      sessionDevice: req.posSessionDevice,
      ...deviceContext(req)
    });
    if (result.performance) {
      res.setHeader("Server-Timing", [
        `pos-access;dur=${result.performance.accessAndOrderMs}`,
        `pos-db;dur=${result.performance.dbTransactionMs}`,
        `pos-receipt;dur=${result.performance.receiptMs}`,
        `pos-total;dur=${result.performance.serviceTotalMs}`
      ].join(", "));
    }
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/payments/cash/refund", forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await refundCashPayment({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      orderId: req.body?.orderId,
      amountCents: req.body?.amountCents,
      reason: req.body?.reason,
      correctionKind: req.body?.correctionKind || null,
      reasonCode: req.body?.reasonCode || null,
      approvalIds: Array.isArray(req.body?.approvalIds) ? req.body.approvalIds.map(String).slice(0, 5) : [],
      mfaCode: req.body?.mfaCode || null,
      idempotencyKey: req.get("idempotency-key"),
      sessionDevice: req.posSessionDevice,
      ...deviceContext(req)
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

// A cashier returns part or all of a card sale to the card with a manager PIN approval for this exact refund.
router.post("/:restaurantId/pos/payments/card/refund", forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await refundCardPaymentAtRegister({
      restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.body?.orderId, amountCents: req.body?.amountCents,
      reason: req.body?.reason, reasonCode: req.body?.reasonCode || null,
      approvalIds: Array.isArray(req.body?.approvalIds) ? req.body.approvalIds.map(String).slice(0, 5) : [],
      mfaCode: req.body?.mfaCode || null, idempotencyKey: req.get("idempotency-key"), sessionDevice: req.posSessionDevice
    });
    res.status(result.pending ? 202 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

// Voids a submitted order that has no payment on it.
router.post("/:restaurantId/pos/orders/:orderId/void", forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await voidUnpaidOrder({
      restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.params.orderId, reason: req.body?.reason, reasonCode: req.body?.reasonCode || null,
      approvalIds: Array.isArray(req.body?.approvalIds) ? req.body.approvalIds.map(String).slice(0, 5) : [],
      mfaCode: req.body?.mfaCode || null, idempotencyKey: req.get("idempotency-key"), sessionDevice: req.posSessionDevice
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

// An approver (manager or owner, signed in on this register with their own PIN) signs off one exact request.
router.post("/:restaurantId/pos/corrections/approvals", forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await approveCorrectionRequest({
      restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.body?.orderId, kind: req.body?.kind,
      amountCents: req.body?.amountCents, requestedByUserId: req.body?.requestedByUserId, mfaCode: req.body?.mfaCode,
      note: req.body?.note, deviceId: deviceContext(req).deviceId
    });
    res.status(result.replayed ? 200 : 201).json({ approvalId: result.approval.id, requestHash: result.requestHash, expiresAt: result.approval.expiresAt, stepUpVerified: result.approval.stepUpVerified });
  } catch (error) {
    next(error);
  }
});

// The employee at the register asks; a manager types their PIN. The requester is the signed-in employee, never the body.
router.post("/:restaurantId/pos/corrections/manager-approvals", managerApprovalLimiter, forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await approveCorrectionWithManagerPin({
      restaurantId: req.resolvedRestaurantId, requester: req.user, staffId: req.body?.staffId, pin: req.body?.pin,
      orderId: req.body?.orderId, kind: req.body?.kind, amountCents: req.body?.amountCents, note: req.body?.note,
      device: req.posSessionDevice, ipAddress: req.ip || null, userAgent: req.get("user-agent") || null
    });
    res.set("Cache-Control", "no-store");
    res.status(result.replayed ? 200 : 201).json({ approvalId: result.approval.id, expiresAt: result.approval.expiresAt, stepUpVerified: result.approval.stepUpVerified });
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/corrections/approvers", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await registerApprovers({ restaurantId: req.resolvedRestaurantId, userId: req.user.id, locationId: req.posSessionDevice.locationId }));
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/corrections/cashier-limit", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await cashierLimit({ restaurantId: req.resolvedRestaurantId }));
  } catch (error) {
    next(error);
  }
});

// Settings-page read for managers and owners. Not in the PIN session scope, so a register PIN cannot reach it.
router.get("/:restaurantId/pos/corrections/cashier-limit/settings", posReadLimiter, async (req, res, next) => {
  try {
    res.json(await correctionLimitsForSettings({ restaurantId: req.resolvedRestaurantId, user: req.user }));
  } catch (error) {
    next(error);
  }
});

// Administration, not a register action: a PIN session is refused because this route is not in its scope.
router.put("/:restaurantId/pos/corrections/cashier-limit", managerApprovalLimiter, forbidInSupportSession, async (req, res, next) => {
  try {
    res.json(await setCashierLimit({ restaurantId: req.resolvedRestaurantId, user: req.user, limitCents: req.body?.limitCents, mfaCode: req.body?.mfaCode }));
  } catch (error) {
    next(error);
  }
});

// Both void and refund limits. Administration like the route above: not reachable with a register PIN session.
router.get("/:restaurantId/pos/corrections/limits", posReadLimiter, async (req, res, next) => {
  try {
    res.json(await correctionLimitsForSettings({ restaurantId: req.resolvedRestaurantId, user: req.user }));
  } catch (error) {
    next(error);
  }
});

router.put("/:restaurantId/pos/corrections/limits", managerApprovalLimiter, forbidInSupportSession, async (req, res, next) => {
  try {
    res.json(await setCorrectionLimits({ restaurantId: req.resolvedRestaurantId, user: req.user, cashierLimitCents: req.body?.cashierLimitCents, managerLimitCents: req.body?.managerLimitCents, mfaCode: req.body?.mfaCode }));
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/business-day/:businessDate", requirePosSession, async (req, res, next) => {
  try {
    res.json(await previewBusinessDay({ restaurantId: req.resolvedRestaurantId, user: req.user, businessDate: req.params.businessDate, locationId: req.query.locationId || null }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/business-day/:businessDate/close", forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await closeBusinessDay({
      restaurantId: req.resolvedRestaurantId, user: req.user, businessDate: req.params.businessDate, locationId: req.body?.locationId || null,
      discrepancyNote: req.body?.discrepancyNote || null, acknowledgeDiscrepancy: req.body?.acknowledgeDiscrepancy === true
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/corrections/note", forbidInSupportSession, requirePosSession, async (req, res, next) => {
  try {
    const result = await addCorrectionNote({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      kind: req.body?.kind,
      orderId: req.body?.orderId,
      cashDrawerSessionId: req.body?.cashDrawerSessionId,
      reason: req.body?.reason,
      idempotencyKey: req.get("idempotency-key")
    });
    res.status(result.replayed ? 200 : 201).json(result);
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/corrections", requirePosSession, async (req, res, next) => {
  try {
    res.json(await listCorrections({ restaurantId: req.resolvedRestaurantId, user: req.user, orderId: req.query.orderId, cashDrawerSessionId: req.query.cashDrawerSessionId }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/offline/reconcile", posOfflineReconcileLimiter, requirePosSession, async (req, res, next) => {
  try {
    const result = await reconcilePosOfflineCashTransaction({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      body: req.body,
      sessionStaff: req.posSessionStaff,
      sessionDevice: req.posSessionDevice,
      entitlementVerified: Boolean(req.entitlementDecision?.allowed)
    });
    res.status(result.duplicate ? 200 : 201).json(result);
  } catch (error) {
    if (String(error?.code || "").startsWith("POS_OFFLINE_")) {
      return res.status(error.status || 422).json({ error: error.message, code: error.code });
    }
    next(error);
  }
});

router.post("/:restaurantId/pos/payments/card", requirePosSession, async (req, res, next) => {
  try {
    const result = await cardPaymentIntent({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      orderId: req.body?.orderId,
      ...deviceContext(req)
    });
    res.status(201).json(result);
  } catch (error) {
    next(error);
  }
});

// Stripe Terminal (card-present). Card data goes from the reader to Stripe; Loohar only sees status.
router.get("/:restaurantId/pos/terminal/readers", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await listTerminalReaders({ restaurantId: req.resolvedRestaurantId, user: req.user }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/terminal/readers", terminalWriteLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.status(201).json(await registerTerminalReader({ restaurantId: req.resolvedRestaurantId, user: req.user, body: req.body }));
  } catch (error) {
    next(error);
  }
});

router.delete("/:restaurantId/pos/terminal/readers/:readerId", requirePosSession, async (req, res, next) => {
  try {
    res.json(await removeTerminalReader({ restaurantId: req.resolvedRestaurantId, user: req.user, readerId: req.params.readerId }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/terminal/connection-token", terminalWriteLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.status(201).json(await createTerminalConnectionToken({ restaurantId: req.resolvedRestaurantId, user: req.user, ...deviceContext(req) }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/payments/terminal", terminalWriteLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.status(201).json(await collectTerminalPayment({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      orderId: req.body?.orderId,
      readerId: req.body?.readerId,
      ...deviceContext(req)
    }));
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/payments/terminal/status", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    res.json(await terminalPaymentStatus({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      orderId: req.query?.orderId?.toString(),
      ...deviceContext(req)
    }));
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/payments/terminal/cancel", requirePosSession, async (req, res, next) => {
  try {
    res.json(await cancelTerminalPayment({ restaurantId: req.resolvedRestaurantId, user: req.user, readerId: req.body?.readerId, orderId: req.body?.orderId, ...deviceContext(req) }));
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/devices", posReadLimiter, async (req, res, next) => {
  try {
    const devices = await prisma.posDevice.findMany({
      where: { restaurantId: req.resolvedRestaurantId },
      select: DEVICE_PUBLIC_SELECT,
      orderBy: { updatedAt: "desc" }
    });
    res.json({ devices: devices.map((device) => withConnection(device)) });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/devices/:deviceId/enrolment-code", enrolmentLimiter, async (req, res, next) => {
  try {
    await assertPosPermission(req.user, req.resolvedRestaurantId, POS_PERMISSION.MANAGE_DEVICES);
    res.status(201).json(await createEnrolmentCode({ restaurantId: req.resolvedRestaurantId, deviceId: req.params.deviceId, actorUserId: req.user.id }));
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});

router.post("/:restaurantId/pos/devices/:deviceId/credential/revoke", enrolmentLimiter, async (req, res, next) => {
  try {
    await assertPosPermission(req.user, req.resolvedRestaurantId, POS_PERMISSION.MANAGE_DEVICES);
    res.json(await revokeDeviceCredentials({ restaurantId: req.resolvedRestaurantId, deviceId: req.params.deviceId, actorUserId: req.user.id, reason: req.body?.reason }));
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});

// Designate which employees receive device failure notices (owners always do).
router.patch("/:restaurantId/pos/device-alert-recipients/:staffId", async (req, res, next) => {
  try {
    await assertPosPermission(req.user, req.resolvedRestaurantId, POS_PERMISSION.MANAGE_DEVICES);
    const receives = req.body?.receivesDeviceAlerts === true;
    const r = await prisma.restaurantStaff.updateMany({ where: { id: req.params.staffId, restaurantId: req.resolvedRestaurantId, active: true }, data: { receivesDeviceAlerts: receives } });
    if (r.count !== 1) return res.status(404).json({ error: "Employee not found.", code: "STAFF_NOT_FOUND" });
    res.json({ staffId: req.params.staffId, receivesDeviceAlerts: receives });
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/devices/dashboard", posReadLimiter, async (req, res, next) => {
  try {
    res.json(await restaurantDeviceDashboard({ restaurantId: req.resolvedRestaurantId }));
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});

router.patch("/:restaurantId/pos/devices/:deviceId/assignment", async (req, res, next) => {
  try {
    await assertPosPermission(req.user, req.resolvedRestaurantId, POS_PERMISSION.MANAGE_DEVICES);
    res.json({ device: await assignDevice({ restaurantId: req.resolvedRestaurantId, deviceId: req.params.deviceId, actorUserId: req.user.id, body: req.body || {} }) });
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});

// Legacy heartbeat authenticated by the employee POS session. New devices use POST /api/device/heartbeat with a device credential.
router.post("/:restaurantId/pos/devices/heartbeat", heartbeatLimiter, requirePosSession, async (req, res, next) => {
  try {
    const device = await recordHeartbeat({ restaurantId: req.resolvedRestaurantId, deviceId: req.posSession.deviceId, body: req.body });
    res.json({ device: withConnection(device), serverTime: new Date().toISOString() });
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});

router.post("/:restaurantId/pos/devices", async (req, res, next) => {
  try {
    const device = await registerPosDevice({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      body: req.body,
      fingerprint: deviceContext(req).fingerprint
    });
    res.status(201).json({ device: publicDevice(device) });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/devices/:deviceId/reactivate", enrolmentLimiter, async (req, res, next) => {
  try {
    const device = await restaurantReactivatePosDevice({ restaurantId: req.resolvedRestaurantId, user: req.user, deviceId: req.params.deviceId, reason: req.body?.reason });
    res.json({ device: publicDevice(device) });
  } catch (error) {
    next(error);
  }
});

router.patch("/:restaurantId/pos/devices/:deviceId", async (req, res, next) => {
  try {
    const device = await updatePosDevice({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      deviceId: req.params.deviceId,
      body: req.body
    });
    res.json({ device: publicDevice(device) });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/devices/:deviceId/kiosk", requirePosSession, async (req, res, next) => {
  try {
    const device = await setKioskMode({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      deviceId: req.params.deviceId,
      enabled: req.body?.enabled !== false,
      exitPin: req.body?.exitPin || null
    });
    res.json({ device });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/devices/:deviceId/kiosk/exit", kioskExitLimiter, requirePosSession, async (req, res, next) => {
  try {
    const device = await exitKioskMode({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      deviceId: req.params.deviceId,
      pin: req.body?.pin || null
    });
    res.json({ device });
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/shifts/current", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    const shift = await currentShift({
      restaurantId: req.resolvedRestaurantId,
      userId: req.user.id,
      deviceId: deviceContext(req).deviceId || null
    });
    res.json({ shift });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/shifts/clock-in", requirePosSession, async (req, res, next) => {
  try {
    const shift = await openShift({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      body: req.body,
      deviceId: deviceContext(req).deviceId || null
    });
    res.status(201).json({ shift });
  } catch (error) {
    next(error);
  }
});

router.post("/:restaurantId/pos/shifts/:shiftId/clock-out", requirePosSession, async (req, res, next) => {
  try {
    const shift = await closeShift({
      restaurantId: req.resolvedRestaurantId,
      user: req.user,
      shiftId: req.params.shiftId,
      body: req.body
    });
    res.json({ shift });
  } catch (error) {
    next(error);
  }
});

router.get("/:restaurantId/pos/orders/:orderId/receipt", posReadLimiter, requirePosSession, async (req, res, next) => {
  try {
    // ?document=current returns the order as it reads now, for the register to show on screen: a final
    // receipt once paid, a guest check before that. It leaves the guest's tracking link as it was.
    if (req.query.document === "current") {
      const order = await prisma.order.findFirst({ where: { id: req.params.orderId, restaurantId: req.resolvedRestaurantId }, include: receiptOrderInclude() });
      if (!order) throw httpError("Order not found.", 404);
      const status = order.restaurantOrderPayment?.status || order.payment?.status;
      const paid = ["PAID", "PARTIALLY_REFUNDED", "REFUNDED"].includes(status);
      return res.json({ document: buildReceiptPayload(order, { kind: paid ? "receipt" : "guest" }) });
    }
    const receipt = await prisma.posReceipt.findFirst({
      where: { restaurantId: req.resolvedRestaurantId, orderId: req.params.orderId },
      orderBy: { createdAt: "desc" }
    });
    if (!receipt) throw httpError("POS receipt not found.", 404);
    res.json({ receipt });
  } catch (error) {
    next(error);
  }
});

export default router;
