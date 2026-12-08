// Connectivity alert scheduler. Each cycle sweeps every restaurant that has active devices or an outstanding alert.
// Safe with several API instances: a device alert is claimed with a conditional update (compare-and-set on the stored alert
// level), so only the instance that wins the claim notifies. Delivery is therefore at most once; a crash between claim and
// send loses that one notice rather than repeating it. Off unless DEVICE_ALERT_SCHEDULER_ENABLED=true.
import { prisma } from "../config/prisma.js";
import { sendEmail } from "./notificationService.js";
import { sweepConnectivityAlerts } from "./deviceFleetService.js";

export const OWNER_ROLES = ["TENANT_OWNER", "RESTAURANT_OWNER"];
export const DEFAULT_PLATFORM_ALERT_EMAIL = "contact@loohar.com";

export function schedulerEnabled(env = process.env) { return env.DEVICE_ALERT_SCHEDULER_ENABLED === "true"; }
export function platformAlertAddress(env = process.env) { return String(env.DEVICE_PLATFORM_ALERT_EMAIL || DEFAULT_PLATFORM_ALERT_EMAIL).trim(); }

// Owners plus staff a manager designated (receivesDeviceAlerts). Only this restaurant's people, only active accounts.
export async function deviceAlertRecipients({ restaurantId, db = prisma }) {
  const [owners, designated] = await Promise.all([
    db.user.findMany({ where: { restaurantId, role: { in: OWNER_ROLES }, status: "ACTIVE" }, select: { email: true } }),
    db.restaurantStaff.findMany({ where: { restaurantId, active: true, receivesDeviceAlerts: true }, select: { user: { select: { email: true, status: true } } } })
  ]);
  const emails = [...owners.map((u) => u.email), ...designated.filter((s) => s.user?.status === "ACTIVE").map((s) => s.user.email)];
  return [...new Set(emails.map((e) => String(e).toLowerCase()).filter(Boolean))];
}

export function noticeText(notice) {
  if (notice.kind === "device.recovered") return { subject: `Device back online: ${notice.name}`, headline: `${notice.name} is back online.`, detail: "The device is reporting again." };
  const critical = notice.level === "offline";
  return {
    subject: `${critical ? "Critical" : "Warning"}: device ${critical ? "offline" : "not reporting"}: ${notice.name}`,
    headline: critical ? `${notice.name} has been offline for more than 5 minutes.` : `${notice.name} has missed several check-ins.`,
    detail: critical ? "Orders cannot be taken or printed on this device until it reconnects." : "It may be a network problem. It will be reported again only if it goes fully offline."
  };
}

// Serious incident: every active device of a restaurant with at least two devices is offline at once.
export function isRestaurantWideOutage(devices) {
  const active = devices.filter((d) => d.status === "ACTIVE");
  return active.length >= 2 && active.every((d) => d.connectivity === "offline");
}

export async function runAlertCycle({ now = Date.now(), db = prisma, env = process.env, send = sendEmail, sweep = sweepConnectivityAlerts } = {}) {
  const rows = await db.posDevice.findMany({ where: { OR: [{ status: "ACTIVE" }, { connectivityAlert: { not: null } }] }, select: { restaurantId: true } });
  const restaurantIds = [...new Set(rows.map((r) => r.restaurantId))];
  const delivered = [];
  for (const restaurantId of restaurantIds) {
    try {
      const { notices, devices } = await sweep({ restaurantId, now, db, withDevices: true });
      if (!notices.length) continue;
      const recipients = await deviceAlertRecipients({ restaurantId, db });
      for (const notice of notices) {
        const text = noticeText(notice);
        for (const to of recipients) {
          await send({ to, subject: text.subject, template: "device_alert", data: { headline: text.headline, detail: text.detail } });
          delivered.push({ restaurantId, to: "restaurant", kind: notice.kind });
        }
      }
      if (notices.some((n) => n.level === "offline" && n.kind !== "device.recovered") && isRestaurantWideOutage(devices)) {
        await send({ to: platformAlertAddress(env), subject: `Restaurant-wide device outage (${restaurantId})`, template: "device_alert", data: { headline: "All active devices of a restaurant are offline.", detail: `Restaurant id ${restaurantId}.` } });
        delivered.push({ restaurantId, to: "platform", kind: "restaurant.outage" });
      }
    } catch (error) {
      console.error("Device alert cycle failed for a restaurant.", { restaurantId, message: error?.message });
    }
  }
  return { restaurants: restaurantIds.length, delivered };
}

let timer = null;
export function startDeviceAlertScheduler({ env = process.env, run = runAlertCycle } = {}) {
  if (!schedulerEnabled(env) || timer) return null;
  const seconds = Math.min(Math.max(Number(env.DEVICE_ALERT_SWEEP_SECONDS) || 60, 15), 600);
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try { await run({ env }); } catch (error) { console.error("Device alert cycle failed.", { message: error?.message }); } finally { running = false; }
  }, seconds * 1000);
  timer.unref?.();
  return timer;
}
export function stopDeviceAlertScheduler() { if (timer) { clearInterval(timer); timer = null; } }
