// Restricted remote device commands: record and state-machine skeleton only.
// There is no transport and nothing here runs code on a device. A command is a signed, expiring, idempotent record
// that names one allowlisted action; the app (not this service) decides how to perform that action. See
// docs/operations/DEVICE_REMOTE_COMMANDS.md.
import { createHmac, timingSafeEqual } from "node:crypto";
import { prisma } from "../config/prisma.js";
import { recordAudit } from "./auditService.js";

// type -> policy. No parameters are accepted for any command; paramsJson is reserved and must stay empty.
export const COMMAND_POLICY = Object.freeze({
  refresh_config: { destructive: false, ttlMs: 10 * 60_000, permission: "devices.manage" },
  clear_print_queue: { destructive: false, ttlMs: 10 * 60_000, permission: "devices.manage" },
  restart_app: { destructive: true, ttlMs: 10 * 60_000, permission: "devices.manage" },
  lock_screen: { destructive: true, ttlMs: 10 * 60_000, permission: "devices.manage" },
  revoke_credentials: { destructive: true, ttlMs: 30 * 60_000, permission: "devices.manage" }
});
export const COMMAND_TYPES = Object.freeze(Object.keys(COMMAND_POLICY));
export const ACK_RESULTS = Object.freeze(["ok", "failed", "unsupported"]);
export const COMMAND_RATE_LIMIT = Object.freeze({ perDevicePerHour: 20 });

function fail(status, code, message) { const e = new Error(message); e.status = status; e.code = code; return e; }

export function commandsEnabled(env = process.env) {
  return env.DEVICE_COMMANDS_ENABLED === "true" && env.DEVICE_COMMANDS_KILL_SWITCH !== "true";
}

function signingKey(env = process.env) {
  const key = env.DEVICE_COMMAND_SIGNING_KEY;
  if (!key || key.length < 32) throw fail(503, "COMMAND_SIGNING_UNAVAILABLE", "Remote commands are not configured.");
  return key;
}

// The signature binds tenant, device, type, idempotency key and expiry so a record cannot be replayed on another device or tenant.
export function signCommand({ restaurantId, deviceId, commandType, idempotencyKey, expiresAt }, env = process.env) {
  const payload = [restaurantId, deviceId, commandType, idempotencyKey, new Date(expiresAt).toISOString()].join("\n");
  return createHmac("sha256", signingKey(env)).update(payload).digest("hex");
}

export function verifyCommandSignature(command, env = process.env) {
  try {
    const expected = Buffer.from(signCommand(command, env), "hex");
    const given = Buffer.from(String(command.signature || ""), "hex");
    return expected.length === given.length && timingSafeEqual(expected, given);
  } catch { return false; }
}

export function validateCommandRequest({ commandType, idempotencyKey, reason, params }) {
  if (!COMMAND_POLICY[commandType]) throw fail(400, "COMMAND_NOT_ALLOWED", "That command is not available.");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(String(idempotencyKey || ""))) throw fail(400, "IDEMPOTENCY_KEY_INVALID", "Provide a unique idempotency key of 16 to 64 characters.");
  const why = String(reason || "").trim();
  if (why.length < 10 || why.length > 300) throw fail(400, "COMMAND_REASON_REQUIRED", "Give a reason of 10 to 300 characters.");
  if (params !== undefined && params !== null && !(typeof params === "object" && Object.keys(params).length === 0)) throw fail(400, "COMMAND_PARAMS_NOT_ALLOWED", "This command takes no parameters.");
  return { commandType, idempotencyKey: String(idempotencyKey), reason: why };
}

// Request a command. restaurantId is the authenticated tenant; the device is looked up inside it.
export async function requestCommand({ restaurantId, deviceId, actorUserId, input, now = Date.now(), db = prisma, audit = recordAudit, env = process.env }) {
  if (!commandsEnabled(env)) throw fail(503, "COMMANDS_DISABLED", "Remote commands are switched off.");
  const valid = validateCommandRequest(input);
  const device = await db.posDevice.findFirst({ where: { id: deviceId, restaurantId }, select: { id: true, status: true } });
  if (!device) throw fail(404, "DEVICE_NOT_FOUND", "Device not found.");
  if (device.status === "REVOKED") throw fail(409, "DEVICE_REVOKED", "This device is revoked.");
  const existing = await db.posDeviceCommand.findFirst({ where: { restaurantId, idempotencyKey: valid.idempotencyKey } });
  if (existing) {
    if (existing.deviceId !== device.id || existing.commandType !== valid.commandType) throw fail(409, "IDEMPOTENCY_KEY_REUSED", "That idempotency key was used for a different command.");
    return { command: existing, replayed: true };
  }
  const recent = await db.posDeviceCommand.count({ where: { restaurantId, deviceId: device.id, createdAt: { gte: new Date(now - 3_600_000) } } });
  if (recent >= COMMAND_RATE_LIMIT.perDevicePerHour) throw fail(429, "COMMAND_RATE_LIMITED", "Too many commands for this device. Try again later.");
  const policy = COMMAND_POLICY[valid.commandType];
  const expiresAt = new Date(now + policy.ttlMs);
  const signature = signCommand({ restaurantId, deviceId: device.id, commandType: valid.commandType, idempotencyKey: valid.idempotencyKey, expiresAt }, env);
  const command = await db.posDeviceCommand.create({ data: {
    restaurantId, deviceId: device.id, commandType: valid.commandType, idempotencyKey: valid.idempotencyKey, reason: valid.reason,
    status: policy.destructive ? "PENDING_APPROVAL" : "PENDING", signature, requestedByUserId: actorUserId, expiresAt
  } });
  await audit({ actorUserId, restaurantId, action: "device.command.requested", entityType: "PosDeviceCommand", entityId: command.id, metadata: { deviceId: device.id, commandType: valid.commandType, reason: valid.reason, before: { deviceStatus: device.status }, after: { commandStatus: command.status } } });
  return { command, replayed: false };
}

// Two-person approval for destructive commands: the approver must be a different user and the request must not have expired.
export async function decideCommand({ restaurantId, commandId, actorUserId, approve, now = Date.now(), db = prisma, audit = recordAudit, env = process.env }) {
  if (!commandsEnabled(env)) throw fail(503, "COMMANDS_DISABLED", "Remote commands are switched off.");
  const command = await db.posDeviceCommand.findFirst({ where: { id: commandId, restaurantId } });
  if (!command) throw fail(404, "COMMAND_NOT_FOUND", "Command not found.");
  if (command.status !== "PENDING_APPROVAL") throw fail(409, "COMMAND_NOT_AWAITING_APPROVAL", "This command is not waiting for approval.");
  if (command.requestedByUserId === actorUserId) throw fail(403, "SELF_APPROVAL_FORBIDDEN", "A different person must approve this command.");
  if (new Date(command.expiresAt).getTime() <= now) throw fail(409, "COMMAND_EXPIRED", "This command has expired.");
  const status = approve ? "PENDING" : "REJECTED";
  const claimed = await db.posDeviceCommand.updateMany({ where: { id: command.id, restaurantId, status: "PENDING_APPROVAL" }, data: { status, approvedByUserId: actorUserId, approvedAt: new Date(now) } });
  if (claimed.count !== 1) throw fail(409, "COMMAND_NOT_AWAITING_APPROVAL", "This command is not waiting for approval.");
  await audit({ actorUserId, restaurantId, action: approve ? "device.command.approved" : "device.command.rejected", entityType: "PosDeviceCommand", entityId: command.id, metadata: { deviceId: command.deviceId, commandType: command.commandType, requestedByUserId: command.requestedByUserId, before: { commandStatus: "PENDING_APPROVAL" }, after: { commandStatus: status } } });
  return { id: command.id, status };
}

// What a device may fetch: only its own, unexpired, approved commands, and only if the signature still verifies.
export async function pendingCommandsForDevice({ restaurantId, deviceId, now = Date.now(), db = prisma, env = process.env }) {
  if (!commandsEnabled(env)) return [];
  const rows = await db.posDeviceCommand.findMany({ where: { restaurantId, deviceId, status: "PENDING", expiresAt: { gt: new Date(now) } }, orderBy: { createdAt: "asc" }, take: 5 });
  return rows.filter((row) => verifyCommandSignature(row, env)).map((row) => ({ id: row.id, commandType: row.commandType, expiresAt: row.expiresAt, signature: row.signature, idempotencyKey: row.idempotencyKey }));
}

// The device reports the outcome once. A second acknowledgement, or one for an expired command, changes nothing.
export async function acknowledgeCommand({ restaurantId, deviceId, commandId, result, now = Date.now(), db = prisma, audit = recordAudit }) {
  if (!ACK_RESULTS.includes(result)) throw fail(400, "ACK_RESULT_INVALID", `result must be one of ${ACK_RESULTS.join(", ")}.`);
  const status = result === "ok" ? "ACKNOWLEDGED" : "FAILED";
  const claimed = await db.posDeviceCommand.updateMany({
    where: { id: commandId, restaurantId, deviceId, status: { in: ["PENDING", "DELIVERED"] }, expiresAt: { gt: new Date(now) } },
    data: { status, resultCode: result, acknowledgedAt: new Date(now) }
  });
  if (claimed.count !== 1) throw fail(409, "COMMAND_NOT_ACKNOWLEDGEABLE", "This command can no longer be acknowledged.");
  await audit({ actorUserId: null, restaurantId, action: "device.command.acknowledged", entityType: "PosDeviceCommand", entityId: commandId, metadata: { deviceId, result, before: { commandStatus: "PENDING" }, after: { commandStatus: status } } });
  return { id: commandId, status };
}

export async function expireCommands({ now = Date.now(), db = prisma } = {}) {
  const r = await db.posDeviceCommand.updateMany({ where: { status: { in: ["PENDING_APPROVAL", "PENDING", "DELIVERED"] }, expiresAt: { lte: new Date(now) } }, data: { status: "EXPIRED" } });
  return r.count;
}
