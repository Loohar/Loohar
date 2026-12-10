import bcrypt from "bcrypt";
import crypto from "crypto";
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../config/prisma.js";
import { isActiveTaxProfile, taxProfileReadiness } from "../services/taxDomain.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import { provisionRestaurantTenant } from "../modules/platformBilling/platformBillingService.js";
import { recordAudit } from "../services/auditService.js";
import { indexingBlockers, isRestaurantIndexable } from "../services/searchIndexPolicy.js";
import adminFinancialRoutes from "./adminFinancials.js";
import { clearMfa } from "../services/mfaService.js";
import { sendAccountSetupEmail } from "../services/accountAccessService.js";
import { ADMIN_ROLES, stepUpIsFresh, STEP_UP_WINDOW_MS as STEP_UP_MS, APPROVAL_ACTIONS, APPROVAL_TTL_MS, detailHash, effectiveAdminRole, enforceAdminPolicy } from "../services/adminAccess.js";
import { verifyMfaForUser } from "../services/mfaService.js";
import { listFleet, publicDevice, revokeDeviceByAdmin } from "../services/deviceFleetService.js";
import { reactivatePosDevice } from "../services/posService.js";
import { decideCommand, listCommands, requestCommand } from "../services/deviceCommandService.js";
import { endSupportSession, listSupportSessions, startSupportSession } from "../services/supportSessionService.js";
import { revokeAllUserSessions, revokeRestaurantSessions } from "../services/authSessionService.js";
import { DNS_TARGET, ensureDomain, ensureWebsiteSettings } from "../services/websiteService.js";
import { domainInfoForRestaurant, domainUpdateDataForRestaurant } from "../services/domainService.js";
import { maskEmail, normalizeEmail } from "../utils/authSecurity.js";
import { sanitizeUser } from "../utils/sanitize.js";
import { signAccessToken } from "../utils/tokens.js";
import { validatePublicSlug } from "../../../shared/reservedSlugs.js";

const router = Router();
router.use(requireAuth, requireRole("SUPER_ADMIN"), enforceAdminPolicy);
router.use("/financials", adminFinancialRoutes);

// ---- Administrator roles, step-up and dual approval ----
const roleEnum = z.enum(ADMIN_ROLES);

router.get("/me/permissions", async (req, res) => {
  res.json({ role: req.adminRole, permissions: req.adminPermissions, stepUpWindowMinutes: Math.round(STEP_UP_MS / 60000) });
});

// Fresh two-step verification for sensitive actions. It refreshes this session's verification time.
router.post("/step-up", async (req, res, next) => {
  try {
    const { code, recoveryCode } = req.body || {};
    if (!code && !recoveryCode) return res.status(400).json({ error: "Provide your authenticator code.", code: "ADMIN_STEP_UP_CODE_REQUIRED" });
    await verifyMfaForUser({ userId: req.user.id, code: code ? String(code) : undefined, recoveryCode: recoveryCode ? String(recoveryCode) : undefined });
    await prisma.authSession.update({ where: { id: req.user.sessionId }, data: { mfaVerifiedAt: new Date() } });
    await recordAudit({ actorUserId: req.user.id, action: "admin.step_up", entityType: "User", entityId: req.user.id });
    res.json({ verified: true, validForMinutes: Math.round(STEP_UP_MS / 60000) });
  } catch (error) { next(error); }
});

router.get("/admins", async (_req, res, next) => {
  try {
    const admins = await prisma.user.findMany({ where: { role: "SUPER_ADMIN" }, select: { id: true, name: true, email: true, status: true, adminRole: true, createdAt: true, lastLoginAt: true }, orderBy: { createdAt: "asc" } });
    res.json({ admins: admins.map((admin) => ({ ...admin, email: maskEmail(admin.email), effectiveRole: effectiveAdminRole(admin), legacyUnassigned: !admin.adminRole })) });
  } catch (error) { next(error); }
});

const ownerWhere = { role: "SUPER_ADMIN", status: "ACTIVE", OR: [{ adminRole: null }, { adminRole: "PLATFORM_OWNER" }] };

// Changes to administrators are serialized and re-checked inside the lock: two owners acting on each
// other at the same moment must not both succeed, or the platform could be left with no owner.
async function changeAdministrator(actorUserId, targetUserId, removesOwner, change) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('loohar-admin-change'))`;
    if (!await tx.user.findFirst({ where: { ...ownerWhere, id: actorUserId }, select: { id: true } })) {
      throw Object.assign(new Error("Your administrator access changed. Sign in again."), { status: 403, code: "ADMIN_PERMISSION_DENIED" });
    }
    if (removesOwner && !await tx.user.count({ where: { ...ownerWhere, id: { not: targetUserId } } })) {
      throw Object.assign(new Error("The last platform owner cannot be removed."), { status: 409, code: "ADMIN_LAST_OWNER" });
    }
    return change(tx);
  });
}

router.patch("/admins/:userId/role", validate(z.object({ body: z.object({ role: roleEnum, approvalId: z.string().optional() }) })), async (req, res, next) => {
  try {
    if (req.params.userId === req.user.id) return res.status(403).json({ error: "You cannot change your own administrator role.", code: "ADMIN_SELF_CHANGE_FORBIDDEN" });
    const target = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { id: true, role: true, adminRole: true, status: true } });
    if (!target || target.role !== "SUPER_ADMIN") return res.status(404).json({ error: "Administrator not found", code: "ADMIN_NOT_FOUND" });
    const before = effectiveAdminRole(target);
    await changeAdministrator(req.user.id, target.id, before === "PLATFORM_OWNER" && req.body.role !== "PLATFORM_OWNER", (tx) =>
      tx.user.update({ where: { id: target.id }, data: { adminRole: req.body.role, sessionVersion: { increment: 1 } } }));
    await revokeAllUserSessions({ userId: target.id, reason: "admin_role_changed" });
    await recordAudit({ actorUserId: req.user.id, action: "admin.role.changed", entityType: "User", entityId: target.id, metadata: { from: before, to: req.body.role, approvalId: req.body.approvalId } });
    res.json({ administrator: { id: target.id, role: req.body.role } });
  } catch (error) { next(error); }
});

router.post("/admins", validate(z.object({ body: z.object({ email: z.string().email().max(200), name: z.string().min(2).max(120), role: roleEnum, approvalId: z.string().optional() }) })), async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) return res.status(409).json({ error: "An account with that email already exists.", code: "ADMIN_EMAIL_EXISTS" });
    const temporaryPassword = generateTemporaryPassword();
    const created = await prisma.user.create({
      data: { email, name: req.body.name, role: "SUPER_ADMIN", adminRole: req.body.role, status: "PASSWORD_RESET_REQUIRED", forcePasswordChange: true, temporaryPassword: true, passwordHash: await bcrypt.hash(temporaryPassword, 12) },
      select: { id: true, email: true, name: true, role: true, status: true, adminRole: true, forcePasswordChange: true, temporaryPassword: true, passwordChangedAt: true, lastLoginAt: true, restaurantId: true }
    });
    await sendAccountSetupEmail({ user: created }).catch(() => {});
    await recordAudit({ actorUserId: req.user.id, action: "admin.created", entityType: "User", entityId: created.id, metadata: { role: req.body.role, approvalId: req.body.approvalId } });
    res.status(201).json({ administrator: { id: created.id, name: created.name, role: created.adminRole, status: created.status } });
  } catch (error) { next(error); }
});

// Dual approval: one administrator asks, a different one approves the exact action, the first one then runs it.
router.post("/approvals", async (req, res, next) => {
  try {
    const { action, targetId, reason, detail } = req.body || {};
    const definition = APPROVAL_ACTIONS[action];
    if (!definition) return res.status(400).json({ error: "Unknown approval action.", code: "APPROVAL_ACTION_UNKNOWN" });
    if (!req.adminPermissions.includes(definition.permission)) return res.status(403).json({ error: "Your role does not allow requesting this action.", code: "ADMIN_PERMISSION_DENIED" });
    const why = String(reason || "").trim();
    if (!targetId || why.length < 10 || why.length > 500) return res.status(400).json({ error: "Provide a target and a reason of 10 to 500 characters.", code: "APPROVAL_INPUT_INVALID" });
    const row = await prisma.adminApproval.create({ data: { action, targetId: String(targetId), detailHash: detailHash(detail), detailJson: detail || {}, reason: why, requestedByUserId: req.user.id, expiresAt: new Date(Date.now() + APPROVAL_TTL_MS) } });
    await recordAudit({ actorUserId: req.user.id, action: "admin.approval.requested", entityType: "AdminApproval", entityId: row.id, metadata: { action, targetId: row.targetId } });
    res.status(201).json({ approval: { id: row.id, action, targetId: row.targetId, status: row.status, expiresAt: row.expiresAt } });
  } catch (error) { next(error); }
});
router.get("/approvals", async (_req, res, next) => {
  try {
    res.json({ approvals: await prisma.adminApproval.findMany({ orderBy: { createdAt: "desc" }, take: 100 }) });
  } catch (error) { next(error); }
});
async function decideApproval(req, res, next, decision) {
  try {
    const row = await prisma.adminApproval.findUnique({ where: { id: req.params.approvalId } });
    if (!row) return res.status(404).json({ error: "Approval request not found", code: "APPROVAL_NOT_FOUND" });
    if (row.requestedByUserId === req.user.id) return res.status(403).json({ error: "You cannot approve your own request.", code: "APPROVAL_SELF_FORBIDDEN" });
    if (!req.adminPermissions.includes(APPROVAL_ACTIONS[row.action]?.permission)) return res.status(403).json({ error: "Your role does not allow deciding this request.", code: "ADMIN_PERMISSION_DENIED" });
    if (row.status !== "PENDING" || new Date(row.expiresAt).getTime() <= Date.now()) return res.status(409).json({ error: "This request is no longer pending.", code: "APPROVAL_NOT_PENDING" });
    if (decision === "APPROVED" && !stepUpIsFresh(req)) return res.status(403).json({ error: "Confirm with your authenticator code to approve.", code: "ADMIN_STEP_UP_REQUIRED" });
    const changed = await prisma.adminApproval.updateMany({ where: { id: row.id, status: "PENDING" }, data: { status: decision, decidedByUserId: req.user.id, decidedAt: new Date() } });
    if (changed.count !== 1) return res.status(409).json({ error: "This request was just decided.", code: "APPROVAL_NOT_PENDING" });
    await recordAudit({ actorUserId: req.user.id, action: `admin.approval.${decision.toLowerCase()}`, entityType: "AdminApproval", entityId: row.id, metadata: { action: row.action, targetId: row.targetId, requestedByUserId: row.requestedByUserId } });
    res.json({ approval: { id: row.id, status: decision } });
  } catch (error) { next(error); }
}
router.post("/approvals/:approvalId/approve", (req, res, next) => decideApproval(req, res, next, "APPROVED"));
router.post("/approvals/:approvalId/reject", (req, res, next) => decideApproval(req, res, next, "REJECTED"));


const tenantInclude = {
  users: { select: { id: true, email: true, name: true, role: true, status: true, restaurantId: true, forcePasswordChange: true, temporaryPassword: true, passwordChangedAt: true, lastLoginAt: true, createdAt: true, updatedAt: true } },
  websiteSettings: true,
  domains: true,
  deliveryZones: true,
  subscriptions: { include: { plan: true } },
  locations: { include: { taxProfiles: { orderBy: { effectiveAt: "desc" } } } },
  platformSubscriptions: { include: { plan: true }, orderBy: { updatedAt: "desc" }, take: 1 },
  trialEnrollments: { orderBy: { createdAt: "desc" }, take: 1 },
  notificationSchedules: { orderBy: { scheduledFor: "asc" }, take: 6 },
  savingsBaseline: true,
  _count: { select: { orders: true, menuItems: true, drivers: true, customers: true } }
};

function adminOnboardingSummary(restaurant) {
  const website = restaurant.websiteSettings || {};
  const domain = restaurant.domains?.[0] || {};
  const ownerReady = (restaurant.users || []).some((user) => ["TENANT_OWNER", "RESTAURANT_OWNER", "RESTAURANT_ADMIN"].includes(user.role) && user.status === "ACTIVE");
  const activeLocations = (restaurant.locations || []).filter((location) => location.active !== false);
  const taxReady = activeLocations.length > 0 && activeLocations.every((location) =>
    (location.taxProfiles || []).some((profile) => isActiveTaxProfile(profile))
  );
  const sections = {
    business: Boolean(restaurant.name && restaurant.slug && restaurant.email && restaurant.phone && restaurant.address && restaurant.city && restaurant.state && restaurant.zip),
    owner: ownerReady,
    branding: Boolean((website.logoUrl || restaurant.logoUrl) && website.heroImageUrl),
    content: Boolean(website.heroTitle && website.heroSubtitle && website.aboutStory),
    hours: Boolean(website.storeHoursJson || restaurant.storeHoursJson),
    fulfillment: Boolean(restaurant.pickupEnabled || restaurant.deliveryEnabled) && (!restaurant.deliveryEnabled || (restaurant.deliveryZones || []).length > 0 || Number(restaurant.deliveryRadiusMiles || 0) > 0),
    tax: taxReady,
    menu: (restaurant._count?.menuItems || 0) > 0,
    domain: Boolean(domain.defaultSubdomain || restaurant.slug),
    payments: Boolean(restaurant.settingsJson?.paymentSetup?.status === "CONNECTED" || restaurant.settingsJson?.paymentSetup?.connected === true)
  };
  const completedSectionCount = Object.values(sections).filter(Boolean).length;
  const completionPercentage = Math.round((completedSectionCount / Object.keys(sections).length) * 100);
  return {
    status: restaurant.onboardingStatus,
    currentStep: restaurant.onboardingCurrentStep,
    completionPercentage,
    websitePublished: Boolean(restaurant.websitePublishedAt),
    websitePublishedAt: restaurant.websitePublishedAt,
    orderingEnabled: Boolean(restaurant.settingsJson?.onlineOrderingEnabled),
    paymentConnected: sections.payments,
    taxStatus: taxReady ? "ACTIVE" : activeLocations[0]?.taxStatus || "UNCONFIGURED",
    domainStatus: domain.domainStatus || "NOT_CONFIGURED",
    lastUpdatedAt: restaurant.onboardingUpdatedAt || restaurant.updatedAt
  };
}

function attachAdminOnboardingSummary(restaurant) {
  return { ...restaurant, onboarding: adminOnboardingSummary(restaurant) };
}

function generateTemporaryPassword() {
  return `Temp-${crypto.randomBytes(9).toString("base64url")}1!`;
}

const restaurantSchema = z.object({
  body: z.object({
    name: z.string().min(2).optional(),
    businessName: z.string().min(2),
    publicBusinessName: z.string().min(2).optional(),
    businessType: z.enum(["RESTAURANT", "COFFEE_SHOP", "BAKERY", "FOOD_TRUCK", "CONVENIENCE_STORE", "GAS_STATION_FOOD_SHOP", "LIQUOR_STORE", "OTHER_FOOD_RETAIL"]).default("RESTAURANT"),
    enabledModules: z.array(z.enum(["RESTAURANT_ORDERING", "PICKUP", "DELIVERY", "DRIVER_MANAGEMENT", "LOYALTY", "COUPONS", "DELIVERY_ZONES", "FOOD_CATALOG", "POS_REGISTER", "POS_KIOSK_MODE"])).default(["RESTAURANT_ORDERING", "PICKUP", "DELIVERY", "DRIVER_MANAGEMENT", "LOYALTY", "COUPONS", "DELIVERY_ZONES", "FOOD_CATALOG"]),
    slug: z.string().min(2).regex(/^[a-z0-9-]+$/),
    email: z.string().email().optional(),
    phone: z.string().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    zip: z.string().optional(),
    timezone: z.string().optional(),
    brandingJson: z.record(z.string(), z.unknown()).optional(),
    settingsJson: z.record(z.string(), z.unknown()).optional(),
    deliveryEnabled: z.boolean().optional(),
    pickupEnabled: z.boolean().optional(),
    websiteEnabled: z.boolean().optional(),
    cuisineType: z.string().optional(),
    ownerEmail: z.string().email(),
    ownerPassword: z.string().min(8).optional(),
    ownerTemporaryPassword: z.string().min(8).optional(),
    planCode: z.enum(["STARTER", "PROFESSIONAL", "ENTERPRISE"]).default("STARTER"),
    billingMode: z.enum(["INTRO_TRIAL", "PAYMENT_LINK", "STRIPE_CHECKOUT", "COMPLIMENTARY", "MANUAL_INVOICE", "DRAFT"]).default("INTRO_TRIAL")
  })
});

function normalizeTenantPayload(req, res, next) {
  const body = { ...req.body };
  const businessName = body.businessName || body.name;
  const publicBusinessName = body.publicBusinessName || body.name || businessName;
  const slug = (body.slug || businessName?.toLowerCase()?.trim()?.replace(/[^a-z0-9]+/g, "-")?.replace(/^-+|-+$/g, "") || "").toLowerCase();
  req.body = {
    ...body,
    name: body.name || publicBusinessName || businessName,
    businessName,
    publicBusinessName,
    slug,
    email: body.businessEmail ? normalizeEmail(body.businessEmail) : body.email ? normalizeEmail(body.email) : body.email,
    ownerEmail: body.ownerEmail ? normalizeEmail(body.ownerEmail) : body.ownerEmail,
    restaurantAdminEmail: body.restaurantAdminEmail ? normalizeEmail(body.restaurantAdminEmail) : body.restaurantAdminEmail,
    cuisineType: body.categoryLabel || body.cuisineType,
    planCode: (body.planCode || body.plan || "STARTER").toString().toUpperCase(),
    billingMode: (body.billingMode || "INTRO_TRIAL").toString().toUpperCase()
  };
  next();
}

async function listBusinesses(req, res, next) {
  try {
    const where = {
      ...(req.query.includeDeleted === "true" ? {} : { status: { not: "DELETED" } }),
      ...(req.query.businessType ? { businessType: req.query.businessType } : {})
    };
    const restaurants = await prisma.restaurant.findMany({
      where,
      include: tenantInclude,
      orderBy: { createdAt: "desc" }
    });
    const businesses = restaurants.map(attachAdminOnboardingSummary);
    res.json({ restaurants: businesses, businesses });
  } catch (error) {
    next(error);
  }
}

router.get("/restaurants", listBusinesses);
router.get("/businesses", listBusinesses);
router.get("/tenants", listBusinesses);

router.get("/dashboard-summary", async (req, res, next) => {
  try {
    const [
      totalBusinesses,
      activeBusinesses,
      suspendedBusinesses,
      totalCustomers,
      totalOrders,
      orderVolume,
      activeDrivers,
      professionalPlans,
      enterprisePlans
    ] = await Promise.all([
      prisma.restaurant.count({ where: { status: { not: "DELETED" } } }),
      prisma.restaurant.count({ where: { status: "ACTIVE" } }),
      prisma.restaurant.count({ where: { status: "SUSPENDED" } }),
      prisma.customer.count(),
      prisma.order.count(),
      prisma.order.aggregate({ _sum: { totalCents: true } }),
      prisma.driver.count({ where: { available: true, user: { status: "ACTIVE" } } }),
      prisma.tenantSubscription.count({ where: { active: true, plan: { code: "PROFESSIONAL" } } }),
      prisma.tenantSubscription.count({ where: { active: true, plan: { code: "ENTERPRISE" } } })
    ]);
    res.json({
      totalBusinesses,
      activeBusinesses,
      suspendedBusinesses,
      totalCustomers,
      totalOrders,
      grossOrderVolume: orderVolume._sum.totalCents || 0,
      activeDrivers,
      professionalPlans,
      enterprisePlans
    });
  } catch (error) {
    next(error);
  }
});

async function createBusiness(req, res, next) {
  try {
    const idempotencyKey = (req.get("Idempotency-Key") || "").trim();
    const restaurantData = req.body;
    const slugValidation = validatePublicSlug(restaurantData.slug);
    if (!slugValidation.ok) return res.status(400).json({ error: slugValidation.error });
    const auditMetadata = idempotencyKey ? { idempotencyKey } : undefined;
    const result = await provisionRestaurantTenant({
      body: { ...restaurantData, slug: slugValidation.slug },
      actorUserId: req.user.id,
      source: "SUPER_ADMIN",
      idempotencyKey,
      auditMetadata
    });
    const restaurant = attachAdminOnboardingSummary(result.restaurant);
    res.status(201).json({ restaurant, business: restaurant, generatedAccounts: result.generatedAccounts });
  } catch (error) {
    next(error);
  }
}

router.post("/restaurants", normalizeTenantPayload, validate(restaurantSchema), createBusiness);
router.post("/businesses", normalizeTenantPayload, validate(restaurantSchema), createBusiness);
router.post("/tenants", normalizeTenantPayload, validate(restaurantSchema), createBusiness);

async function getBusiness(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: req.params.restaurantId || req.params.businessId },
      include: tenantInclude
    });
    if (!restaurant) return res.status(404).json({ error: "Business not found" });
    res.json({ restaurant, business: restaurant });
  } catch (error) {
    next(error);
  }
}

router.get("/restaurants/:restaurantId", getBusiness);
router.get("/businesses/:businessId", getBusiness);
router.get("/tenants/:businessId", getBusiness);

async function getTenantUsers(req, res, next) {
  try {
    const restaurantId = req.params.tenantId || req.params.restaurantId || req.params.businessId;
    const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurantId }, select: { id: true, name: true, businessName: true, slug: true } });
    if (!restaurant) return res.status(404).json({ error: "Business not found" });
    const users = await prisma.user.findMany({
      where: { restaurantId },
      select: { id: true, email: true, name: true, role: true, status: true, restaurantId: true, forcePasswordChange: true, temporaryPassword: true, passwordChangedAt: true, lastLoginAt: true, createdAt: true, updatedAt: true },
      orderBy: [{ role: "asc" }, { createdAt: "asc" }]
    });
    res.json({ restaurant, business: restaurant, users });
  } catch (error) {
    next(error);
  }
}

router.get("/tenants/:tenantId/users", getTenantUsers);
router.get("/restaurants/:restaurantId/users", getTenantUsers);
router.get("/businesses/:businessId/users", getTenantUsers);

async function getBusinessAudit(req, res, next) {
  try {
    const businessId = req.params.restaurantId || req.params.businessId;
    const [restaurant, auditLogs] = await Promise.all([
      prisma.restaurant.findUnique({ where: { id: businessId }, select: { id: true, name: true, businessName: true, slug: true } }),
      prisma.auditLog.findMany({
        where: { restaurantId: businessId },
        include: { actor: { select: { id: true, name: true, role: true } }, restaurant: { select: { id: true, name: true, slug: true } } },
        orderBy: { createdAt: "desc" },
        take: 200
      })
    ]);
    if (!restaurant) return res.status(404).json({ error: "Business not found" });
    res.json({ restaurant, business: restaurant, auditLogs });
  } catch (error) {
    next(error);
  }
}

router.get("/restaurants/:restaurantId/audit", getBusinessAudit);
router.get("/businesses/:businessId/audit", getBusinessAudit);
router.get("/tenants/:businessId/audit", getBusinessAudit);

async function updateBusiness(req, res, next) {
  try {
    const restaurantId = req.params.restaurantId || req.params.businessId;
    const ownerEmail = req.body.ownerEmail ? normalizeEmail(req.body.ownerEmail) : req.body.ownerEmail;
    const data = {
      ...req.body,
      ...(req.body.publicBusinessName ? { businessName: req.body.publicBusinessName } : {}),
      ...(req.body.businessEmail ? { email: normalizeEmail(req.body.businessEmail) } : {}),
      ...(req.body.categoryLabel ? {} : {})
    };
    delete data.publicBusinessName;
    delete data.businessEmail;
    delete data.categoryLabel;
    delete data.plan;
    delete data.planCode;
    delete data.ownerEmail;
    delete data.websiteEnabled;
    delete data.cuisineType;
    delete data.customDomain;
    delete data.domainStatus;
    if (data.name && !data.businessName) data.businessName = data.name;
    if (data.slug) {
      const slugValidation = validatePublicSlug(data.slug);
      if (!slugValidation.ok) return res.status(400).json({ error: slugValidation.error });
      data.slug = slugValidation.slug;
    }
    const existingSlug = data.slug ? await prisma.restaurant.findFirst({ where: { slug: data.slug, NOT: { id: restaurantId } }, select: { id: true } }) : null;
    if (existingSlug) return res.status(409).json({ error: `Slug "${data.slug}" is already used by another tenant.` });

    const updatedRestaurant = await prisma.restaurant.update({ where: { id: restaurantId }, data });
    if (ownerEmail) {
      const currentOwner = await prisma.user.findFirst({ where: { restaurantId, role: { in: ["TENANT_OWNER", "RESTAURANT_OWNER"] } } });
      const emailOwner = await prisma.user.findFirst({ where: { email: { equals: ownerEmail, mode: "insensitive" } } });
      if (emailOwner && emailOwner.id !== currentOwner?.id) {
        return res.status(409).json({ error: `Owner email "${ownerEmail}" is already used by another account.` });
      }
      if (currentOwner) {
        await prisma.user.update({ where: { id: currentOwner.id }, data: { email: ownerEmail } });
      }
    }
    const restaurant = await prisma.restaurant.findUnique({ where: { id: updatedRestaurant.id }, include: tenantInclude });
    await recordAudit({ actorUserId: req.user.id, restaurantId: restaurant.id, action: "business.updated", entityType: "Business", entityId: restaurant.id });
    res.json({ restaurant, business: restaurant });
  } catch (error) {
    next(error);
  }
}

// ---- Tenant purpose and search eligibility ----
// Purpose (TEST, DEMO, INTERNAL, PILOT, LIVE) says what a restaurant is for. It does not touch plans,
// entitlements, tax, payments or publication, and promoting to LIVE activates nothing else.
const purposeSchema = z.object({
  purpose: z.enum(["TEST", "DEMO", "INTERNAL", "PILOT", "LIVE"]),
  reason: z.string().trim().min(3).max(500),
  searchIndexingAuthorized: z.boolean().optional()
});

async function explainRestaurantIndexing(restaurantId) {
  const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurantId }, include: { websiteSettings: { select: { websiteEnabled: true, indexingEnabled: true } } } });
  if (!restaurant) return null;
  const input = { restaurant, website: restaurant.websiteSettings };
  return {
    restaurantId: restaurant.id,
    slug: restaurant.slug,
    tenantPurpose: restaurant.tenantPurpose,
    searchIndexingAuthorized: restaurant.searchIndexingAuthorized,
    eligibleHere: isRestaurantIndexable(input),
    blockersHere: indexingBlockers(input),
    eligibleInProduction: isRestaurantIndexable(input, { NODE_ENV: "production" }),
    blockersInProduction: indexingBlockers(input, { NODE_ENV: "production" })
  };
}

router.get("/restaurants/:restaurantId/indexing", async (req, res, next) => {
  try {
    const report = await explainRestaurantIndexing(req.params.restaurantId);
    if (!report) return res.status(404).json({ error: "Restaurant not found", code: "RESTAURANT_NOT_FOUND" });
    res.json(report);
  } catch (error) {
    next(error);
  }
});

router.get("/restaurants/:restaurantId/purpose-history", async (req, res, next) => {
  try {
    const changes = await prisma.tenantPurposeChange.findMany({ where: { restaurantId: req.params.restaurantId }, orderBy: { createdAt: "asc" }, take: 200 });
    res.json({ changes });
  } catch (error) {
    next(error);
  }
});

router.patch("/restaurants/:restaurantId/purpose", validate(z.object({ body: purposeSchema })), async (req, res, next) => {
  try {
    const { purpose, reason } = req.body;
    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Restaurant" WHERE id = ${req.params.restaurantId} FOR UPDATE`;
      const restaurant = await tx.restaurant.findUnique({ where: { id: req.params.restaurantId } });
      if (!restaurant) return { notFound: true };
      if (purpose === "LIVE" && restaurant.status !== "ACTIVE") return { refused: "Only an ACTIVE restaurant can be promoted to LIVE.", code: "PURPOSE_RESTAURANT_NOT_ACTIVE" };
      // Authorization to index is only meaningful for PILOT; every other purpose clears it.
      const authorized = purpose === "PILOT" ? Boolean(req.body.searchIndexingAuthorized) : false;
      if (restaurant.tenantPurpose === purpose && restaurant.searchIndexingAuthorized === authorized) return { unchanged: true, restaurant };
      const updated = await tx.restaurant.update({ where: { id: restaurant.id }, data: { tenantPurpose: purpose, searchIndexingAuthorized: authorized } });
      const change = await tx.tenantPurposeChange.create({
        data: { restaurantId: restaurant.id, fromPurpose: restaurant.tenantPurpose, toPurpose: purpose, indexingAuthorizedBefore: restaurant.searchIndexingAuthorized, indexingAuthorizedAfter: authorized, changedByUserId: req.user.id, reason }
      });
      await tx.auditLog.create({
        data: { actorUserId: req.user.id, restaurantId: restaurant.id, action: "tenant.purpose.changed", entityType: "Restaurant", entityId: restaurant.id, metadataJson: { from: restaurant.tenantPurpose, to: purpose, indexingAuthorizedBefore: restaurant.searchIndexingAuthorized, indexingAuthorizedAfter: authorized, reason, changeId: change.id } }
      });
      return { restaurant: updated, change };
    });
    if (result.notFound) return res.status(404).json({ error: "Restaurant not found", code: "RESTAURANT_NOT_FOUND" });
    if (result.refused) return res.status(409).json({ error: result.refused, code: result.code });
    const indexing = await explainRestaurantIndexing(req.params.restaurantId);
    res.json({ unchanged: Boolean(result.unchanged), tenantPurpose: result.restaurant.tenantPurpose, searchIndexingAuthorized: result.restaurant.searchIndexingAuthorized, indexing });
  } catch (error) {
    next(error);
  }
});

router.patch("/restaurants/:restaurantId", updateBusiness);
router.patch("/businesses/:businessId", updateBusiness);
router.patch("/tenants/:businessId", updateBusiness);

async function suspendBusiness(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.update({ where: { id: req.params.restaurantId || req.params.businessId }, data: { status: "SUSPENDED" } });
    await revokeRestaurantSessions({ restaurantId: restaurant.id, reason: "business_suspended" });
    await recordAudit({ actorUserId: req.user.id, restaurantId: restaurant.id, action: "business.suspended", entityType: "Business", entityId: restaurant.id });
    res.json({ restaurant, business: restaurant });
  } catch (error) {
    next(error);
  }
}

router.post("/restaurants/:restaurantId/suspend", suspendBusiness);
router.post("/businesses/:businessId/suspend", suspendBusiness);
router.post("/tenants/:businessId/suspend", suspendBusiness);

async function activateBusiness(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.update({ where: { id: req.params.restaurantId || req.params.businessId }, data: { status: "ACTIVE" } });
    await recordAudit({ actorUserId: req.user.id, restaurantId: restaurant.id, action: "business.activated", entityType: "Business", entityId: restaurant.id });
    res.json({ restaurant, business: restaurant });
  } catch (error) {
    next(error);
  }
}

async function updateBusinessStatus(req, res, next) {
  try {
    const status = req.body.status;
    if (!["ACTIVE", "SUSPENDED", "PENDING", "DELETED"].includes(status)) return res.status(400).json({ error: "Status must be ACTIVE, SUSPENDED, PENDING, or DELETED." });
    const restaurant = await prisma.restaurant.update({ where: { id: req.params.restaurantId || req.params.businessId }, data: { status }, include: tenantInclude });
    if (["SUSPENDED", "DELETED"].includes(status)) {
      await revokeRestaurantSessions({ restaurantId: restaurant.id, reason: `business_${status.toLowerCase()}` });
    }
    await recordAudit({ actorUserId: req.user.id, restaurantId: restaurant.id, action: "business.status.updated", entityType: "Business", entityId: restaurant.id, metadata: { status: req.body.status } });
    res.json({ restaurant, business: restaurant });
  } catch (error) {
    next(error);
  }
}

router.post("/restaurants/:restaurantId/activate", activateBusiness);
router.post("/businesses/:businessId/activate", activateBusiness);
router.post("/tenants/:businessId/activate", activateBusiness);
router.patch("/restaurants/:restaurantId/status", updateBusinessStatus);
router.patch("/businesses/:businessId/status", updateBusinessStatus);
router.patch("/tenants/:businessId/status", updateBusinessStatus);
router.delete("/restaurants/:restaurantId", async (req, res, next) => {
  req.body.status = "DELETED";
  return updateBusinessStatus(req, res, next);
});
router.delete("/businesses/:businessId", async (req, res, next) => {
  req.body.status = "DELETED";
  return updateBusinessStatus(req, res, next);
});
router.delete("/tenants/:businessId", async (req, res, next) => {
  req.body.status = "DELETED";
  return updateBusinessStatus(req, res, next);
});

// Support sessions (replace silent impersonation). A reason is mandatory; the owner can see it.
async function openSupportSession(req, res, next) {
  try {
    const { record, target, session } = await startSupportSession({ admin: req.user, restaurantId: req.params.restaurantId, body: req.body, req });
    res.status(201).json({
      accessToken: signAccessToken(target, session),
      refreshToken: null,
      expiresAt: session.expiresAt,
      impersonatedUser: sanitizeUser(target),
      supportSession: { id: record.id, reason: record.reason, ticketRef: record.ticketRef, startedAt: record.startedAt, expiresAt: record.expiresAt }
    });
  } catch (error) {
    next(error);
  }
}
router.post("/restaurants/:restaurantId/support-sessions", openSupportSession);
router.post("/restaurants/:restaurantId/impersonate", openSupportSession);
router.get("/devices", async (req, res, next) => {
  try {
    const status = ["PENDING", "ACTIVE", "SUSPENDED", "REVOKED"].includes(String(req.query.status || "")) ? String(req.query.status) : undefined;
    res.json(await listFleet({ restaurantId: req.query.restaurantId ? String(req.query.restaurantId) : undefined, status }));
  } catch (error) { next(error); }
});
router.post("/devices/:deviceId/revoke", async (req, res, next) => {
  try {
    res.json({ device: await revokeDeviceByAdmin({ deviceId: req.params.deviceId, adminUserId: req.user.id, reason: req.body?.reason }) });
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});
// The only way to bring back a device Loohar revoked.
router.post("/devices/:deviceId/reactivate", async (req, res, next) => {
  try {
    const found = await prisma.posDevice.findUnique({ where: { id: req.params.deviceId }, select: { id: true, restaurantId: true } });
    if (!found) return res.status(404).json({ error: "Device not found.", code: "DEVICE_NOT_FOUND" });
    const device = await reactivatePosDevice({ restaurantId: found.restaurantId, actorUserId: req.user.id, deviceId: found.id, reason: req.body?.reason, byPlatform: true });
    res.json({ device: publicDevice(device) });
  } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
});
// Remote device commands. The restaurant is read from the stored device or command, never from the request, and the service
// filters every query by it. Requesting and deciding are separate administrators for destructive commands.
const commandRoute = (fn) => async (req, res, next) => {
  try { res.json(await fn(req)); } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
};
router.get("/devices/:deviceId/commands", commandRoute(async (req) => {
  const device = await prisma.posDevice.findUnique({ where: { id: req.params.deviceId }, select: { id: true, restaurantId: true } });
  if (!device) { const e = new Error("Device not found."); e.status = 404; e.code = "DEVICE_NOT_FOUND"; throw e; }
  return { commands: await listCommands({ restaurantId: device.restaurantId, deviceId: device.id }) };
}));
router.post("/devices/:deviceId/commands", commandRoute(async (req) => {
  const device = await prisma.posDevice.findUnique({ where: { id: req.params.deviceId }, select: { id: true, restaurantId: true } });
  if (!device) { const e = new Error("Device not found."); e.status = 404; e.code = "DEVICE_NOT_FOUND"; throw e; }
  const { command, replayed } = await requestCommand({ restaurantId: device.restaurantId, deviceId: device.id, actorUserId: req.user.id, input: { commandType: req.body?.commandType, idempotencyKey: req.body?.idempotencyKey, reason: req.body?.reason, params: req.body?.params } });
  const { signature, paramsJson, ...safe } = command;
  return { command: safe, replayed };
}));
const decideRoute = (approve) => commandRoute(async (req) => {
  const command = await prisma.posDeviceCommand.findUnique({ where: { id: req.params.commandId }, select: { id: true, restaurantId: true } });
  if (!command) { const e = new Error("Command not found."); e.status = 404; e.code = "COMMAND_NOT_FOUND"; throw e; }
  return decideCommand({ restaurantId: command.restaurantId, commandId: command.id, actorUserId: req.user.id, approve });
});
router.post("/device-commands/:commandId/approve", decideRoute(true));
router.post("/device-commands/:commandId/reject", decideRoute(false));
router.get("/support-sessions", async (req, res, next) => {
  try {
    res.json({ supportSessions: await listSupportSessions({ restaurantId: req.query.restaurantId ? String(req.query.restaurantId) : undefined }) });
  } catch (error) { next(error); }
});
router.post("/support-sessions/:supportSessionId/end", async (req, res, next) => {
  try {
    const record = await endSupportSession({ supportSessionId: req.params.supportSessionId, endedByUserId: req.user.id, endReason: req.body?.reason || "ended by administrator" });
    res.json({ supportSession: record });
  } catch (error) { next(error); }
});

router.post("/users/:userId/mfa/reset", async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.params.userId }, select: { id: true, role: true, restaurantId: true, mfaEnabled: true } });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.id === req.user.id) return res.status(403).json({ error: "Super Admins cannot reset their own MFA.", code: "MFA_SELF_RESET_FORBIDDEN" });
    if (user.role === "SUPER_ADMIN") return res.status(403).json({ error: "Use a dedicated super-admin recovery flow for platform owner accounts.", code: "MFA_SUPER_ADMIN_RESET_FORBIDDEN" });
    await clearMfa({ userId: user.id, reason: "mfa_reset_by_super_admin" });
    await recordAudit({ actorUserId: req.user.id, restaurantId: user.restaurantId || null, action: "mfa.reset_by_super_admin", entityType: "User", entityId: user.id, metadata: { reason: String(req.body?.reason || "").slice(0, 300) || null } });
    res.json({ ok: true, userId: user.id, mfaEnabled: false });
  } catch (error) {
    next(error);
  }
});

router.post("/users/:userId/reset-password", async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.params.userId },
      include: { restaurant: { select: { id: true, name: true, businessName: true, slug: true } } }
    });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (user.role === "SUPER_ADMIN" && user.id !== req.user.id) return res.status(403).json({ error: "Use a dedicated super-admin recovery flow for platform owner accounts." });
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);
    const updatedUser = await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash,
        status: "PASSWORD_RESET_REQUIRED",
        forcePasswordChange: true,
        temporaryPassword: true,
        passwordChangedAt: null,
        sessionVersion: { increment: 1 }
      },
      select: { id: true, email: true, name: true, role: true, status: true, restaurantId: true, forcePasswordChange: true, temporaryPassword: true, passwordChangedAt: true, lastLoginAt: true, sessionVersion: true }
    });
    await revokeAllUserSessions({ userId: updatedUser.id, reason: "admin_password_reset" });
    await sendAccountSetupEmail({ user: updatedUser }).catch(() => {});
    await recordAudit({ actorUserId: req.user.id, restaurantId: user.restaurantId, action: "user.password_reset_by_admin", entityType: "User", entityId: user.id });
    res.json({ user: updatedUser, passwordReset: { status: "generated", delivery: "set_password_email" } });
  } catch (error) {
    next(error);
  }
});

router.patch("/users/:userId/status", async (req, res, next) => {
  try {
    const status = (req.body.status || "").toString().toUpperCase();
    if (!["ACTIVE", "DISABLED", "INVITED", "PASSWORD_RESET_REQUIRED", "SUSPENDED", "DELETED"].includes(status)) {
      return res.status(400).json({ error: "Status must be ACTIVE, DISABLED, INVITED, PASSWORD_RESET_REQUIRED, SUSPENDED, or DELETED." });
    }
    const existing = await prisma.user.findUnique({ where: { id: req.params.userId } });
    if (!existing) return res.status(404).json({ error: "User not found" });
    if (existing.role === "SUPER_ADMIN" && status !== "ACTIVE" && existing.id === req.user.id) {
      return res.status(400).json({ error: "You cannot disable your own Super Admin account." });
    }
    // Disabling or restoring an administrator is administrator management, not user security support.
    if (existing.role === "SUPER_ADMIN") {
      if (!req.adminPermissions?.includes("admin.manage")) {
        return res.status(403).json({ error: "Only a platform owner can change an administrator's status.", code: "ADMIN_PERMISSION_DENIED" });
      }
    }
    const revokesSessions = ["DISABLED", "PASSWORD_RESET_REQUIRED", "SUSPENDED", "DELETED"].includes(status);
    const update = (db) => db.user.update({
      where: { id: existing.id },
      data: { status, ...(revokesSessions ? { sessionVersion: { increment: 1 } } : {}) },
      select: { id: true, email: true, name: true, role: true, status: true, restaurantId: true, forcePasswordChange: true, temporaryPassword: true, passwordChangedAt: true, lastLoginAt: true, sessionVersion: true }
    });
    const user = existing.role === "SUPER_ADMIN"
      ? await changeAdministrator(req.user.id, existing.id, status !== "ACTIVE" && effectiveAdminRole(existing) === "PLATFORM_OWNER", update)
      : await update(prisma);
    if (revokesSessions) {
      await revokeAllUserSessions({ userId: user.id, reason: `user_status_${status.toLowerCase()}` });
    }
    const action = status === "ACTIVE" ? "user.enabled" : status === "DISABLED" || status === "SUSPENDED" ? "user.disabled" : "user.status.updated";
    await recordAudit({ actorUserId: req.user.id, restaurantId: existing.restaurantId, action, entityType: "User", entityId: existing.id, metadata: { status } });
    res.json({ user });
  } catch (error) {
    next(error);
  }
});

router.get("/orders", async (req, res, next) => {
  try {
    const orders = await prisma.order.findMany({
      include: { restaurant: true, customer: true, delivery: { include: { driver: { include: { user: true } } } } },
      orderBy: { createdAt: "desc" },
      take: 100
    });
    res.json({ orders });
  } catch (error) {
    next(error);
  }
});

router.get("/analytics", async (req, res, next) => {
  try {
    const [restaurants, activeDrivers, activeCustomers, revenue] = await Promise.all([
      prisma.restaurant.count(),
      prisma.driver.count({ where: { available: true } }),
      prisma.customer.count(),
      prisma.payment.aggregate({ _sum: { amountCents: true, technologyFeeCents: true, driverTipCents: true } })
    ]);
    const byBusinessType = await prisma.restaurant.groupBy({ by: ["businessType"], _count: true });
    res.json({ restaurants, businesses: restaurants, byBusinessType, activeDrivers, activeCustomers, revenue: revenue._sum });
  } catch (error) {
    next(error);
  }
});

router.get("/subscriptions", async (req, res, next) => {
  try {
    const plans = await prisma.subscriptionPlan.findMany({ include: { subscriptions: { include: { restaurant: true } } } });
    res.json({ plans });
  } catch (error) {
    next(error);
  }
});

async function changePlan(req, res, next) {
  try {
    const businessId = req.params.businessId || req.params.restaurantId;
    const planCode = (req.body.planCode || req.body.plan || "").toString().toUpperCase();
    const plan = await prisma.subscriptionPlan.findUnique({ where: { code: planCode } });
    if (!plan) return res.status(404).json({ error: "Plan not found" });
    await prisma.tenantSubscription.updateMany({ where: { restaurantId: businessId, active: true }, data: { active: false } });
    const subscription = await prisma.tenantSubscription.create({ data: { restaurantId: businessId, planId: plan.id } });
    const restaurant = await prisma.restaurant.findUnique({ where: { id: businessId }, include: tenantInclude });
    await recordAudit({ actorUserId: req.user.id, restaurantId: businessId, action: "plan.changed", entityType: "TenantSubscription", entityId: subscription.id, metadata: { planCode } });
    res.json({ subscription, restaurant, business: restaurant });
  } catch (error) {
    next(error);
  }
}

router.patch("/businesses/:businessId/subscription", changePlan);
router.patch("/tenants/:businessId/plan", changePlan);
router.patch("/restaurants/:restaurantId/plan", changePlan);
router.patch("/businesses/:businessId/plan", changePlan);

function normalizeWebsitePayload(body) {
  const { cuisineLabel, homepageHeadline, homepageSubtitle, storeHours, ...rest } = body;
  return {
    website: {
      ...rest,
      ...(cuisineLabel ? { cuisineType: cuisineLabel } : {}),
      ...(homepageHeadline ? { heroTitle: homepageHeadline } : {}),
      ...(homepageSubtitle ? { heroSubtitle: homepageSubtitle } : {})
    },
    storeHours
  };
}

async function getAdminWebsite(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.restaurantId || req.params.businessId } });
    if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
    const website = await ensureWebsiteSettings(restaurant);
    res.json({ website });
  } catch (error) {
    next(error);
  }
}

async function updateAdminWebsite(req, res, next) {
  try {
    const restaurantId = req.params.restaurantId || req.params.businessId;
    const payload = normalizeWebsitePayload(req.body);
    if (payload.storeHours) {
      await prisma.restaurant.update({ where: { id: restaurantId }, data: { storeHoursJson: payload.storeHours } });
    }
    const website = await prisma.restaurantWebsiteSettings.upsert({
      where: { restaurantId },
      update: payload.website,
      create: { ...payload.website, restaurantId }
    });
    await recordAudit({ actorUserId: req.user.id, restaurantId, action: "admin.website.updated", entityType: "RestaurantWebsiteSettings", entityId: website.id });
    res.json({ website });
  } catch (error) {
    next(error);
  }
}

async function getAdminDomain(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.restaurantId || req.params.businessId } });
    if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
    const domain = await ensureDomain(restaurant);
    res.json({ domain: domainInfoForRestaurant(restaurant, domain), instructions: `Create a CNAME record for www pointing to ${DNS_TARGET}` });
  } catch (error) {
    next(error);
  }
}

async function updateAdminDomain(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.restaurantId || req.params.businessId } });
    if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
    const existing = await ensureDomain(restaurant);
    const domain = await prisma.restaurantDomain.update({
      where: { id: existing.id },
      data: domainUpdateDataForRestaurant(restaurant, existing, req.body)
    });
    await recordAudit({ actorUserId: req.user.id, restaurantId: restaurant.id, action: "admin.domain.updated", entityType: "RestaurantDomain", entityId: domain.id });
    res.json({ domain: domainInfoForRestaurant(restaurant, domain), instructions: `Create a CNAME record for www pointing to ${DNS_TARGET}` });
  } catch (error) {
    next(error);
  }
}

async function verifyAdminDomain(req, res, next) {
  try {
    const restaurant = await prisma.restaurant.findUnique({ where: { id: req.params.restaurantId || req.params.businessId } });
    if (!restaurant) return res.status(404).json({ error: "Restaurant not found" });
    const existing = await ensureDomain(restaurant);
    if (!existing.customDomain) return res.status(400).json({ error: "Add a custom domain before verification." });
    const domain = await prisma.restaurantDomain.update({
      where: { id: existing.id },
      data: domainUpdateDataForRestaurant(restaurant, existing, { ...existing, domainStatus: "VERIFIED", sslStatus: "SSL_PENDING", canonicalDomain: req.body.canonicalDomain || existing.customDomain })
    });
    await recordAudit({ actorUserId: req.user.id, restaurantId: restaurant.id, action: "admin.domain.verified", entityType: "RestaurantDomain", entityId: domain.id });
    res.json({ domain: domainInfoForRestaurant(restaurant, domain), instructions: `Create a CNAME record for www pointing to ${DNS_TARGET}` });
  } catch (error) {
    next(error);
  }
}

router.get("/restaurants/:restaurantId/website", getAdminWebsite);
router.patch("/restaurants/:restaurantId/website", updateAdminWebsite);
router.get("/restaurants/:restaurantId/domain", getAdminDomain);
router.patch("/restaurants/:restaurantId/domain", updateAdminDomain);
router.post("/restaurants/:restaurantId/domain/verify", verifyAdminDomain);
router.get("/businesses/:businessId/website", getAdminWebsite);
router.patch("/businesses/:businessId/website", updateAdminWebsite);
router.get("/businesses/:businessId/domain", getAdminDomain);
router.patch("/businesses/:businessId/domain", updateAdminDomain);
router.post("/businesses/:businessId/domain/verify", verifyAdminDomain);
router.get("/tenants/:businessId/website", getAdminWebsite);
router.patch("/tenants/:businessId/website", updateAdminWebsite);
router.get("/tenants/:businessId/domain", getAdminDomain);
router.patch("/tenants/:businessId/domain", updateAdminDomain);
router.post("/tenants/:businessId/domain/verify", verifyAdminDomain);

router.get("/registrations", async (req, res, next) => {
  try {
    const registrations = await prisma.pendingRegistration.findMany({
      orderBy: { createdAt: "desc" },
      take: 200
    });
    const sessionIds = registrations.map((registration) => registration.stripeCheckoutSessionId).filter(Boolean);
    const restaurantIds = registrations.map((registration) => registration.restaurantId).filter(Boolean);
    const subscriptions = await prisma.platformSubscription.findMany({
      where: { stripeCheckoutSessionId: { in: sessionIds } },
      select: { id: true, status: true, stripeCheckoutSessionId: true, createdAt: true, updatedAt: true }
    });
    const restaurants = await prisma.restaurant.findMany({
      where: { id: { in: restaurantIds } },
      select: { id: true, slug: true, name: true, businessName: true, status: true }
    });
    const subscriptionBySession = new Map(subscriptions.map((subscription) => [subscription.stripeCheckoutSessionId, subscription]));
    const restaurantById = new Map(restaurants.map((restaurant) => [restaurant.id, restaurant]));
    res.json({
      registrations: registrations.map((registration) => {
        const subscription = subscriptionBySession.get(registration.stripeCheckoutSessionId);
        return {
          id: registration.id,
          ownerEmail: maskEmail(registration.ownerEmail),
          restaurantName: registration.publicBusinessName || registration.businessName,
          requestedSlug: registration.slug,
          selectedPlan: registration.planCode,
          billingInterval: registration.billingInterval || "MONTHLY",
          registrationStatus: registration.status,
          subscriptionStatus: subscription?.status || "NONE",
          createdAt: registration.createdAt,
          expiresAt: registration.expiresAt,
          completedAt: registration.completedAt,
          provisioningResult: registration.restaurantId ? "TENANT_CREATED" : registration.status,
          restaurant: restaurantById.get(registration.restaurantId) || null,
          actions: ["view_registration", "view_billing_event", "resend_welcome_email", "cancel_expired_registration"]
        };
      })
    });
  } catch (error) {
    next(error);
  }
});

router.get("/audit-logs", async (req, res, next) => {
  try {
    const auditLogs = await prisma.auditLog.findMany({ include: { actor: { select: { id: true, name: true, role: true } }, restaurant: { select: { id: true, name: true, slug: true } } }, orderBy: { createdAt: "desc" }, take: 200 });
    res.json({ auditLogs });
  } catch (error) {
    next(error);
  }
});

router.get("/tax-status", async (req, res, next) => {
  try {
    const locations = await prisma.restaurantLocation.findMany({
      include: {
        restaurant: { select: { id: true, slug: true, name: true, businessName: true } },
        taxProfiles: {
          where: { status: { in: ["ACTIVE", "REVIEW_REQUIRED", "REFRESH_REQUIRED", "EXPIRED"] } },
          orderBy: [{ effectiveAt: "desc" }, { updatedAt: "desc" }],
          take: 5
        }
      },
      orderBy: [{ restaurantId: "asc" }, { createdAt: "asc" }]
    });
    res.json({
      locations: locations.map((location) => {
        const activeProfile = location.taxProfiles.find((profile) => isActiveTaxProfile(profile));
        const readiness = taxProfileReadiness(activeProfile || location.taxProfiles[0]);
        return {
          restaurant: location.restaurant,
          location: { id: location.id, name: location.name, active: location.active },
          status: activeProfile ? "ACTIVE" : location.taxProfiles.length ? readiness.status : location.taxStatus,
          statusCode: activeProfile ? "TAX_PROFILE_ACTIVE" : location.taxProfiles.length ? readiness.code : location.taxStatusCode,
          lastAttemptAt: location.taxLastAttemptAt,
          profiles: location.taxProfiles.map((profile) => ({
          id: profile.id,
          status: profile.status,
          provider: profile.provider,
          source: profile.source,
          configurationVersion: profile.configurationVersion,
          effectiveAt: profile.effectiveAt,
          verifiedAt: profile.verifiedAt,
          nextVerificationAt: profile.nextVerificationAt
          }))
        };
      })
    });
  } catch (error) {
    next(error);
  }
});

export default router;
