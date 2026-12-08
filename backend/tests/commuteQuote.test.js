import test from "node:test";
import assert from "node:assert/strict";
import { quoteForDistance } from "../services/bookingPricing.js";
import { calculateCommuteQuote, commuteServiceDays } from "../services/commuteQuote.js";

const now = new Date("2026-12-08T06:00:00Z");
const startDate = "2026-12-08";
const days = ["Mon", "Tue", "Wed", "Thu", "Fri"];
const base = { mode: "office", period: "weekly", direction: "return", vehicleType: "AUTO", startDate, days,
  pickupCoordinates: { lat: 17.4, lng: 78.4 }, dropoffCoordinates: { lat: 17.5, lng: 78.5 } };
const route = async () => ({ distanceMeters: 5000, distanceKm: 9900 });

test("Office return shares the School fare on equal days and kilometers", async () => {
  const result = await calculateCommuteQuote(base, route, now);
  const school = quoteForDistance(5, "AUTO", 1, 5);
  assert.equal(result.quote.total, school.totalMonthly);
  assert.equal(result.quote.platformFee, school.platformFee);
  assert.equal(result.route.dailyDistanceMeters, 10_000);
  assert.equal(result.workingDays, 5);
  assert.equal(result.lastDate, "2026-12-14");
});
test("one-way charges one leg and still uses School vehicle rates and rounding", async () => {
  const result = await calculateCommuteQuote({ ...base, direction: "one-way", vehicleType: "VAN", distanceMeters: 1 }, route, now);
  assert.equal(result.route.dailyDistanceMeters, 5000);
  assert.equal(result.quote.ratePerKm, 18);
  assert.equal(result.quote.total, quoteForDistance(2.5, "VAN", 1, 5).totalMonthly);
});
test("monthly period counts selected weekdays and clamps end-of-month dates", () => {
  assert.deepEqual(commuteServiceDays(startDate, "monthly", ["Tue", "Thu", "Sat"], now),
    { workingDays: 14, startDate, lastDate: "2027-01-07" });
  assert.deepEqual(commuteServiceDays("2027-01-31", "monthly", ["Sun"], now),
    { workingDays: 4, startDate: "2027-01-31", lastDate: "2027-02-27" });
});
test("invalid Tuition weekly, empty schedules and invalid pins never call maps", async () => {
  let calls = 0;
  const read = () => { calls++; throw new Error("should not run"); };
  await assert.rejects(calculateCommuteQuote({ ...base, mode: "tuition" }, read, now), /monthly only/);
  await assert.rejects(calculateCommuteQuote({ ...base, days: [] }, read, now), /ride day/);
  await assert.rejects(calculateCommuteQuote({ ...base, pickupCoordinates: { lat: null, lng: 78 } }, read, now), /map/);
  assert.equal(calls, 0);
});
test("valid monthly Tuition uses the same fare and does not add a child surcharge", async () => {
  const result = await calculateCommuteQuote({ ...base, mode: "tuition", period: "monthly" }, route, now);
  assert.equal(result.quote.total, quoteForDistance(5, "AUTO", 1, result.workingDays).totalMonthly);
  assert.equal(result.quote.additionalChildCharge, undefined);
  assert.equal(result.quote.childCount, undefined);
});
