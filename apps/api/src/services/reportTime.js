// Calendar boundaries in a restaurant's own time zone.
//
// A local day is not always 24 hours: on daylight saving changes it is 23 or 25. The offset therefore
// has to be read at the boundary itself, not at midday.
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const REPORT_GROUPS = Object.freeze(["hour", "day", "week", "month", "year"]);

const formatters = new Map();
function formatterFor(timezone) {
  let formatter = formatters.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit"
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

export function localParts(instant, timezone) {
  const parts = Object.fromEntries(formatterFor(timezone).formatToParts(instant).map((part) => [part.type, part.value]));
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second };
}

function offsetMs(instant, timezone) {
  const p = localParts(instant, timezone);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

export function isReportDay(value) {
  if (!DAY_PATTERN.test(String(value || ""))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addDays(day, count) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

export function localDay(instant, timezone) {
  const p = localParts(instant, timezone);
  return `${p.year}-${p.month}-${p.day}`;
}

// The instant at which a local calendar day starts.
export function startOfLocalDay(day, timezone) {
  const wallClock = new Date(`${day}T00:00:00Z`).getTime();
  const guess = new Date(wallClock - offsetMs(new Date(wallClock), timezone));
  return new Date(wallClock - offsetMs(guess, timezone));
}

// Inclusive local days in, half-open UTC range out.
export function localRange(fromDay, toDay, timezone) {
  return { from: startOfLocalDay(fromDay, timezone), to: startOfLocalDay(addDays(toDay, 1), timezone) };
}

export function bucketKey(instant, timezone, group) {
  const p = localParts(instant, timezone);
  const day = `${p.year}-${p.month}-${p.day}`;
  if (group === "hour") return `${day} ${p.hour}:00`;
  if (group === "month") return `${p.year}-${p.month}`;
  if (group === "year") return p.year;
  if (group === "week") {
    // Weeks start on Monday and are named by that day.
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    return addDays(day, -((weekday + 6) % 7));
  }
  return day;
}
