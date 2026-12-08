// Endpoints called by the device itself, authenticated by its device credential (not by an employee session).
import express from "express";
import rateLimit from "express-rate-limit";
import { requireDeviceCredential } from "../middleware/deviceCredential.js";
import { acknowledgeCommand, pendingCommandsForDevice } from "../services/deviceCommandService.js";
import { heartbeatIntervalSeconds } from "../services/deviceConnectivity.js";
import { redeemEnrolmentCode, rotateDeviceCredential } from "../services/deviceCredentialService.js";
import { recordHeartbeat, withConnection } from "../services/deviceFleetService.js";
import { listPinSignInStaff, lockRegisterSessions, signInWithStaffPin } from "../services/posService.js";

const router = express.Router();
const limited = (limit, windowMs, key) => rateLimit({
  windowMs, limit, standardHeaders: true, legacyHeaders: false,
  ...(key ? { keyGenerator: key } : {}),
  message: { error: "Too many requests. Please wait.", code: "RATE_LIMITED" }
});
const byCredential = (req) => `dev:${String(req.get("x-loohar-device-credential") || "").slice(0, 40) || req.ip}`;
const handle = (fn) => async (req, res, next) => {
  try { await fn(req, res); } catch (error) {
    if (error.status && error.code) return res.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
};

router.use(express.json({ limit: "8kb" }));

// Unauthenticated by design: the single-use code is the proof. Tight per-address limit against guessing.
router.post("/enrol", limited(10, 15 * 60_000), handle(async (req, res) => {
  const out = await redeemEnrolmentCode({ code: req.body?.code });
  res.status(201).json({ credential: out.credential, deviceId: out.deviceId, restaurantId: out.restaurantId, heartbeatIntervalSeconds: heartbeatIntervalSeconds() });
}));

router.post("/heartbeat", limited(6, 60_000, byCredential), requireDeviceCredential, handle(async (req, res) => {
  const device = await recordHeartbeat({ restaurantId: req.device.restaurantId, deviceId: req.device.deviceId, body: req.body });
  res.json({ device: withConnection(device), heartbeatIntervalSeconds: heartbeatIntervalSeconds(), serverTime: new Date().toISOString() });
}));

router.post("/credential/rotate", limited(5, 60 * 60_000, byCredential), requireDeviceCredential, handle(async (req, res) => {
  const out = await rotateDeviceCredential({ auth: req.device });
  res.json({ credential: out.credential });
}));

router.get("/commands", limited(30, 60_000, byCredential), requireDeviceCredential, handle(async (req, res) => {
  res.json({ commands: await pendingCommandsForDevice({ restaurantId: req.device.restaurantId, deviceId: req.device.deviceId }) });
}));

router.post("/commands/:commandId/ack", limited(30, 60_000, byCredential), requireDeviceCredential, handle(async (req, res) => {
  res.json(await acknowledgeCommand({ restaurantId: req.device.restaurantId, deviceId: req.device.deviceId, commandId: req.params.commandId, result: req.body?.result }));
}));

// Employee sign-in on an activated register. Limits are per register, after the credential is verified.
const byDevice = (req) => `pin:${req.device.deviceId}`;
router.get("/staff", requireDeviceCredential, limited(60, 60_000, byDevice), handle(async (req, res) => {
  res.json(await listPinSignInStaff({ auth: req.device }));
}));
router.post("/staff-session", requireDeviceCredential, limited(30, 5 * 60_000, byDevice), handle(async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.status(201).json(await signInWithStaffPin({ auth: req.device, staffId: req.body?.staffId, pin: req.body?.pin, req }));
}));
router.post("/staff-session/lock", requireDeviceCredential, limited(60, 60_000, byDevice), handle(async (req, res) => {
  res.json({ ended: await lockRegisterSessions({ restaurantId: req.device.restaurantId, deviceId: req.device.deviceId }) });
}));

export default router;
