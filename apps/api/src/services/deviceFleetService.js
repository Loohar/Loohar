import { prisma } from "../config/prisma.js";
import { recordAudit } from "./auditService.js";

import { DEVICE_ONLINE_MS, DEVICE_STALE_MS, connectivityState, evaluateConnectivityAlert, parseTelemetry } from "./deviceConnectivity.js";

// A device that has reported within this window is online; a longer gap marks it stale, then offline.
export { DEVICE_ONLINE_MS, DEVICE_STALE_MS };

// Fields that may leave the server. Hashes of fingerprints, registration tokens and kiosk PINs never do.
export const DEVICE_PUBLIC_SELECT = {
  id: true, restaurantId: true, locationId: true, name: true, deviceType: true, status: true, kioskModeEnabled: true,
  cashDrawerId: true, cardPaymentsEnabled: true, assetTag: true, appVersion: true, platform: true, osVersion: true,
  lastSeenAt: true, lastHeartbeatAt: true, batteryPercent: true, batteryCharging: true, printerStatus: true,
  stationName: true, assignedStaffId: true, connectivityAlert: true, revokedAt: true, createdAt: true, updatedAt: true
};

// For rows returned by register and update, which read the whole record: drop every hash.
export function publicDevice(device) {
  if (!device) return device;
  const { deviceFingerprintHash, registrationTokenHash, kioskExitPinHash, ...rest } = device;
  return withConnection(rest);
}

// Upper-case form kept for existing screens; the lower-case state from deviceConnectivity.js is the dashboard contract.
export function connectionState(device, now = Date.now()) {
  const state = connectivityState(device, now);
  return state === "inactive" ? "INACTIVE" : state.toUpperCase();
}

export function withConnection(device, now = Date.now()) {
  return { ...device, connection: connectionState(device, now), connectivity: connectivityState(device, now) };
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
  return { appVersion, osVersion, platform, ...parseTelemetry(body) };
}

// Called with the device the POS session already proved it belongs to. Only that device's own row is written.
export async function recordHeartbeat({ restaurantId, deviceId, body, db = prisma }) {
  const data = parseHeartbeat(body);
  const updated = await db.posDevice.updateMany({
    where: { id: deviceId, restaurantId, status: "ACTIVE" },
    data: { ...data, lastHeartbeatAt: new Date(), lastSeenAt: new Date() }
  });
  if (updated.count !== 1) { const e = new Error("This device is not active."); e.status = 403; e.code = "DEVICE_NOT_ACTIVE"; throw e; }
  return db.posDevice.findFirst({ where: { id: deviceId, restaurantId }, select: DEVICE_PUBLIC_SELECT });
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
  await prisma.posDeviceCredential.updateMany({ where: { restaurantId: device.restaurantId, deviceId: device.id, status: "ACTIVE" }, data: { status: "REVOKED", revokedAt: new Date(), revokedReason: "device revoked by administrator" } });
  await recordAudit({ actorUserId: adminUserId, restaurantId: device.restaurantId, action: "device.revoked.by_admin", entityType: "PosDevice", entityId: device.id, metadata: { reason: why, previousStatus: device.status } });
  return { id: device.id, status: "REVOKED" };
}

const STATION = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,59}$/;

function fail(status, code, message) { const e = new Error(message); e.status = status; e.code = code; return e; }

// Restaurant-level dashboard. restaurantId comes from the authenticated context only.
export async function restaurantDeviceDashboard({ restaurantId, now = Date.now(), db = prisma }) {
  if (!restaurantId) throw fail(400, "RESTAURANT_REQUIRED", "A restaurant is required.");
  const devices = await db.posDevice.findMany({
    where: { restaurantId },
    select: DEVICE_PUBLIC_SELECT,
    orderBy: [{ name: "asc" }],
    take: 500
  });
  const rows = devices.map((d) => withConnection(d, now));
  const summary = { online: 0, stale: 0, offline: 0, never_seen: 0, inactive: 0 };
  for (const row of rows) summary[row.connectivity] += 1;
  const versions = {};
  for (const row of rows) if (row.appVersion) versions[row.appVersion] = (versions[row.appVersion] || 0) + 1;
  return { devices: rows, summary, total: rows.length, appVersions: versions };
}

// Assign a device to a location, station and employee, and set its asset tag. Every referenced record must belong to the same restaurant.
export async function assignDevice({ restaurantId, deviceId, actorUserId, body = {}, db = prisma, audit = recordAudit }) {
  const device = await db.posDevice.findFirst({ where: { id: deviceId, restaurantId }, select: DEVICE_PUBLIC_SELECT });
  if (!device) throw fail(404, "DEVICE_NOT_FOUND", "Device not found.");
  const data = {};
  if (body.locationId !== undefined) {
    if (body.locationId === null || body.locationId === "") data.locationId = null;
    else {
      const location = await db.restaurantLocation.findFirst({ where: { id: String(body.locationId), restaurantId }, select: { id: true } });
      if (!location) throw fail(404, "LOCATION_NOT_FOUND", "Location not found.");
      data.locationId = location.id;
    }
  }
  if (body.stationName !== undefined) {
    if (body.stationName === null || body.stationName === "") data.stationName = null;
    else {
      const station = String(body.stationName).trim();
      if (!STATION.test(station)) throw fail(400, "STATION_INVALID", "Station name must be 1 to 60 letters, numbers, spaces, dots, dashes or underscores.");
      data.stationName = station;
    }
  }
  if (body.assignedStaffId !== undefined) {
    if (body.assignedStaffId === null || body.assignedStaffId === "") data.assignedStaffId = null;
    else {
      const staff = await db.restaurantStaff.findFirst({ where: { id: String(body.assignedStaffId), restaurantId, active: true }, select: { id: true } });
      if (!staff) throw fail(404, "STAFF_NOT_FOUND", "Employee not found.");
      data.assignedStaffId = staff.id;
    }
  }
  const assetTag = parseAssetTag(body.assetTag);
  if (assetTag !== undefined) data.assetTag = assetTag;
  if (!Object.keys(data).length) throw fail(400, "ASSIGNMENT_EMPTY", "Nothing to change.");
  const updated = await db.posDevice.updateMany({ where: { id: device.id, restaurantId }, data });
  if (updated.count !== 1) throw fail(404, "DEVICE_NOT_FOUND", "Device not found.");
  const after = await db.posDevice.findFirst({ where: { id: device.id, restaurantId }, select: DEVICE_PUBLIC_SELECT });
  const pick = (d) => Object.fromEntries(Object.keys(data).map((k) => [k, d[k] ?? null]));
  await audit({ actorUserId, restaurantId, action: "device.assignment.updated", entityType: "PosDevice", entityId: device.id, metadata: { before: pick(device), after: pick(after) } });
  return withConnection(after);
}

// Applies the alert rules to one restaurant's devices. The conditional update makes each notice fire once even when two sweeps overlap.
export async function sweepConnectivityAlerts({ restaurantId, now = Date.now(), db = prisma, audit = recordAudit, withDevices = false }) {
  const devices = await db.posDevice.findMany({ where: { restaurantId, OR: [{ status: "ACTIVE" }, { connectivityAlert: { not: null } }] }, select: DEVICE_PUBLIC_SELECT, take: 1000 });
  const notices = [];
  for (const device of devices) {
    const decision = evaluateConnectivityAlert({ state: connectivityState(device, now), lastNotified: device.connectivityAlert });
    if (decision.next === (device.connectivityAlert ?? null)) continue;
    const claimed = await db.posDevice.updateMany({
      where: { id: device.id, restaurantId, connectivityAlert: device.connectivityAlert ?? null },
      data: { connectivityAlert: decision.next, connectivityAlertAt: new Date(now) }
    });
    if (claimed.count !== 1 || decision.action === "none") continue;
    const notice = { deviceId: device.id, name: device.name, kind: decision.action === "alert" ? `device.${decision.level}` : "device.recovered", level: decision.level };
    await audit({ actorUserId: null, restaurantId, action: `device.connectivity.${decision.action === "alert" ? decision.level : "recovered"}`, entityType: "PosDevice", entityId: device.id, metadata: { lastHeartbeatAt: device.lastHeartbeatAt } });
    notices.push(notice);
  }
  return withDevices ? { notices, devices: devices.map((d) => withConnection(d, now)) } : notices;
}
