import { Router } from "express";
import { prisma } from "../config/prisma.js";
import { FEATURE } from "../config/entitlements.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { featureGuard } from "../middleware/entitlements.js";
import { notifyOrderStatusUpdate } from "../services/notificationService.js";
import { assertOrderTransition } from "../services/orderLifecycleService.js";
import { allowedLocationIdsForUser } from "../services/staffLocationAccess.js";
import { emitKitchenUpdate, emitOrderUpdate, kitchenEligibleOrderItems, serializeKitchenOrder } from "../services/realtimeService.js";

const router = Router();
const kitchenRoles = ["KITCHEN_STAFF", "RESTAURANT_MANAGER", "RESTAURANT_ADMIN", "RESTAURANT_OWNER", "TENANT_OWNER", "SUPER_ADMIN"];
const activeOrderStatuses = ["PENDING", "ACCEPTED", "PREPARING", "READY"];
const kdsStatusToOrderStatus = {
  NEW: "PENDING",
  ACCEPTED: "ACCEPTED",
  PREPARING: "PREPARING",
  READY: "READY",
  COMPLETED: "DELIVERED"
};

router.use(requireAuth, requireRole(...kitchenRoles));
router.use(featureGuard(FEATURE.KITCHEN_DISPLAY));

function kdsStatusFor(orderStatus) {
  if (orderStatus === "PENDING") return "NEW";
  if (["ACCEPTED", "PREPARING", "READY"].includes(orderStatus)) return orderStatus;
  if (["PICKED_UP", "ON_THE_WAY", "DELIVERED"].includes(orderStatus)) return "COMPLETED";
  return orderStatus;
}

function kdsOrder(order) {
  const serialized = serializeKitchenOrder(order);
  const createdAt = new Date(serialized.createdAt);
  return {
    ...serialized,
    kdsStatus: kdsStatusFor(serialized.status),
    elapsedSeconds: Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / 1000))
  };
}

function includeKitchenOrder() {
  return {
    customer: true,
    location: true,
    items: true,
    delivery: { include: { driver: { include: { user: true } } } },
    statusHistory: { orderBy: { createdAt: "asc" } }
  };
}

async function resolveKitchenRestaurant(req, res) {
  if (req.params.restaurantSlug) {
    const restaurant = await prisma.restaurant.findFirst({
      where: { OR: [{ slug: req.params.restaurantSlug }, { id: req.params.restaurantSlug }] },
      select: { id: true, slug: true, name: true, businessName: true, status: true }
    });
    if (!restaurant) {
      res.status(404).json({ error: "Restaurant not found" });
      return null;
    }
    if (req.user.role !== "SUPER_ADMIN" && req.user.restaurantId !== restaurant.id) {
      res.status(403).json({ error: "Kitchen access denied" });
      return null;
    }
    return restaurant;
  }

  if (!req.user.restaurantId) {
    res.status(400).json({ error: "restaurantSlug is required for users without a restaurant assignment" });
    return null;
  }
  const restaurant = await prisma.restaurant.findUnique({
    where: { id: req.user.restaurantId },
    select: { id: true, slug: true, name: true, businessName: true, status: true }
  });
  if (!restaurant) res.status(404).json({ error: "Restaurant not found" });
  return restaurant;
}

async function resolveKitchenLocations(req, res, restaurantId) {
  const allowedLocationIds = await allowedLocationIdsForUser(req.user, restaurantId);
  const locations = await prisma.restaurantLocation.findMany({
    where: { restaurantId, active: true, ...(allowedLocationIds ? { id: { in: allowedLocationIds } } : {}) },
    select: { id: true, name: true, address: true, timezone: true },
    orderBy: { createdAt: "asc" }
  });
  const requestedLocationId = req.query.locationId ? String(req.query.locationId) : null;
  // "All locations" for a location-restricted employee means only their assigned locations.
  if (requestedLocationId === "all") return { locations, selectedLocation: null, allowedLocationIds };
  if (requestedLocationId) {
    const selectedLocation = locations.find((location) => location.id === requestedLocationId);
    if (!selectedLocation) {
      res.status(403).json({ error: "Kitchen location access denied", code: "KITCHEN_LOCATION_FORBIDDEN" });
      return null;
    }
    return { locations, selectedLocation, allowedLocationIds };
  }
  if (allowedLocationIds && !locations.length) {
    res.status(403).json({ error: "Kitchen location access denied", code: "KITCHEN_LOCATION_FORBIDDEN" });
    return null;
  }
  return { locations, selectedLocation: locations[0] || null, allowedLocationIds };
}

function kitchenLocationWhere(locationContext) {
  if (locationContext.selectedLocation) return { locationId: locationContext.selectedLocation.id };
  if (locationContext.allowedLocationIds) return { locationId: { in: locationContext.allowedLocationIds } };
  return {};
}

// Online card orders reach the kitchen only after payment succeeds, so unpaid or abandoned
// checkouts cannot flood the display or be cooked without payment.
const HIDE_UNPAID_ONLINE_ORDERS = {
  NOT: { restaurantOrderPayment: { is: { checkoutIdempotencyKeyHash: { not: null }, status: { notIn: ["PAID", "PARTIALLY_REFUNDED"] } } } }
};

function parseSince(value) {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

async function listKitchenOrders(req, res, next) {
  try {
    const queryStartedAt = new Date();
    const restaurant = await resolveKitchenRestaurant(req, res);
    if (!restaurant) return;
    const locationContext = await resolveKitchenLocations(req, res, restaurant.id);
    if (!locationContext) return;
    const since = parseSince(req.query.since);
    if (req.query.since && !since) return res.status(400).json({ error: "Invalid reconciliation cursor" });

    const where = {
      restaurantId: restaurant.id,
      ...kitchenLocationWhere(locationContext),
      ...HIDE_UNPAID_ONLINE_ORDERS,
      ...(since ? { updatedAt: { gt: since } } : { status: { in: activeOrderStatuses } })
    };
    const orders = await prisma.order.findMany({
      where,
      include: includeKitchenOrder(),
      orderBy: { updatedAt: "asc" },
      take: 250
    });
    res.json({
      restaurant,
      locations: locationContext.locations,
      selectedLocation: locationContext.selectedLocation,
      orders: orders.map(kdsOrder).filter((order) => order.items.length > 0),
      cursor: queryStartedAt.toISOString(),
      reconciliation: Boolean(since)
    });
  } catch (error) {
    next(error);
  }
}

async function updateKitchenOrderStatus(req, res, next) {
  try {
    const restaurant = await resolveKitchenRestaurant(req, res);
    if (!restaurant) return;
    const locationContext = await resolveKitchenLocations(req, res, restaurant.id);
    if (!locationContext) return;
    const requested = req.body.status;
    const status = kdsStatusToOrderStatus[requested] || requested;
    if (!Object.values(kdsStatusToOrderStatus).includes(status)) {
      return res.status(400).json({ error: "Invalid kitchen status" });
    }

    const existing = await prisma.order.findFirst({
      where: {
        id: req.params.orderId,
        restaurantId: restaurant.id,
        ...kitchenLocationWhere(locationContext),
        ...HIDE_UNPAID_ONLINE_ORDERS
      },
      select: { id: true, status: true, items: { select: { optionsJson: true } } }
    });
    if (!existing || !kitchenEligibleOrderItems(existing.items).length) {
      return res.status(404).json({ error: "Kitchen order not found" });
    }
    // A second tap, or a second screen, asking for the status the order already has changes nothing.
    if (existing.status === status) {
      const current = await prisma.order.findUnique({ where: { id: existing.id }, include: includeKitchenOrder() });
      return res.json({ order: kdsOrder(current) });
    }
    // The same forward-only rules as the restaurant order screen. New items on a finished check reopen it
    // where they are added (posOpenCheckService), never from here.
    try {
      assertOrderTransition(existing.status, status);
    } catch (error) {
      return res.status(error.status).json({ error: error.message, code: error.code });
    }

    // Conditional on the status just read: a void or new items that landed meanwhile are never overwritten.
    const order = await prisma.$transaction(async (tx) => {
      const moved = await tx.order.updateMany({ where: { id: existing.id, restaurantId: restaurant.id, status: existing.status }, data: { status } });
      if (moved.count !== 1) return null;
      await tx.orderStatusHistory.create({ data: { orderId: existing.id, status, note: req.body.note || `Kitchen marked ${requested}`, changedBy: req.user.id } });
      return tx.order.findUnique({ where: { id: existing.id }, include: includeKitchenOrder() });
    });
    if (!order) return res.status(409).json({ error: "Order status changed; refresh and try again.", code: "ORDER_STATUS_CONFLICT" });
    emitOrderUpdate(order);
    emitKitchenUpdate(order);
    await Promise.allSettled([notifyOrderStatusUpdate({ order })]);
    res.json({ order: kdsOrder(order) });
  } catch (error) {
    next(error);
  }
}

router.get("/orders", listKitchenOrders);
router.get("/:restaurantSlug/orders", listKitchenOrders);
router.patch("/orders/:orderId/status", updateKitchenOrderStatus);
router.patch("/:restaurantSlug/orders/:orderId/status", updateKitchenOrderStatus);

export default router;
