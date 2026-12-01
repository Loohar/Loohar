import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, bucketKey, isReportDay, localDay, localRange, startOfLocalDay } from "../apps/api/src/services/reportTime.js";

const hours = (range) => (range.to - range.from) / 3600000;
const denver = "America/Denver";

test("a local day is 23, 24 or 25 hours long", () => {
  assert.equal(startOfLocalDay("2026-03-08", denver).toISOString(), "2026-03-08T07:00:00.000Z");
  assert.equal(startOfLocalDay("2026-11-01", denver).toISOString(), "2026-11-01T06:00:00.000Z");
  assert.equal(hours(localRange("2026-03-08", "2026-03-08", denver)), 23);
  assert.equal(hours(localRange("2026-11-01", "2026-11-01", denver)), 25);
  assert.equal(hours(localRange("2026-06-15", "2026-06-15", denver)), 24);
});

test("neighbouring days neither overlap nor leave a gap", () => {
  for (const zone of [denver, "UTC", "Asia/Kathmandu", "Australia/Sydney", "Pacific/Auckland", "America/St_Johns"]) {
    for (let day = "2026-01-01"; day < "2027-01-01"; day = addDays(day, 1)) {
      const range = localRange(day, day, zone);
      assert.equal(localDay(range.from, zone), day, `${zone} ${day} starts inside the day`);
      assert.equal(localDay(new Date(range.to.getTime() - 1), zone), day, `${zone} ${day} ends inside the day`);
    }
  }
});

test("buckets follow the restaurant's clock", () => {
  const instant = new Date("2027-01-01T06:30:00Z");
  assert.deepEqual(
    ["hour", "day", "week", "month", "year"].map((group) => bucketKey(instant, denver, group)),
    ["2026-12-31 23:00", "2026-12-31", "2026-12-28", "2026-12", "2026"]);
  assert.equal(bucketKey(instant, "UTC", "day"), "2027-01-01");
});

test("only real calendar dates are accepted", () => {
  assert.equal(isReportDay("2028-02-29"), true);
  for (const value of ["2026-02-29", "2026-13-01", "2026-1-1", "yesterday", "", null]) assert.equal(isReportDay(value), false, String(value));
});
