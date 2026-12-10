// Native POS front door. Activated: employee picker, then PIN, then the register. Not activated: enter the
// one-time code from the back office, or continue to the ordinary password sign-in.
import { useCallback, useEffect, useRef, useState } from "react";
import { RestaurantPosWorkspace } from "../../App.jsx";
import { API_URL } from "../../lib/api.js";
import RegisterSetup from "./RegisterSetup.jsx";
import { activatedCredential, createRegisterClient, forgetActivation } from "./registerDevice.js";

const client = createRegisterClient({ apiUrl: API_URL });
const NOT_SAVED = "This device could not save the activation. The register works until the app is closed, then it needs a new activation code. Tell your manager.";
const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "Clear", "0", "Delete"];

export default function RegisterGate({ children }) {
  const [mode, setMode] = useState(() => (activatedCredential() ? "staff" : "activate"));
  const [roster, setRoster] = useState(null);
  const [person, setPerson] = useState(null);
  const [pin, setPin] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [session, setSession] = useState(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  const lastTouch = useRef(0);
  const keypadTouchedAt = useRef(-Infinity);

  const loadStaff = useCallback(async () => {
    try {
      setRoster(await client.staff());
      setMessage("");
    } catch (error) {
      if (error.status === 401) {
        forgetActivation();
        setMode("activate");
        setMessage("This register was deactivated. Enter a new activation code.");
      } else setMessage(error.message);
    }
  }, []);

  const lock = useCallback(async (reason = "") => {
    setSession(null);
    setPerson(null);
    setPin("");
    await client.lock();
    setMessage(reason);
  }, []);

  const press = (key) => setPin((value) => key === "Clear" ? "" : key === "Delete" ? value.slice(0, -1) : (value + key).slice(0, 8));

  // A restarted app never resumes the previous employee.
  useEffect(() => {
    if (activatedCredential()) client.lock().then(loadStaff);
  }, [loadStaff]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => { window.removeEventListener("online", update); window.removeEventListener("offline", update); };
  }, []);

  useEffect(() => {
    if (!session) return undefined;
    const idleMs = session.idleLockMinutes * 60_000;
    let last = Date.now();
    const active = () => {
      last = Date.now();
      if (last - lastTouch.current > 30_000) {
        lastTouch.current = last;
        client.touch(session.accessToken).catch((error) => { if (error.status === 401 || error.status === 403) lock(error.message); });
      }
    };
    const check = () => { if (Date.now() - last >= idleMs) lock("Locked after being idle."); };
    const events = ["pointerdown", "keydown"];
    events.forEach((name) => window.addEventListener(name, active, true));
    document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, 5_000);
    return () => {
      events.forEach((name) => window.removeEventListener(name, active, true));
      document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, [session, lock]);

  if (mode === "password") {
    return (
      <>
        {children}
        {activatedCredential() ? null : <RegisterSetup client={client} onDone={async (saved) => { setMode("staff"); await loadStaff(); if (!saved) setMessage(NOT_SAVED); }} />}
      </>
    );
  }

  if (session) {
    return (
      <div className="pos-kiosk-shell pos-register-shell">
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-3 py-2">
          <strong className="truncate">{session.employee.name}</strong>
          <button className="button-muted shrink-0" type="button" onClick={() => lock()}>Switch or lock</button>
        </header>
        <main className="pos-kiosk-main">
          <RestaurantPosWorkspace
            apiOnline={online} apiMode={online ? "ONLINE" : "OFFLINE"} authReady token={session.accessToken} user={session.user}
            restaurantId={session.user.restaurantId} restaurantSlug={session.user.restaurantSlug}
            profile={{ slug: session.user.restaurantSlug, name: session.user.restaurantName }}
            pinRegister={{ posSessionToken: session.posSessionToken, deviceId: session.device.id, employee: session.employee, onLock: lock }}
          />
        </main>
      </div>
    );
  }

  const run = async (work) => {
    setBusy(true);
    setMessage("");
    try { await work(); } catch (error) { setMessage(error.message); setPin(""); } finally { setBusy(false); }
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col gap-4 px-4 py-6" data-testid="register-gate">
      <h1 className="text-2xl font-bold">Loohar POS</h1>
      {message ? <p className="panel text-sm" role="alert">{message}</p> : null}

      {mode === "activate" ? (
        <form className="panel flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); run(async () => { const { saved } = await client.activate(code); setCode(""); setMode("staff"); await loadStaff(); if (!saved) setMessage(NOT_SAVED); }); }}>
          <h2 className="font-bold">Activate this register</h2>
          <p className="text-sm">New register: a manager signs in below and chooses Set up this device. Replacing a device: enter the activation code created for that register in the back office.</p>
          <label className="text-sm">Activation code
            <input className="input" value={code} onChange={(event) => setCode(event.target.value)} autoCapitalize="characters" autoComplete="off" required />
          </label>
          <button className="button-primary" type="submit" disabled={busy}>Activate</button>
          <button className="button-muted" type="button" onClick={() => setMode("password")}>Manager sign-in to set up a new register</button>
        </form>
      ) : !person ? (
        <section className="flex flex-col gap-2">
          <h2 className="font-bold">{roster ? `${roster.device.name}: who is working?` : "Loading employees..."}</h2>
          {roster?.staff.map((entry) => (
            <button key={entry.staffId} className="button-muted justify-between" type="button" onClick={() => { setPerson(entry); setMessage(""); }}>
              <span>{entry.name}</span><span className="text-xs">{entry.role.replaceAll("_", " ").toLowerCase()}</span>
            </button>
          ))}
          {roster && !roster.staff.length ? <p className="text-sm">No employee at this location has a register PIN yet.</p> : null}
          <button className="button-muted" type="button" onClick={loadStaff}>Refresh</button>
          <p className="text-sm">PINs are now 6 to 8 digits. If yours is shorter, sign in with email once and set a new one under register settings.</p>
          <button className="button-muted" type="button" onClick={() => setMode("password")}>Sign in with email</button>
        </section>
      ) : (
        <form className="panel flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); run(async () => { const next = await client.signIn(person.staffId, pin); setPin(""); setPerson(null); lastTouch.current = Date.now(); setSession(next); }); }}>
          <h2 className="font-bold">{person.name}</h2>
          <p className="min-h-9 text-center text-3xl tracking-widest" aria-label={`${pin.length} digits entered`}>{"•".repeat(pin.length) || " "}</p>
          <div className="grid grid-cols-3 gap-2">
            {KEYS.map((key) => (
              <button key={key} className="button-muted min-h-14 justify-center text-xl" type="button"
                // iOS can send the click for a touch late, or not at all for the second of two quick taps on
                // one key, so a touch counts when the finger lifts and clicks that follow it are ignored. A
                // click with no recent touch (mouse, keyboard, screen reader) counts as usual.
                onPointerUp={(event) => { if (event.pointerType !== "mouse") { keypadTouchedAt.current = event.timeStamp; press(key); } }}
                onClick={(event) => { if (event.timeStamp - keypadTouchedAt.current > 1000) press(key); }}>{key}</button>
            ))}
          </div>
          <button className="button-primary" type="submit" disabled={busy || pin.length < 6}>Sign in</button>
          <button className="button-muted" type="button" onClick={() => { setPerson(null); setPin(""); }}>Back</button>
        </form>
      )}
    </main>
  );
}
