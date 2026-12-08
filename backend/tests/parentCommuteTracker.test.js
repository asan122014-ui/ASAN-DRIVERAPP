import test from "node:test";
import assert from "node:assert/strict";
import { listParentCommuteRequests } from "../services/parentCommuteTracker.js";

test("lists only the signed-in parent's selected ride type and exposes minimal ride details", async () => {
  for (const mode of ["office", "tuition"]) {
    const model = { find(filter) {
      assert.deepEqual(filter, { parentId: "signed-in-parent", requestType: "commute", "commute.mode": mode });
      return { select(fields) {
        assert.equal(fields, "_id status commute.startDate commute.lastDate commute.period commute.vehicleType");
        return { sort(order) {
          assert.deepEqual(order, { createdAt: -1, _id: -1 });
          return { limit(count) {
            assert.equal(count, 50);
            return { lean: async () => [
              { _id: "test-pending", status: "Pending", commute: { period: "monthly", vehicleType: "AUTO", startDate: "2026-12-10", lastDate: "2027-01-09", guardianPhone: "not exposed" } },
              { _id: "test-matched", status: "Assigned", commute: { period: "monthly" }, assignedDriverId: "not exposed" },
            ] };
          } };
        } };
      } };
    } };
    const items = await listParentCommuteRequests(model, "signed-in-parent", mode);
    assert.deepEqual(items[0], { id: "test-pending", status: "Pending", period: "monthly", vehicleType: "AUTO", startDate: "2026-12-10", lastDate: "2027-01-09" });
    assert.equal(items[1].status, "Assigned");
    assert.ok(!Object.hasOwn(items[1], "assignedDriverId"));
  }
});

test("invalid mode and missing parent do not query requests", async () => {
  const model = { find: () => assert.fail("should not query") };
  for (const [parentId, mode] of [[null, "office"], ["parent", "school"], ["parent", ["office", "tuition"]], ["parent", { $ne: "office" }]]) {
    assert.equal(await listParentCommuteRequests(model, parentId, mode), null);
  }
});
