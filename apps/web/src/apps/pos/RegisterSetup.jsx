// Shown after a manager signs in on a device that is not yet a register.
import { useEffect, useState } from "react";
import { posDeviceFingerprint } from "../../App.jsx";
import { AUTH_SESSION_UPDATED_EVENT, getStoredSession } from "../../shared/auth.js";

const MANAGER_ROLES = ["TENANT_OWNER", "RESTAURANT_OWNER", "RESTAURANT_ADMIN", "RESTAURANT_MANAGER"];

export default function RegisterSetup({ client, onDone }) {
  const [session, setSession] = useState(getStoredSession);
  const [open, setOpen] = useState(false);
  const [locations, setLocations] = useState([]);
  const [form, setForm] = useState({ name: "", locationId: "", assetTag: "", deviceType: "MAIN_TERMINAL" });
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const user = session.user;
  const eligible = Boolean(session.token && user?.restaurantId && MANAGER_ROLES.includes(user.role));

  useEffect(() => {
    const update = () => setSession(getStoredSession());
    window.addEventListener(AUTH_SESSION_UPDATED_EVENT, update);
    return () => window.removeEventListener(AUTH_SESSION_UPDATED_EVENT, update);
  }, []);

  useEffect(() => {
    if (!open || !eligible) return;
    client.locations({ token: session.token, restaurantId: user.restaurantId })
      .then((out) => {
        const list = out.locations || [];
        setLocations(list);
        setForm((value) => ({ ...value, locationId: value.locationId || list[0]?.id || "" }));
      })
      .catch((error) => setMessage(error.message));
  }, [open, eligible, session.token, user?.restaurantId, client]);

  if (!eligible) return null;
  const field = (key) => ({ value: form[key], onChange: (event) => setForm({ ...form, [key]: event.target.value }) });
  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const { saved } = await client.setUp({ ...form, token: session.token, refreshToken: session.refreshToken, restaurantId: user.restaurantId, fingerprint: posDeviceFingerprint() });
      onDone(saved);
    } catch (error) {
      setMessage(error.message);
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-x-0 bottom-0 z-50 max-h-full overflow-y-auto border-t border-slate-200 bg-white p-3" style={{ paddingBottom: "max(0.75rem, env(safe-area-inset-bottom))" }}>
      {!open ? (
        <button className="button-primary w-full justify-center" type="button" onClick={() => setOpen(true)}>Set up this device as a register</button>
      ) : (
        <form className="mx-auto flex max-w-md flex-col gap-3" onSubmit={submit}>
          <h2 className="font-bold">New register{user.restaurantName ? ` for ${user.restaurantName}` : ""}</h2>
          {message ? <p className="panel text-sm" role="alert">{message}</p> : null}
          <label className="text-sm">Location
            <select className="input" required {...field("locationId")}>
              {locations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </select>
          </label>
          <label className="text-sm">Register name<input className="input" required maxLength={120} {...field("name")} /></label>
          <label className="text-sm">Asset tag (optional)<input className="input" maxLength={60} {...field("assetTag")} /></label>
          <label className="text-sm">Type
            <select className="input" {...field("deviceType")}>
              <option value="MAIN_TERMINAL">Main terminal with its own cash drawer</option>
              <option value="POS_KIOSK">Order station without cash</option>
            </select>
          </label>
          <p className="text-sm">You will be signed out when the register is ready.</p>
          <button className="button-primary justify-center" type="submit" disabled={busy || !form.locationId}>{busy ? "Setting up..." : "Activate register"}</button>
          <button className="button-muted justify-center" type="button" onClick={() => setOpen(false)}>Close</button>
        </form>
      )}
    </div>
  );
}
