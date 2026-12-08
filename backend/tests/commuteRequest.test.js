import test from "node:test";
import assert from "node:assert/strict";
import { submitCommuteRequest } from "../services/commuteRequest.js";
import { calculateCommuteQuote } from "../services/commuteQuote.js";

const NOW = new Date("2026-12-08T00:00:00Z");
const request = {
  mode: "tuition", period: "monthly", rider: "child", childId: "a".repeat(24), direction: "return", vehicleType: "AUTO",
  days: ["Wed", "Mon"], startDate: "2026-12-10", pickup: "Fixture A", destination: "Fixture B",
  pickupCoordinates: { lat: 17.3, lng: 78.39 }, dropoffCoordinates: { lat: 17.31, lng: 78.41 },
  pickupTime: "07:50", returnTime: "16:00",
};
const getRoute = async () => ({ distanceMeters: 5000 });
async function withFare(input) {
  const estimate = await calculateCommuteQuote(input, getRoute, NOW);
  return { ...input, reviewedTotalPaise: Math.round(estimate.quote.total * 100) };
}
function fixture() {
  const records = new Map();
  const hooks = {
    now: NOW, getRoute, findChild: async (id, parent) => parent === "owner" ? { _id: id } : null,
    findRequest: async (id, parent) => records.get(id)?.parentId === parent ? records.get(id) : null,
    persist: async (document) => {
      records.set(document._id, document);
      return { request: document, created: true };
    },
  };
  return { records, hooks };
}

test("saves a pending Tuition request with the backend fare and no school or payment data", async () => {
  const { hooks } = fixture();
  const result = await submitCommuteRequest(await withFare(request), "owner", hooks);
  assert.equal(result.request.requestType, "commute");
  assert.equal(result.request.status, "Pending");
  assert.equal(result.request.commute.distanceMeters, 10000);
  assert.deepEqual(result.request.commute.days, ["Mon", "Wed"]);
  assert.equal(result.request.bookingId, undefined);
  assert.equal(result.request.paymentId, undefined);
});

test("identical retries reuse the saved request without another map call", async () => {
  const { hooks, records } = fixture();
  const input = await withFare(request);
  const first = await submitCommuteRequest(input, "owner", hooks);
  const retry = await submitCommuteRequest({ ...input, days: ["Mon", "Wed"] }, "owner", { ...hooks, getRoute: () => assert.fail("unneeded Maps call") });
  assert.equal(retry.created, false);
  assert.equal(retry.request._id, first.request._id);
  assert.equal(records.size, 1);
});

test("Office weekly and named riders, and Tuition new-child details, use the same queue", async () => {
  const { hooks } = fixture();
  const office = await withFare({ ...request, mode: "office", period: "weekly", rider: "other", riderName: "Test Rider", riderPhone: "98765 43210", direction: "one-way" });
  const child = await withFare({ ...request, rider: "new-child", riderName: "Test Child", guardianPhone: "98765 43210" });
  const a = await submitCommuteRequest(office, "owner", hooks);
  const b = await submitCommuteRequest(child, "owner", hooks);
  assert.equal(a.request.commute.mode, "office");
  assert.equal(a.request.commute.riderPhone, "+919876543210");
  assert.equal(b.request.commute.riderPhone, undefined);
  assert.equal(a.request.commute.returnTime, null);
  assert.equal(b.request.commute.riderName, "Test Child");
  assert.equal(b.request.commute.riderAge, undefined);
  assert.equal(b.request.commute.guardianPhone, "+919876543210");
  assert.equal(a.request.commute.guardianPhone, undefined);
  const legacy = await submitCommuteRequest({ ...child, guardianPhone: undefined, riderAge: 8 }, "owner", hooks);
  assert.equal(legacy.request.commute.riderAge, 8);
  assert.equal(legacy.request.commute.guardianPhone, undefined);
  assert.equal(b.request.childId, null);
});

test("rejects foreign children, invalid contacts and mismatched fares without writing", async () => {
  const { hooks, records } = fixture();
  const input = await withFare(request);
  await assert.rejects(submitCommuteRequest({ ...input, rider: "child", childId: "a".repeat(24) }, "other-owner", hooks), { status: 404 });
  await assert.rejects(submitCommuteRequest({ ...input, rider: "new-child", riderName: "Test Child", riderAge: 18 }, "owner", hooks), { status: 400 });
  await assert.rejects(submitCommuteRequest({ ...input, reviewedTotalPaise: 1 }, "owner", hooks), (error) => error.status === 409 && error.data.quote.total > 1);
  await assert.rejects(submitCommuteRequest({ ...input, rider: "me" }, "owner", hooks), { status: 400 });
  const office = await withFare({ ...request, mode: "office", period: "weekly", rider: "other", riderName: "Test Rider" });
  await assert.rejects(submitCommuteRequest({ ...office, riderPhone: "123" }, "owner", hooks), { status: 400 });
  await assert.rejects(submitCommuteRequest(office, "owner", hooks), { status: 400 });
  await assert.rejects(submitCommuteRequest({ ...input, rider: "new-child", riderName: "Test Child" }, "owner", hooks), { status: 400 });
  await assert.rejects(submitCommuteRequest({ ...input, rider: "new-child", riderName: "Test Child", guardianPhone: "123", riderAge: 8 }, "owner", hooks), { status: 400 });
  assert.equal(records.size, 0);
});
