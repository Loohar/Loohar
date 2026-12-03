import { prisma } from "../config/prisma.js";
import { recordAudit } from "./auditService.js";

// A device that has reported within this window is online; a longer gap marks it stale, then offline.
export const DEVICE_ONLINE_MS = 3 * 60_000;
export const DEVICE_STALE_MS = 15 * 60_000;

// Fields that may leave the server. Hashes of fingerprints, registration tokens and kiosk PINs never do.
export const DEVICE_PUBLIC_SELECT = {
  id: true, restaurantId: true, locationId: true, name: true, deviceType: true, status: true, kioskModeEnabled: true,
  cashDrawerId: true, cardPaymentsEnabled: true, assetTag: true, appVersion: true, platform: true, osVersion: true,
  lastSeenAt: true, lastHeartbeatAt: true, revokedAt: true, createdAt: true, updatedAt: true
};

// For rows returned by register and update, which read the whole record: drop every hash.
export function publicDevice(device) {
  if (!device) return device;
  const { deviceFingerprintHash, registrationTokenHash, kioskExitPinHash, ...rest } = device;
  return withConnection(rest);
}

export function connectionState(device, now = Date.now()) {
  if (device.status !== "ACTIVE") return "INACTIVE";
  const last = Math.max(new Date(device.lastHeartbeatAt || 0).getTime(), new Date(device.lastSeenAt || 0).getTime());
  if (!last) return "NEVER_SEEN";
  const age = now - last;
  if (age <= DEVICE_ONLINE_MS) return "ONLINE";
  if (age <= DEVICE_STALE_MS) return "STALE";
  return "OFFLINE";
}

export function withConnection(device, now = Date.now()) {
  return { ...device, connection: connectionState(device, now) };
}

const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const PLATFORMS = ["ios", "android", "web"];

export function parseHeartbeat(body = {}) {
  const appVersion = body.appVersion === undefined ? undefined : String(body.appVersion).trim();
  const osVersion = body.osVersion === undefined ? undefined : String(body.osVersion).trim();
  const platform = body.platform === undefined ? undefined : String(body.platform).trim().toLowerCase();
  if (appVersion !== undefined && !VERSION.test(appVersion)) { const e = new Error("appVersion is not valid."); e.status = 400; e.code = "HEARTBEAT_INVALID"; throw e; }
  if (osVersion !== undefined && !VERSION.test(osVersion)) { const e = new Error("osVersion is not valid."); e.status = 400; e.code = "HEARTBEAT_INVALID"; throw e; }
  if (platform !== undefined && !PLATFORMS.includes(platform)) { const e = new Error("platform must be ios, android or web."); e.status = 400; e.code = "HEARTBEAT_INVALID"; throw e; }
  return { appVersion, osVersion, platform };
}

// Called with the device the POS session already proved it belongs to. Only that device's own row is written.
export async function recordHeartbeat({ restaurantId, deviceId, body }) {
  const data = parseHeartbeat(body);
  const updated = await prisma.posDevice.updateMany({
    where: { id: deviceId, restaurantId, status: "ACTIVE" },
    data: { ...data, lastHeartbeatAt: new Date(), lastSeenAt: new Date() }
  });
  if (updated.count !== 1) { const e = new Error("This device is not active."); e.status = 403; e.code = "DEVICE_NOT_ACTIVE"; throw e; }
  return prisma.posDevice.findUnique({ where: { id: deviceId }, select: DEVICE_PUBLIC_SELECT });
}

export function parseAssetTag(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  const tag = String(value).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/.test(tag)) { const e = new Error("Asset tag must be 2 to 40 letters, numbers, dashes or underscores."); e.status = 400; e.code = "ASSET_TAG_INVALID"; throw e; }
  return tag;
}

export async function listFleet({ restaurantId, status, now = Date.now() } = {}) {
  const devices = await prisma.posDevice.findMany({
    where: { ...(restaurantId ? { restaurantId } : {}), ...(status ? { status } : {}) },
    select: { ...DEVICE_PUBLIC_SELECT, restaurant: { select: { id: true, name: true, slug: true } } },
    orderBy: [{ restaurantId: "asc" }, { name: "asc" }],
    take: 500
  });
  const rows = devices.map((device) => withConnection(device, now));
  const summary = rows.reduce((acc, row) => { acc[row.connection] = (acc[row.connection] || 0) + 1; return acc; }, {});
  return { devices: rows, summary };
}

export async function revokeDeviceByAdmin({ deviceId, adminUserId, reason }) {
  const device = await prisma.posDevice.findUnique({ where: { id: deviceId }, select: { id: true, restaurantId: true, status: true } });
  if (!device) { const e = new Error("Device not found."); e.status = 404; e.code = "DEVICE_NOT_FOUND"; throw e; }
  const why = String(reason || "").trim();
  if (why.length < 10 || why.length > 300) { const e = new Error("Give a reason of 10 to 300 characters."); e.status = 400; e.code = "DEVICE_REASON_REQUIRED"; throw e; }
  await prisma.posDevice.update({ where: { id: device.id }, data: { status: "REVOKED", revokedAt: new Date() } });
  await recordAudit({ actorUserId: adminUserId, restaurantId: device.restaurantId, action: "device.revoked.by_admin", entityType: "PosDevice", entityId: device.id, metadata: { reason: why, previousStatus: device.status } });
  return { id: device.id, status: "REVOKED" };
}
