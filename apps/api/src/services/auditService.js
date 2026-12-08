import { createHash } from "node:crypto";
import { prisma } from "../config/prisma.js";

export function recordAudit({ actorUserId, restaurantId, action, entityType, entityId, metadata, tx = prisma }) {
  return tx.auditLog.create({
    data: {
      actorUserId,
      restaurantId,
      action,
      entityType,
      entityId,
      metadataJson: metadata || {}
    }
  });
}

// Where a sign-in attempt came from, kept so the platform can tell a mistyped password from guessing
// spread across accounts or networks. req.ip honours the configured proxy; the browser description is
// stored only as a fingerprint.
export function signInSource(req) {
  const userAgent = String(req?.headers?.["user-agent"] || "");
  return {
    ipAddress: String(req?.ip || req?.socket?.remoteAddress || "").slice(0, 64) || null,
    userAgentHash: userAgent ? createHash("sha256").update(userAgent).digest("hex").slice(0, 32) : null
  };
}

// A restaurant sees that an attempt happened, not the network address its staff or anyone else used.
export function withoutSignInSource(events) {
  return events.map((event) => {
    if (!event?.metadataJson?.source) return event;
    const metadataJson = { ...event.metadataJson };
    delete metadataJson.source;
    return { ...event, metadataJson };
  });
}
