import { ZodError } from "zod";

export function notFound(req, res) {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.originalUrl}` });
}

function requestIdFor(req) {
  return req.get?.("x-request-id")
    || req.get?.("x-loohar-request-id")
    || req.get?.("x-loohar-pos-request-id")
    || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function structuredOperationalError({ req, res, status = 503, code, message }) {
  const requestId = requestIdFor(req);
  console.error("Operational API error.", { requestId, code, path: req.originalUrl, method: req.method });
  return res.status(status).json({
    error: { code, message, requestId }
  });
}

function isPrismaMissingColumn(error) {
  return error?.code === "P2022"
    || /column .* does not exist/i.test(error?.message || "")
    || /The column .* does not exist in the current database/i.test(error?.message || "");
}

export function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (error instanceof ZodError) {
    return res.status(400).json({ error: "Validation failed", details: error.flatten() });
  }
  if (error.code === "P2002") {
    // Prisma's own log demotes unique violations because most are handled idempotency collisions;
    // one that reaches this handler was not handled, so it stays visible. The route pattern is
    // logged rather than the URL, which can carry tracking or receipt tokens.
    const route = req.route?.path ? `${req.baseUrl || ""}${req.route.path}` : req.baseUrl || "unmatched";
    const target = Array.isArray(error.meta?.target) ? error.meta.target.join(",") : error.meta?.target || "unknown";
    console.warn("Unhandled unique constraint violation.", { method: req.method, route, target });
    return res.status(409).json({ error: "Unique constraint violation", details: error.meta });
  }
  // An update or delete scoped to the caller's restaurant that matches nothing is a missing record,
  // not a server fault. The response names nothing, so it cannot confirm another tenant's record.
  if (error.code === "P2025") {
    return res.status(404).json({ error: "Record not found", code: "RECORD_NOT_FOUND" });
  }
  if (["P1000", "P1001", "P1002", "P1017"].includes(error.code)) {
    console.error("Database unavailable. Start PostgreSQL and verify DATABASE_URL.", error.message);
    return res.status(503).json({ error: "Database unavailable. Start PostgreSQL and verify DATABASE_URL." });
  }
  if (isPrismaMissingColumn(error)) {
    if (req.originalUrl?.includes("/pos/")) {
      return structuredOperationalError({
        req,
        res,
        code: "POS_CONFIGURATION_UNAVAILABLE",
        message: "The POS configuration could not be loaded."
      });
    }
    return structuredOperationalError({
      req,
      res,
      code: "DATABASE_SCHEMA_MISMATCH",
      message: "The service is temporarily unavailable while the database schema is updated."
    });
  }
  const status = error.status || 500;
  if (status === 403 && error.code && String(error.code).startsWith("FEATURE_")) {
    return res.status(status).json({
      error: error.message,
      code: error.code,
      feature: error.feature,
      featureLabel: error.featureLabel,
      currentPlan: error.currentPlan,
      requiredPlan: error.requiredPlan,
      subscriptionStatus: error.subscriptionStatus,
      upgradeRequired: error.code === "FEATURE_NOT_INCLUDED"
    });
  }
  if (status === 403 && ["SUBSCRIPTION_READ_ONLY", "SUBSCRIPTION_SUSPENDED", "PLAN_NOT_INCLUDED"].includes(error.code)) {
    return res.status(status).json({
      error: error.message,
      code: error.code,
      feature: error.feature,
      featureLabel: error.featureLabel,
      currentPlan: error.currentPlan,
      requiredPlan: error.requiredPlan,
      subscriptionStatus: error.subscriptionStatus,
      upgradeRequired: error.code === "PLAN_NOT_INCLUDED"
    });
  }
  if (status === 403 && error.code === "USAGE_LIMIT_REACHED") {
    return res.status(status).json({
      error: error.message,
      code: error.code,
      limitCode: error.limitCode,
      limitLabel: error.limitLabel,
      currentPlan: error.currentPlan,
      used: error.used,
      requestedIncrement: error.requestedIncrement,
      maxAllowed: error.maxAllowed,
      upgradeRequired: Boolean(error.upgradeRequired)
    });
  }
  // An unexpected 500 used to return "Internal server error" and log nothing at all. Seven
  // consecutive failures of two-step verification enrolment in production on 2026-09-23 produced no
  // log entry, so nothing could have alerted anyone and the cause had to be reasoned out from the
  // source. Anything reaching here unclassified is a fault worth seeing.
  const requestId = requestIdFor(req);
  if (status >= 500) {
    // The route pattern, never the URL: URLs carry tracking and receipt tokens.
    const route = req.route?.path ? `${req.baseUrl || ""}${req.route.path}` : req.baseUrl || "unmatched";
    console.error("Unhandled API error.", {
      requestId,
      method: req.method,
      route,
      status,
      code: error.code,
      message: error.message,
      stack: error.stack
    });
  }
  res.status(status).json({
    // The message of a 500 is never returned: it can carry connection strings or internal detail.
    // The request id is, so a person can quote it and it can be found in the logs.
    error: status === 500 ? "Internal server error" : error.message,
    ...(status === 500 ? { requestId } : {}),
    ...(status !== 500 && error.code ? { code: error.code } : {}),
    // Structured, non-sensitive detail a caller may act on (for example the approval a correction needs).
    ...(status !== 500 && error.publicDetails && typeof error.publicDetails === "object" ? error.publicDetails : {})
  });
}
