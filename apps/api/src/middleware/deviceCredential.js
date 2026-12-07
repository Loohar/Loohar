import { authenticateDeviceCredential } from "../services/deviceCredentialService.js";

// Authenticates a device by its own credential. Sets req.device = { restaurantId, deviceId, credentialId } from the stored
// credential; nothing in the URL, body or employee session decides which restaurant or device this is.
export async function requireDeviceCredential(req, res, next) {
  try {
    const token = req.get("x-loohar-device-credential");
    const auth = token ? await authenticateDeviceCredential({ token }) : null;
    if (!auth) return res.status(401).json({ error: "The device credential is missing, revoked or not valid.", code: "DEVICE_CREDENTIAL_INVALID" });
    req.device = auth;
    return next();
  } catch (error) {
    return next(error);
  }
}
