// Device credentials: unique per device, bound to one restaurant, stored only as a hash, revocable, independent of employee sessions.
// Enrolment: a manager creates a short-lived single-use code for one existing device; the device redeems it once for a credential.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { prisma } from "../config/prisma.js";
import { recordAudit } from "./auditService.js";

export const ENROLMENT_TTL_MS = 15 * 60_000;
export const CREDENTIAL_PREFIX = "ldc";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function fail(status, code, message) { const e = new Error(message); e.status = status; e.code = code; return e; }
const sha256 = (v) => createHash("sha256").update(String(v)).digest("hex");

export function generateEnrolmentCode() {
  const bytes = randomBytes(12);
  let out = "";
  for (let i = 0; i < 12; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}`;
}
export const normalizeCode = (code) => String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export const hashCode = (code) => sha256(normalizeCode(code));

export function formatCredential(id, secret) { return `${CREDENTIAL_PREFIX}_${id}_${secret}`; }
export function parseCredential(token) {
  const m = /^ldc_([A-Za-z0-9]{10,40})_([A-Za-z0-9_-]{40,64})$/.exec(String(token || ""));
  return m ? { id: m[1], secret: m[2] } : null;
}

export async function createEnrolmentCode({ restaurantId, deviceId, actorUserId, now = Date.now(), db = prisma, audit = recordAudit }) {
  const device = await db.posDevice.findFirst({ where: { id: deviceId, restaurantId }, select: { id: true, status: true } });
  if (!device) throw fail(404, "DEVICE_NOT_FOUND", "Device not found.");
  if (device.status !== "ACTIVE") throw fail(409, "DEVICE_NOT_ACTIVE", "Only an active device can be enrolled.");
  // Older unused codes for this device stop working when a new one is issued.
  await db.posDeviceEnrolment.updateMany({ where: { restaurantId, deviceId: device.id, usedAt: null }, data: { usedAt: new Date(now) } });
  const code = generateEnrolmentCode();
  const expiresAt = new Date(now + ENROLMENT_TTL_MS);
  const row = await db.posDeviceEnrolment.create({ data: { restaurantId, deviceId: device.id, codeHash: hashCode(code), createdByUserId: actorUserId, expiresAt } });
  await audit({ actorUserId, restaurantId, action: "device.enrolment.code_created", entityType: "PosDevice", entityId: device.id, metadata: { enrolmentId: row.id, expiresAt: expiresAt.toISOString() } });
  return { code, expiresAt };
}

async function issueCredential({ db, restaurantId, deviceId, now, rotatedFromId = null }) {
  const secret = randomBytes(36).toString("base64url");
  const row = await db.posDeviceCredential.create({ data: { restaurantId, deviceId, secretHash: sha256(secret), rotatedFromId } });
  void now;
  return { credentialId: row.id, credential: formatCredential(row.id, secret) };
}

// Called by the device with no other authentication. The code is single use: the conditional update is the claim.
export async function redeemEnrolmentCode({ code, now = Date.now(), db = prisma, audit = recordAudit }) {
  const normalized = normalizeCode(code);
  if (normalized.length !== 12) throw fail(400, "ENROLMENT_CODE_INVALID", "That code is not valid.");
  const row = await db.posDeviceEnrolment.findFirst({ where: { codeHash: hashCode(normalized) } });
  if (!row || row.usedAt || new Date(row.expiresAt).getTime() <= now) throw fail(400, "ENROLMENT_CODE_INVALID", "That code is not valid or has expired.");
  const claimed = await db.posDeviceEnrolment.updateMany({ where: { id: row.id, usedAt: null, expiresAt: { gt: new Date(now) } }, data: { usedAt: new Date(now) } });
  if (claimed.count !== 1) throw fail(400, "ENROLMENT_CODE_INVALID", "That code is not valid or has expired.");
  const device = await db.posDevice.findFirst({ where: { id: row.deviceId, restaurantId: row.restaurantId, status: "ACTIVE" }, select: { id: true, restaurantId: true, name: true } });
  if (!device) throw fail(409, "DEVICE_NOT_ACTIVE", "This device is not active.");
  await db.posDeviceCredential.updateMany({ where: { restaurantId: device.restaurantId, deviceId: device.id, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: new Date(now), revokedReason: "re-enrolled" } });
  const issued = await issueCredential({ db, restaurantId: device.restaurantId, deviceId: device.id, now });
  await audit({ actorUserId: null, restaurantId: device.restaurantId, action: "device.credential.issued", entityType: "PosDevice", entityId: device.id, metadata: { credentialId: issued.credentialId, via: "enrolment_code" } });
  return { ...issued, deviceId: device.id, restaurantId: device.restaurantId };
}

// Resolves a presented credential to the device it belongs to. The restaurant comes from the stored credential, never from the request.
export async function authenticateDeviceCredential({ token, now = Date.now(), db = prisma }) {
  const parsed = parseCredential(token);
  if (!parsed) return null;
  const row = await db.posDeviceCredential.findFirst({ where: { id: parsed.id, status: "ACTIVE" } });
  if (!row) return null;
  const given = Buffer.from(sha256(parsed.secret), "hex");
  const stored = Buffer.from(row.secretHash, "hex");
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;
  if (row.expiresAt && new Date(row.expiresAt).getTime() <= now) return null;
  const device = await db.posDevice.findFirst({ where: { id: row.deviceId, restaurantId: row.restaurantId, status: "ACTIVE" }, select: { id: true } });
  if (!device) return null;
  if (!row.lastUsedAt || now - new Date(row.lastUsedAt).getTime() > 60_000) await db.posDeviceCredential.updateMany({ where: { id: row.id }, data: { lastUsedAt: new Date(now) } });
  return { restaurantId: row.restaurantId, deviceId: row.deviceId, credentialId: row.id };
}

// The device swaps its credential for a new one. The old one stops working at once; presenting it again is refused.
export async function rotateDeviceCredential({ auth, now = Date.now(), db = prisma, audit = recordAudit }) {
  const claimed = await db.posDeviceCredential.updateMany({ where: { id: auth.credentialId, restaurantId: auth.restaurantId, deviceId: auth.deviceId, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: new Date(now), revokedReason: "rotated" } });
  if (claimed.count !== 1) throw fail(401, "DEVICE_CREDENTIAL_INVALID", "The device credential is not valid.");
  const issued = await issueCredential({ db, restaurantId: auth.restaurantId, deviceId: auth.deviceId, now, rotatedFromId: auth.credentialId });
  await audit({ actorUserId: null, restaurantId: auth.restaurantId, action: "device.credential.rotated", entityType: "PosDevice", entityId: auth.deviceId, metadata: { from: auth.credentialId, to: issued.credentialId } });
  return issued;
}

// Ends everything a device holds: credentials, unused activation codes and signed-in PIN sessions.
export async function endDeviceAccess({ restaurantId, deviceId, reason, now = Date.now(), db = prisma }) {
  await db.posDeviceCredential.updateMany({ where: { restaurantId, deviceId, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: new Date(now), revokedReason: reason } });
  await db.posDeviceEnrolment.updateMany({ where: { restaurantId, deviceId, usedAt: null }, data: { usedAt: new Date(now) } });
  await db.authSession.updateMany({ where: { restaurantId, revokedAt: null, metadata: { path: ["posPin", "deviceId"], equals: deviceId } }, data: { revokedAt: new Date(now), revokedReason: "pin_device_revoked" } });
}

export async function revokeDeviceCredentials({ restaurantId, deviceId, actorUserId, reason, now = Date.now(), db = prisma, audit = recordAudit }) {
  const why = String(reason || "").trim();
  if (why.length < 10 || why.length > 300) throw fail(400, "DEVICE_REASON_REQUIRED", "Give a reason of 10 to 300 characters.");
  const device = await db.posDevice.findFirst({ where: { id: deviceId, restaurantId }, select: { id: true } });
  if (!device) throw fail(404, "DEVICE_NOT_FOUND", "Device not found.");
  const r = await db.posDeviceCredential.updateMany({ where: { restaurantId, deviceId: device.id, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: new Date(now), revokedReason: why } });
  await db.posDeviceEnrolment.updateMany({ where: { restaurantId, deviceId: device.id, usedAt: null }, data: { usedAt: new Date(now) } });
  await audit({ actorUserId, restaurantId, action: "device.credential.revoked", entityType: "PosDevice", entityId: device.id, metadata: { reason: why, revoked: r.count } });
  return { revoked: r.count };
}
