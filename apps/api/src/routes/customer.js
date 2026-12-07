import { Router } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { FEATURE } from "../config/entitlements.js";
import { authenticateAccessToken, forbidInSupportSession, requireAuth, requireRole } from "../middleware/auth.js";
import { assertFeatureForRestaurant } from "../middleware/entitlements.js";
import { validate } from "../middleware/validate.js";
import { findOrderForTracking, limitedTrackingOrder } from "../services/orderWorkflowService.js";
import { createOrderPayment, publicOrderPaymentStatus } from "../modules/orderPayments/orderPaymentService.js";
import { publicRestaurantProfile } from "../utils/publicRestaurant.js";
import rateLimit from "express-rate-limit";
import { signInSource } from "../services/auditService.js";
import { deleteCustomerAccount } from "../services/customerAccountDeletionService.js";

const router = Router();
const statusReaderRoles = new Set(["SUPER_ADMIN", "TENANT_OWNER", "RESTAURANT_ADMIN", "RESTAURANT_OWNER", "RESTAURANT_MANAGER", "CASHIER"]);

function bearerTokenFor(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

function canReadCustomerOrderStatus(user, order) {
  if (!user) return false;
  if (user.role === "SUPER_ADMIN") return true;
  if (statusReaderRoles.has(user.role)) return user.restaurantId === order.restaurantId;
  if (user.role === "CUSTOMER") return order.customer?.userId === user.id;
  return false;
}

// Storefront customers need each item's modifier groups (the server rejects orders missing required
// selections) but never the tenant's billing, lifecycle or internal configuration fields.
const STOREFRONT_OPTION_GROUPS = { include: { options: { orderBy: { sortOrder: "asc" } } }, orderBy: { sortOrder: "asc" } };
async function featureIncluded(restaurantId, feature) {
  try {
    await assertFeatureForRestaurant({ restaurantId, feature, method: "POST" });
    return true;
  } catch {
    return false;
  }
}

async function sendStorefront(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({
      where: { slug: req.params.slug },
      include: {
        categories: {
          where: { active: true },
          include: { items: { where: { available: true }, include: { options: true, optionGroups: STOREFRONT_OPTION_GROUPS } } },
          orderBy: { sortOrder: "asc" }
        }
      }
    });
    if (!restaurant || restaurant.status !== "ACTIVE") return res.status(404).json({ error: "Business not found" });
    await assertFeatureForRestaurant({ restaurantId: restaurant.id, feature: FEATURE.FOOD_CATALOG, method: req.method });
    const orderingEnabled = ["RESTAURANT", "COFFEE_SHOP", "BAKERY", "FOOD_TRUCK"].includes(restaurant.businessType);
    const moduleNotice = orderingEnabled
      ? null
      : { module: "FOOD_CATALOG", message: "Food retail catalog ordering is planned for this tenant type. Restaurant ordering remains the complete workflow now." };
    // What checkout will actually accept: the restaurant's switches and the plan, mirrored from the quote rules.
    const [pickupIncluded, deliveryIncluded] = await Promise.all([
      featureIncluded(restaurant.id, FEATURE.PICKUP),
      featureIncluded(restaurant.id, FEATURE.DELIVERY)
    ]);
    const fulfillment = {
      pickup: orderingEnabled && restaurant.pickupEnabled !== false && pickupIncluded,
      delivery: orderingEnabled && restaurant.deliveryEnabled === true && deliveryIncluded
    };
    res.json({ restaurant: publicRestaurantProfile(orderingEnabled ? restaurant : { ...restaurant, categories: [] }), orderingEnabled, fulfillment, moduleNotice });
  } catch (error) {
    next(error);
  }
}

router.get("/restaurants/:slug", sendStorefront);
router.get("/sites/:slug", sendStorefront);

export const createOrderSchema = z.object({
  body: z.object({
    restaurantId: z.string(),
    customer: z.object({
      name: z.string().min(2),
      email: z.string().email(),
      phone: z.string().optional()
    }),
    type: z.enum(["PICKUP", "DELIVERY"]),
    deliveryAddress: z.string().optional(),
    tipCents: z.number().int().nonnegative().default(0),
    restaurantTipCents: z.number().int().nonnegative().optional(),
    driverTipCents: z.number().int().nonnegative().optional(),
    customTipCents: z.number().int().nonnegative().optional(),
    tipPercentage: z.number().int().min(0).max(100).optional(),
    tipType: z.string().optional(),
    couponCode: z.string().optional(),
    notes: z.string().optional(),
    items: z.array(z.object({
      menuItemId: z.string(),
      quantity: z.number().int().positive(),
      options: z.array(z.object({ name: z.string(), priceCents: z.number().int() })).default([])
    })).min(1)
  })
});

export async function attachRestaurantIdBySlug(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({ where: { slug: req.params.slug }, select: { id: true, status: true } });
    if (!restaurant || restaurant.status !== "ACTIVE") return res.status(404).json({ error: "Restaurant unavailable" });
    req.body.restaurantId = restaurant.id;
    next();
  } catch (error) {
    next(error);
  }
}

export async function createOrder(req, res, next) {
  try {
    await assertFeatureForRestaurant({ restaurantId: req.body.restaurantId, feature: FEATURE.RESTAURANT_ORDERING, method: req.method });
    await assertFeatureForRestaurant({ restaurantId: req.body.restaurantId, feature: req.body.type === "DELIVERY" ? FEATURE.DELIVERY : FEATURE.PICKUP, method: req.method });
    if (req.body.couponCode) {
      await assertFeatureForRestaurant({ restaurantId: req.body.restaurantId, feature: FEATURE.COUPONS, method: req.method });
    }
    res.status(201).json(await createOrderPayment({ body: req.body, idempotencyKey: req.get("Idempotency-Key") }));
  } catch (error) {
    next(error);
  }
}

router.post("/orders", validate(createOrderSchema), createOrder);
router.post("/sites/:slug/orders", attachRestaurantIdBySlug, validate(createOrderSchema), createOrder);

export async function getOrderStatus(req, res, next) {
  try {
    const token = req.query.token?.toString();
    if (token) {
      const tracked = await findOrderForTracking(req.params.orderId, token);
      if (!tracked) return res.status(403).json({ error: "Invalid or expired tracking token" });
      if (req.params.slug && tracked.restaurant.slug !== req.params.slug) return res.status(404).json({ error: "Order not found" });
      // Customers tracking an order need to see whether it is paid, not just where it is.
      return res.json({ order: limitedTrackingOrder(tracked), payment: publicOrderPaymentStatus(tracked.restaurantOrderPayment || tracked.payment) });
    }
    const bearerToken = bearerTokenFor(req);
    if (!bearerToken) return res.status(403).json({ error: "Valid order access token is required", code: "ORDER_ACCESS_TOKEN_REQUIRED" });
    const user = await authenticateAccessToken(bearerToken);
    const order = await prisma.order.findUnique({
      where: { id: req.params.orderId },
      include: { restaurant: true, customer: true, items: true, statusHistory: true, delivery: { include: { statusHistory: true, driver: { include: { user: true } } } }, payment: true, restaurantOrderPayment: { include: { refunds: true } } }
    });
    if (!order) return res.status(404).json({ error: "Order not found" });
    if (req.params.slug && order.restaurant.slug !== req.params.slug) return res.status(404).json({ error: "Order not found" });
    if (!canReadCustomerOrderStatus(user, order)) return res.status(403).json({ error: "Order access denied", code: "ORDER_ACCESS_DENIED" });
    res.json({ order: limitedTrackingOrder(order), payment: publicOrderPaymentStatus(order.restaurantOrderPayment || order.payment) });
  } catch (error) {
    next(error);
  }
}

router.get("/orders/:orderId/status", getOrderStatus);
router.get("/sites/:slug/orders/:orderId/status", getOrderStatus);

const deleteAccountSchema = z.object({
  body: z.object({ password: z.string().min(1).max(200), confirm: z.literal("DELETE") })
});

router.use(requireAuth, requireRole("CUSTOMER"));

router.get("/me/orders", async (req, res, next) => {
  try {
    const orders = await prisma.order.findMany({
      where: { customer: { userId: req.user.id } },
      include: { restaurant: true, items: true, delivery: true },
      orderBy: { createdAt: "desc" }
    });
    res.json({ orders });
  } catch (error) {
    next(error);
  }
});

router.get("/me/loyalty", async (req, res, next) => {
  try {
    const customers = await prisma.customer.findMany({
      where: { userId: req.user.id },
      include: { restaurant: { include: { loyaltyRewards: true } }, loyaltyPoints: { orderBy: { createdAt: "desc" } } }
    });
    const allowedCustomers = [];
    for (const customer of customers) {
      try {
        await assertFeatureForRestaurant({ restaurantId: customer.restaurantId, feature: FEATURE.LOYALTY, method: req.method });
        allowedCustomers.push(customer);
      } catch (error) {
        if (error.status !== 403) throw error;
      }
    }
    const programs = allowedCustomers.map((customer) => ({
      restaurant: customer.restaurant,
      currentPoints: customer.loyaltyPoints.reduce((sum, point) => sum + point.points, 0),
      availableRewards: customer.restaurant.loyaltyRewards,
      rewardHistory: customer.loyaltyPoints
    }));
    res.json({ programs });
  } catch (error) {
    next(error);
  }
});

router.patch("/me/favorites", async (req, res, next) => {
  try {
    const customer = await prisma.customer.findFirst({ where: { userId: req.user.id, restaurantId: req.body.restaurantId } });
    if (!customer) return res.status(404).json({ error: "Customer profile not found" });
    await assertFeatureForRestaurant({ restaurantId: customer.restaurantId, feature: FEATURE.RESTAURANT_ORDERING, method: req.method });
    const updated = await prisma.customer.update({
      where: { id: customer.id },
      data: { favoriteOrdersJson: req.body.favoriteOrdersJson, favoriteItemsJson: req.body.favoriteItemsJson }
    });
    res.json({ customer: updated });
  } catch (error) {
    next(error);
  }
});

// Deleting an account needs the password again. Throttled so a stolen session cannot be used to guess it.
const accountDeletionLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false });
router.post("/me/delete-account", accountDeletionLimiter, forbidInSupportSession, validate(deleteAccountSchema), async (req, res, next) => {
  try {
    const source = signInSource(req);
    res.json(await deleteCustomerAccount({ userId: req.user.id, password: req.body.password, source: { ipAddress: source.ipAddress } }));
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});

router.post("/orders/:orderId/reorder", async (req, res, next) => {
  try {
    const previous = await prisma.order.findFirst({
      where: { id: req.params.orderId, customer: { userId: req.user.id } },
      include: { items: true, customer: true }
    });
    if (!previous) return res.status(404).json({ error: "Order not found" });
    await assertFeatureForRestaurant({ restaurantId: previous.restaurantId, feature: FEATURE.RESTAURANT_ORDERING, method: req.method });
    res.json({ reorderDraft: { restaurantId: previous.restaurantId, type: previous.type, items: previous.items } });
  } catch (error) {
    next(error);
  }
});

export default router;
