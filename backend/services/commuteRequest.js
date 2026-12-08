import { createHash } from "node:crypto";
import { calculateCommuteQuote } from "./commuteQuote.js";

export class CommuteRequestError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

function normalizeRiderPhone(input) {
  if (typeof input !== "string" || input.length > 32) return "";
  const compact = input.trim().replace(/[ ()\u00A0\u202F-]/g, "");
  if (/^[1-9]\d{9}$/.test(compact)) return "+91" + compact;
  if (/^91[1-9]\d{9}$/.test(compact)) return "+" + compact;
  if (/^0[1-9]\d{9}$/.test(compact)) return "+91" + compact.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(compact) ? compact : "";
}

const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const isTime = (value) => typeof value === "string" && timePattern.test(value);
const week = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const address = (value) => {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result || result.length > 500 || /[\r\n]/.test(result)) throw new CommuteRequestError(400, "Confirm both addresses on the map.");
  return result;
};

export async function submitCommuteRequest(input, parentId, { findChild, findRequest, getRoute, persist, now = new Date() }) {
  const body = input || {};
  const riders = body.mode === "tuition" ? ["child", "new-child"] : body.mode === "office" ? ["me", "other"] : [];
  if (!riders.includes(body.rider)) throw new CommuteRequestError(400, "Choose a valid ride and rider.");
  const riderName = ["new-child", "other"].includes(body.rider) && typeof body.riderName === "string" ? body.riderName.trim() : "";
  if (["new-child", "other"].includes(body.rider) && (!riderName || riderName.length > 100 || /[\r\n]/.test(riderName))) {
    throw new CommuteRequestError(400, "Enter a valid rider name.");
  }
  const riderPhone = body.rider === "other" ? normalizeRiderPhone(body.riderPhone) : "";
  if (body.rider === "other" && !riderPhone) throw new CommuteRequestError(400, "Enter a valid rider phone number.");
  const newChild = body.rider === "new-child";
  const guardianPhone = newChild ? normalizeRiderPhone(body.guardianPhone) : "";
  // Keep old Parent builds working, but never fall back when a contact was supplied.
  const riderAge = newChild && !guardianPhone && body.guardianPhone === undefined ? body.riderAge : null;
  if (newChild && !guardianPhone && (!Number.isInteger(riderAge) || riderAge < 1 || riderAge > 17)) {
    throw new CommuteRequestError(400, "Enter a valid parent or guardian contact number.");
  }
  if (body.rider === "child" && (typeof body.childId !== "string" || !/^[a-f0-9]{24}$/i.test(body.childId))) {
    throw new CommuteRequestError(400, "Choose a saved child.");
  }
  if (!isTime(body.pickupTime) || (body.direction === "return" && !isTime(body.returnTime))) {
    throw new CommuteRequestError(400, "Choose valid pickup and return times.");
  }
  const child = body.rider === "child" ? await findChild(body.childId, parentId) : null;
  if (body.rider === "child" && !child) throw new CommuteRequestError(404, "Choose a saved child from your account.");
  const pickup = address(body.pickup);
  const destination = address(body.destination);
  if (!Number.isSafeInteger(body.reviewedTotalPaise) || body.reviewedTotalPaise <= 0) {
    throw new CommuteRequestError(400, "Review the fare before requesting a ride.");
  }
  const days = Array.isArray(body.days) ? week.filter((day) => body.days.includes(day)) : [];
  const intent = {
    mode: body.mode, period: body.period, rider: body.rider, riderName, riderAge, childId: child?._id ? String(child._id) : null, pickup, destination,
    pickupCoordinates: body.pickupCoordinates, dropoffCoordinates: body.dropoffCoordinates,
    startDate: body.startDate, days, direction: body.direction, vehicleType: body.vehicleType,
    pickupTime: body.pickupTime, returnTime: body.direction === "return" ? body.returnTime : null,
  };
  // An identical retry (including after a lost HTTP response) uses the same MongoDB key.
  const points = [intent.pickupCoordinates, intent.dropoffCoordinates].map((point) => [point?.lat, point?.lng]);
  const key = createHash("sha256").update(JSON.stringify([
    intent.mode, String(parentId), intent.rider, intent.childId, ...points, intent.startDate,
    days, intent.period, intent.riderName.toLowerCase(), ...(riderPhone ? [riderPhone] : []), guardianPhone || intent.riderAge, intent.direction, intent.vehicleType, intent.pickupTime, intent.returnTime,
  ])).digest("hex").slice(0, 24);
  const existing = await findRequest(key, parentId);
  if (existing) return { request: existing, created: false };

  const estimate = await calculateCommuteQuote(body, getRoute, now);
  if (Math.round(estimate.quote.total * 100) !== body.reviewedTotalPaise) {
    throw new CommuteRequestError(409, "The fare changed. Review the new estimate before sending.", estimate);
  }
  const details = {
    mode: intent.mode, period: intent.period, rider: intent.rider, riderName, ...(guardianPhone ? { guardianPhone } : { riderAge }), ...(riderPhone ? { riderPhone } : {}), pickup, destination,
    pickupCoordinates: { lat: intent.pickupCoordinates.lat, lng: intent.pickupCoordinates.lng },
    dropoffCoordinates: { lat: intent.dropoffCoordinates.lat, lng: intent.dropoffCoordinates.lng },
    startDate: estimate.startDate, lastDate: estimate.lastDate, days, workingDays: estimate.workingDays,
    direction: intent.direction, vehicleType: intent.vehicleType, pickupTime: intent.pickupTime, returnTime: intent.returnTime,
    distanceMeters: estimate.route.dailyDistanceMeters, estimatedTotal: estimate.quote.total,
  };
  return persist({
    _id: key, parentId, childId: child?._id || null, requestType: "commute", matchingStatus: "Searching",
    status: "Pending", notes: "Commute driver search", commute: details,
  });
}
