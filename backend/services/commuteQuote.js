import { quoteSingleRiderForDistance } from "./bookingPricing.js";

const DAY_MS = 86400000;
const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export class CommuteQuoteInputError extends Error {}

function invalid(message) { throw new CommuteQuoteInputError(message); }

function dateOnlyInIndia(now) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const part = (type) => Number(parts.find((entry) => entry.type === type).value);
  return Date.UTC(part("year"), part("month") - 1, part("day"));
}

function point(value) {
  if (!Number.isFinite(value?.lat) || !Number.isFinite(value?.lng) || Math.abs(value.lat) > 90 || Math.abs(value.lng) > 180) {
    invalid("Confirm your pickup and destination on the map.");
  }
  return { lat: value.lat, lng: value.lng };
}

export function commuteServiceDays(startDate, period, days, now = new Date()) {
  if (typeof startDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) invalid("Choose a valid start date.");
  const parsed = new Date(startDate + "T00:00:00Z");
  const start = parsed.getTime();
  const today = dateOnlyInIndia(now);
  if (!Number.isFinite(start) || parsed.toISOString().slice(0, 10) !== startDate || start < today || start > today + 366 * DAY_MS) {
    invalid("Choose a start date from today through the next year.");
  }
  if (period !== "weekly" && period !== "monthly") invalid("Choose a valid booking period.");
  if (!Array.isArray(days) || days.length < 1 || days.length > 7 || days.some((d) => !weekdayNames.includes(d)) || new Set(days).size !== days.length) {
    invalid("Choose at least one valid ride day.");
  }
  const y = parsed.getUTCFullYear();
  const m = parsed.getUTCMonth();
  const d = parsed.getUTCDate();
  const end = period === "weekly" ? start + 7 * DAY_MS : Date.UTC(y, m + 1, Math.min(d, new Date(Date.UTC(y, m + 2, 0)).getUTCDate()));
  const selected = new Set(days);
  let workingDays = 0;
  for (let day = start; day < end; day += DAY_MS) {
    if (selected.has(weekdayNames[new Date(day).getUTCDay()])) workingDays += 1;
  }
  return { workingDays, startDate, lastDate: new Date(end - DAY_MS).toISOString().slice(0, 10) };
}

export async function calculateCommuteQuote(input, getRoute, now = new Date()) {
  const { mode, period, direction, vehicleType, startDate, days } = input || {};
  if (!["office", "tuition"].includes(mode)) invalid("Select Office or Tuition.");
  if (mode === "tuition" && period !== "monthly") invalid("Tuition is monthly only.");
  if (!["one-way", "return"].includes(direction)) invalid("Choose one-way or return.");
  if (!["AUTO", "VAN"].includes(vehicleType)) invalid("Choose Auto or Van.");
  const schedule = commuteServiceDays(startDate, period, days, now);
  const pickup = point(input.pickupCoordinates);
  const dropoff = point(input.dropoffCoordinates);
  const route = await getRoute(pickup, dropoff);
  const legs = direction === "return" ? 2 : 1;
  const pricing = quoteSingleRiderForDistance(route.distanceMeters / 1000, vehicleType, schedule.workingDays, legs);
  const { totalMonthly, childCount: _childCount, additionalChildCharge: _additionalChildCharge, ...quote } = pricing;
  return {
    mode, period, direction, ...schedule,
    route: { distanceMeters: route.distanceMeters, dailyDistanceMeters: route.distanceMeters * legs },
    quote: { ...quote, total: totalMonthly },
  };
}
