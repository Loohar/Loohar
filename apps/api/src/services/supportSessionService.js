// Support sessions replace silent impersonation. A Loohar administrator who needs to act inside a
// restaurant must say why, gets a short fixed-length session, is visible to the restaurant owner,
// and can be cut off by either side. Every request made in the session carries the administrator's
// identity (supportSessionId on the auth session), and the session is an ordinary auth session, so
// revoking it stops the next request.
import { prisma } from "../config/prisma.js";
import { createAuthSession } from "./authSessionService.js";
import { recordAudit } from "./auditService.js";

export const SUPPORT_TARGET_ROLES = ["TENANT_OWNER", "RESTAURANT_ADMIN", "RESTAURANT_OWNER", "RESTAURANT_MANAGER"];
export const SUPPORT_DEFAULT_MINUTES = 30;
export const SUPPORT_MAX_MINUTES = 60;

function fail(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

export function parseSupportRequest(body = {}) {
  const reason = String(body.reason || "").trim();
  if (reason.length < 10 || reason.length > 500) throw fail(400, "SUPPORT_REASON_REQUIRED", "Give a reason of 10 to 500 characters for this support session.");
  const ticketRef = body.ticketRef ? String(body.ticketRef).trim().slice(0, 80) : null;
  const requested = body.durationMinutes === undefined ? SUPPORT_DEFAULT_MINUTES : Number(body.durationMinutes);
  if (!Number.isInteger(requested) || requested < 5 || requested > SUPPORT_MAX_MINUTES) throw fail(400, "SUPPORT_DURATION_INVALID", `Duration must be 5 to ${SUPPORT_MAX_MINUTES} minutes.`);
  return { reason, ticketRef, durationMinutes: requested };
}

export async function startSupportSession({ admin, restaurantId, body, req }) {
  const { reason, ticketRef, durationMinutes } = parseSupportRequest(body);
  const restaurant = await prisma.restaurant.findUnique({ where: { id: restaurantId }, select: { id: true, status: true } });
  if (!restaurant) throw fail(404, "RESTAURANT_NOT_FOUND", "Restaurant not found");
  const target = await prisma.user.findFirst({
    where: { restaurantId, role: { in: SUPPORT_TARGET_ROLES }, status: { in: ["ACTIVE", "PASSWORD_RESET_REQUIRED"] } },
    orderBy: { createdAt: "asc" }
  });
  if (!target) throw fail(409, "SUPPORT_TARGET_UNAVAILABLE", "This restaurant has no active administrator to act as.");
  const expiresAt = new Date(Date.now() + durationMinutes * 60_000);
  const record = await prisma.supportSession.create({ data: { restaurantId, adminUserId: admin.id, targetUserId: target.id, reason, ticketRef, expiresAt } });
  const { session } = await createAuthSession({
    user: target, req, expiresAt, mfaVerifiedAt: admin.sessionMfaVerifiedAt || null,
    sessionMetadata: { impersonation: true, impersonatedByUserId: admin.id, supportSessionId: record.id }
  });
  await prisma.supportSession.update({ where: { id: record.id }, data: { authSessionId: session.id } });
  await recordAudit({ actorUserId: admin.id, restaurantId, action: "support.session.started", entityType: "SupportSession", entityId: record.id, metadata: { reason, ticketRef, expiresAt, targetUserId: target.id, authSessionId: session.id } });
  return { record: { ...record, authSessionId: session.id }, target, session };
}

export async function endSupportSession({ supportSessionId, endedByUserId, endReason }) {
  const record = await prisma.supportSession.findUnique({ where: { id: supportSessionId } });
  if (!record) throw fail(404, "SUPPORT_SESSION_NOT_FOUND", "Support session not found");
  if (record.endedAt) return record;
  const endedAt = new Date();
  await prisma.$transaction(async (tx) => {
    await tx.supportSession.update({ where: { id: record.id }, data: { endedAt, endedByUserId, endReason: String(endReason || "ended").slice(0, 120) } });
    if (record.authSessionId) await tx.authSession.updateMany({ where: { id: record.authSessionId, revokedAt: null }, data: { revokedAt: endedAt, revokedReason: "support_session_ended" } });
  });
  await recordAudit({ actorUserId: endedByUserId, restaurantId: record.restaurantId, action: "support.session.ended", entityType: "SupportSession", entityId: record.id, metadata: { endReason, adminUserId: record.adminUserId } });
  return { ...record, endedAt };
}

export function supportSessionStatus(record, at = new Date()) {
  if (record.endedAt) return "ENDED";
  return new Date(record.expiresAt).getTime() <= at.getTime() ? "EXPIRED" : "ACTIVE";
}

export async function listSupportSessions({ restaurantId, limit = 50 } = {}) {
  const rows = await prisma.supportSession.findMany({ where: restaurantId ? { restaurantId } : {}, orderBy: { startedAt: "desc" }, take: Math.min(limit, 200) });
  const adminIds = [...new Set(rows.map((row) => row.adminUserId))];
  const admins = adminIds.length ? await prisma.user.findMany({ where: { id: { in: adminIds } }, select: { id: true, name: true, email: true } }) : [];
  const byId = new Map(admins.map((admin) => [admin.id, admin]));
  return rows.map((row) => ({ ...row, status: supportSessionStatus(row), administrator: { id: row.adminUserId, name: byId.get(row.adminUserId)?.name || "Loohar support" } }));
}
