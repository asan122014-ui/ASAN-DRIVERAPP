export async function listParentCommuteRequests(model, parentId, mode) {
  if (!parentId || (mode !== "office" && mode !== "tuition")) {
    return null;
  }

  const requests = await model.find({ parentId, requestType: "commute", "commute.mode": mode })
    .select("_id status commute.startDate commute.lastDate commute.period commute.vehicleType")
    .sort({ createdAt: -1, _id: -1 })
    .limit(50)
    .lean();

  return requests.map(({ _id, status, commute }) => ({
    id: String(_id),
    status,
    period: commute?.period,
    vehicleType: commute?.vehicleType,
    startDate: commute?.startDate,
    lastDate: commute?.lastDate,
  }));
}
