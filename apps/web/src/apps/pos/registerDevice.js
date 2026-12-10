// The activated register: one device credential in the platform keystore, then a short-lived session per
// employee PIN. The credential only lists staff and exchanges a PIN; it cannot take or change an order.
import { authStorage, secureWriteSaved } from "../../shared/browserStorage.js";
import { clearSession, storeSession } from "../../shared/auth.js";

const KEY = "deviceCredential";

export const activatedCredential = () => authStorage.getItem(KEY) || "";
export const forgetActivation = () => authStorage.removeItem(KEY);

export function createRegisterClient({ apiUrl, fetchImpl = (...args) => fetch(...args) }) {
  const base = String(apiUrl || "").replace(/\/+$/, "").replace(/\/api$/, "");
  async function call(path, { method = "GET", body, token, headers = {}, credential = activatedCredential() } = {}) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : credential ? { "x-loohar-device-credential": credential } : {}),
        ...headers
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw Object.assign(new Error(payload.error || "The register could not reach Loohar."), { status: response.status, code: payload.code });
    return payload;
  }

  const api = {
    async activate(code) {
      const out = await call("/api/device/enrol", { method: "POST", credential: "", body: { code: String(code || "").trim() } });
      // Whoever was signed in on this device before activation is signed out.
      clearSession("register_activated", { emit: false });
      authStorage.setItem(KEY, out.credential);
      // Only report activated once the credential is stored: the code cannot be used a second time.
      return { saved: await secureWriteSaved(KEY) };
    },
    staff: () => call("/api/device/staff"),
    async signIn(staffId, pin) {
      const session = await call("/api/device/staff-session", { method: "POST", body: { staffId, pin } });
      const me = await call("/api/auth/me", { token: session.accessToken });
      const user = me.user || me;
      storeSession({ accessToken: session.accessToken, user });
      return { ...session, user };
    },
    // Keeps the server's idle clock in step with a person who is tapping but not sending requests.
    touch: (token) => call("/api/auth/me", { token }),
    async lock() {
      clearSession("register_locked", { emit: false });
      if (activatedCredential()) await call("/api/device/staff-session/lock", { method: "POST", body: {} }).catch(() => {});
    },
    locations: ({ token, restaurantId }) => call(`/api/restaurants/${restaurantId}/locations`, { token }),
    // One manager sign-in creates the register, activates this device and signs the manager out. The server
    // decides who may do it. Safe to retry: the same device fingerprint updates the same register.
    async setUp({ token, refreshToken, restaurantId, fingerprint, name, locationId, assetTag, deviceType }) {
      const base = `/api/restaurants/${restaurantId}/pos/devices`;
      const headers = { "x-loohar-device-fingerprint": fingerprint };
      const { device } = await call(base, { method: "POST", token, headers, body: { name, deviceType, locationId: locationId || null, status: "ACTIVE" } });
      // A tag already used elsewhere stops setup here with the server's reason; the manager corrects it and retries.
      if (assetTag?.trim()) await call(`${base}/${device.id}/assignment`, { method: "PATCH", token, headers, body: { assetTag: assetTag.trim() } });
      const { code } = await call(`${base}/${device.id}/enrolment-code`, { method: "POST", token, headers, body: {} });
      await call("/api/auth/logout", { method: "POST", token, body: { refreshToken } }).catch(() => {});
      const { saved } = await api.activate(code);
      return { ...device, saved };
    }
  };
  return api;
}
