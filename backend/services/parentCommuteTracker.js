export async function listParentCommuteRequests(model, parentId, mode) {
  if (!parentId || (mode !== "office" && mode !== "tuition")) {
    return null;
  }

  const requests = await model.find({ parentId, requestType: "commute", "commute.mode": mode })
    .select("_id status createdAt commute.startDate commute.lastDate commute.period commute.vehicleType")
    .sort({ createdAt: -1, _id: -1 })
    .limit(50)
    .lean();

  return requests.map(({ _id, status, createdAt, commute }) => ({
    id: String(_id),
    status,
    cancelVersion: status === "Pending" && createdAt instanceof Date && Number.isFinite(+createdAt) ? createdAt.toISOString() : null,
    period: commute?.period,
    vehicleType: commute?.vehicleType,
    startDate: commute?.startDate,
    lastDate: commute?.lastDate,
  }));
}

export async function deletePendingCommuteRequest(model, parentId, requestId, version) {
  if (!parentId || typeof requestId !== "string" || !/^[a-f0-9]{24}$/i.test(requestId) ||
      typeof version !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(version)) return null;

  const createdAt = new Date(version);
  if (!Number.isFinite(+createdAt) || createdAt.toISOString() !== version) return null;
  // Match the owner, pending state and original request version in the delete itself.
  // An assignment or a replacement request must never be deleted by an old screen.
  const result = await model.deleteOne({
    _id: requestId,
    parentId,
    requestType: "commute",
    status: "Pending",
    "commute.mode": { $in: ["office", "tuition"] },
    createdAt,
  });
  return result.deletedCount === 1;
}
