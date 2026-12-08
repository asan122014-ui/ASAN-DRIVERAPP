import test from "node:test";
import assert from "node:assert/strict";
import { listParentCommuteRequests, deletePendingCommuteRequest } from "../services/parentCommuteTracker.js";

test("lists only the signed-in parent's selected ride type and exposes minimal ride details", async () => {
  for (const mode of ["office", "tuition"]) {
    const model = { find(filter) {
      assert.deepEqual(filter, { parentId: "signed-in-parent", requestType: "commute", "commute.mode": mode });
      return { select(fields) {
        assert.equal(fields, "_id status createdAt commute.startDate commute.lastDate commute.period commute.vehicleType");
        return { sort(order) {
          assert.deepEqual(order, { createdAt: -1, _id: -1 });
          return { limit(count) {
            assert.equal(count, 50);
            return { lean: async () => [
              { _id: "test-pending", status: "Pending", createdAt: new Date("2026-12-08T09:42:00.000Z"), commute: { period: "monthly", vehicleType: "AUTO", startDate: "2026-12-10", lastDate: "2027-01-09", guardianPhone: "not exposed" } },
              { _id: "test-matched", status: "Assigned", commute: { period: "monthly" }, assignedDriverId: "not exposed" },
            ] };
          } };
        } };
      } };
    } };
    const items = await listParentCommuteRequests(model, "signed-in-parent", mode);
    assert.deepEqual(items[0], { id: "test-pending", status: "Pending", cancelVersion: "2026-12-08T09:42:00.000Z", period: "monthly", vehicleType: "AUTO", startDate: "2026-12-10", lastDate: "2027-01-09" });
    assert.equal(items[1].status, "Assigned");
    assert.equal(items[1].cancelVersion, null);
    assert.ok(!Object.hasOwn(items[1], "assignedDriverId"));
  }
});

test("invalid mode and missing parent do not query requests", async () => {
  const model = { find: () => assert.fail("should not query") };
  for (const [parentId, mode] of [[null, "office"], ["parent", "school"], ["parent", ["office", "tuition"]], ["parent", { $ne: "office" }]]) {
    assert.equal(await listParentCommuteRequests(model, parentId, mode), null);
  }
});

test("deletes only one owned pending request at the exact revision", async () => {
  const id = "a".repeat(24), version = "2026-12-08T09:42:00.000Z";
  const model = { deleteOne: async (filter) => {
    assert.deepEqual(filter, {
      _id: id, parentId: "signed-in-parent", requestType: "commute", status: "Pending",
      "commute.mode": { $in: ["office", "tuition"] }, createdAt: new Date(version),
    });
    return { deletedCount: 1 };
  } };
  assert.equal(await deletePendingCommuteRequest(model, "signed-in-parent", id, version), true);
  assert.equal(await deletePendingCommuteRequest({ deleteOne: async () => ({ deletedCount: 0 }) }, "signed-in-parent", id, version), false);
});

test("invalid cancellation IDs, versions and owner never reach the database", async () => {
  const model = { deleteOne: () => assert.fail("should not delete") };
  const id = "a".repeat(24), version = "2026-12-08T09:42:00.000Z";
  for (const args of [
    [null, id, version],
    ["parent", "wrong", version],
    ["parent", id, ["wrong", version]],
    ["parent", id, "2026-02-31T09:42:00.000Z"],
  ]) assert.equal(await deletePendingCommuteRequest(model, ...args), null);
});
