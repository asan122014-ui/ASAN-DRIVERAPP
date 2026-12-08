import { listParentCommuteRequests, deletePendingCommuteRequest } from "../services/parentCommuteTracker.js";
import { requireIndividualParent } from '../institute/workflowPolicy.js';
import { removeCancelledBookingChildren } from "../services/cancelledBookingChildren.js";
import { notifyBookingStatus } from "../services/bookingNotifications.js";
import express from "express";
import { submitCommuteRequest, CommuteRequestError } from "../services/commuteRequest.js";
import { rateLimit } from "express-rate-limit";
import { calculateCommuteQuote, CommuteQuoteInputError } from "../services/commuteQuote.js";
import { overlappingBookingChildren } from "../services/bookingChildOverlap.js";
import mongoose from "mongoose";
import Booking from "../models/Booking.js";
import Child from "../models/Child.js";
import Driver from "../models/Driver.js";
import DriverRequest from "../models/DriverRequest.js";
import BookingPayment from "../models/BookingPayment.js";
import verifyParent from "../middleware/verifyParent.js";
import { reconcilePayment } from "../services/bookingPaymentService.js";
import { quoteForDistance, CURRENT_PRICING_VERSION } from "../services/bookingPricing.js";
import { getTrafficRoute } from "../services/googleRouteService.js";
import { isPaidService } from '../services/bookingServiceLifecycle.js';
import { renewBooking } from '../services/renewBooking.js';

const router = express.Router();
const activeStatuses = ["quoted", "awaiting_driver", "driver_searching", "driver_accepted", "awaiting_payment", "active"];
router.post('/mine/:id/renew', verifyParent, requireIndividualParent, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid booking ID.' });
  try {
    const booking = await renewBooking(req.parent, req.params.id);
    req.app.get('io')?.to(String(req.parent._id)).emit('booking_status_updated', { bookingId: String(booking._id), status: booking.status });
    return res.json({ success: true, data: { booking }, message: 'Your previous ride details are ready for payment.' });
  } catch (error) {
    if (!error.status) console.error('BOOKING RENEWAL ERROR', error.message);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Unable to continue this ride. Please retry.' });
  }
});
const coordinates = (value) => ({ lat: Number(value?.lat), lng: Number(value?.lng) });
const validCoordinates = (point) => Number.isFinite(point.lat) && Number.isFinite(point.lng);
const normalizeChildren = (children, child) => {
  const source = Array.isArray(children) && children.length ? children : child ? [child] : [];
  return source.map((item) => ({
    name: String(item?.name || "").trim(),
    age: Number(item?.age),
    gender: String(item?.gender || "").trim(),
    school: String(item?.school || "").trim(),
    grade: String(item?.grade || "").trim(),
    section: String(item?.section || "").trim(),
  }));
};
const validChildren = (children) => children.length > 0 && children.every((child) =>
  child.name && child.name.length <= 100 && Number.isInteger(child.age) && child.age >= 1 && child.age <= 17 && child.school && child.school.length <= 160
) && new Set(children.map((child) => `${child.name.toLocaleLowerCase()}|${child.school.toLocaleLowerCase()}`)).size === children.length;
router.post("/route-estimate", verifyParent, requireIndividualParent, async (req, res) => {
  try {
    const pickup = coordinates(req.body?.pickupCoordinates);
    const dropoff = coordinates(req.body?.dropoffCoordinates);
    const route = await getTrafficRoute(pickup, dropoff);
    return res.status(200).json({ success: true, data: route });
  } catch (error) {
    console.error("BOOKING ROUTE ESTIMATE ERROR", error.message);
    const status = error.code === "INVALID_ROUTE_COORDINATES" ? 400 : 503;
    return res.status(status).json({ success: false, message: status === 400 ? error.message : error.publicMessage || "Accurate driving distance is temporarily unavailable. Please try again shortly." });
  }
});


const commuteQuoteLimit = rateLimit({
  windowMs: 60_000,
  limit: 12,
  keyGenerator: (req) => String(req.parent._id),
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { success: false, message: "Too many fare estimates. Try again in a minute." },
});

router.post("/commute-quote", verifyParent, requireIndividualParent, commuteQuoteLimit, async (req, res) => {
  try {
    const data = await calculateCommuteQuote(req.body, getTrafficRoute);
    return res.json({ success: true, data });
  } catch (error) {
    if (error instanceof CommuteQuoteInputError) return res.status(400).json({ success: false, message: error.message });
    console.error("COMMUTE QUOTE ERROR", error.code || error.name);
    if (error.code === "MAPS_ROUTE_UNAVAILABLE" || error.code === "INVALID_ROUTE_COORDINATES") {
      return res.status(503).json({ success: false, message: "Couldn't calculate the driving route. Check your pins and try again." });
    }
    return res.status(500).json({ success: false, message: "Unable to calculate the fare. Please try again." });
  }
});

const commuteRequestLimit = rateLimit({
  windowMs: 60_000, limit: 6, keyGenerator: (req) => String(req.parent._id),
  standardHeaders: "draft-7", legacyHeaders: false,
  message: { success: false, message: "Too many requests. Try again in a minute." },
});

router.get("/commute-request/availability", verifyParent, requireIndividualParent, (_req, res) =>
  res.json({ success: true, data: { available: true, tuitionGuardianContact: true } })
);

router.get("/commute-requests", verifyParent, requireIndividualParent, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const data = await listParentCommuteRequests(DriverRequest, req.parent._id, req.query.mode);
    if (!data) return res.status(400).json({ success: false, message: "Choose Office or Tuition." });
    return res.json({ success: true, data });
  } catch {
    return res.status(500).json({ success: false, message: "Unable to load your ride requests. Try again." });
  }
});

router.delete("/commute-requests/:id", verifyParent, requireIndividualParent, async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    const removed = await deletePendingCommuteRequest(DriverRequest, req.parent._id, req.params.id, req.query.version);
    if (removed === null) return res.status(400).json({ success: false, message: "Refresh your requests and try again." });
    if (!removed) return res.status(409).json({ success: false, message: "This request is no longer pending or has already been removed." });
    req.app.get("io")?.to("admin").emit("booking_request_cancelled", { requestId: req.params.id });
    return res.json({ success: true, message: "Request cancelled and deleted." });
  } catch {
    return res.status(500).json({ success: false, message: "Unable to confirm cancellation. Refresh your requests and try again." });
  }
});

router.post("/commute-request", verifyParent, requireIndividualParent, commuteRequestLimit, async (req, res) => {
  const parentId = req.parent._id;
  const findRequest = (id, owner) => DriverRequest.findOne({ _id: id, parentId: owner, requestType: "commute" }).select("_id status").lean();
  try {
    const { request, created } = await submitCommuteRequest(req.body, parentId, {
      findChild: (id, owner) => Child.findOne({ _id: id, parentId: owner }).select("_id").lean(),
      findRequest,
      getRoute: getTrafficRoute,
      persist: async (record) => {
        try {
          return { request: await DriverRequest.create(record), created: true };
        } catch (error) {
          if (error.code !== 11000) throw error;
          const existing = await findRequest(record._id, parentId);
          if (!existing) throw error;
          return { request: existing, created: false };
        }
      },
    });
    if (created) {
      req.app.get("io")?.to("admin").emit("driver_request_created", { requestId: String(request._id) });
      await notifyBookingStatus({
        parent: parentId, recipientType: "parent", title: "Ride request sent",
        message: "We’ll let you know when we find a driver.",
        type: "general", notificationKey: "COMMUTE_REQUEST_SUBMITTED", meta: { requestId: String(request._id) },
      }, req.app.get("io"));
    }
    return res.status(created ? 201 : 200).json({ success: true, data: { requestId: String(request._id), status: request.status } });
  } catch (error) {
    if (error instanceof CommuteRequestError) return res.status(error.status).json({ success: false, message: error.message, data: error.data });
    if (error instanceof CommuteQuoteInputError) return res.status(400).json({ success: false, message: error.message });
    console.error("COMMUTE REQUEST ERROR", error.code || error.name);
    const isRouteError = ["MAPS_ROUTE_UNAVAILABLE", "INVALID_ROUTE_COORDINATES"].includes(error.code);
    return res.status(isRouteError ? 503 : 500).json({ success: false, message: isRouteError
      ? "Couldn't verify the driving route. Check your pins and try again."
      : "Couldn't send the ride request. Please try again." });
  }
});

router.post("/quote", verifyParent, requireIndividualParent, async (req, res) => {
  try {
    const { child, children: childInput, route, vehicleType = "AUTO", workingDays = 26 } = req.body || {};
    const normalizedChildren = normalizeChildren(childInput, child);
    if (!validChildren(normalizedChildren) || !route?.pickup?.trim() || !route?.dropoff?.trim() || !route?.pickupTime || !route?.schoolPickupTime || !Number.isFinite(Number(route.distanceKm)) || Number(route.distanceKm) <= 0) {
      return res.status(400).json({ success: false, message: "Complete each child’s name, age and school, plus pickup, drop-off and a valid route distance" });
    }
    const pickupCoordinates = coordinates(route.pickupCoordinates);
    const dropoffCoordinates = coordinates(route.dropoffCoordinates);
    if (!validCoordinates(pickupCoordinates) || !validCoordinates(dropoffCoordinates)) return res.status(400).json({ success: false, message: "Pickup and drop-off map locations are required" });
    const finalRoute = await getTrafficRoute(pickupCoordinates, dropoffCoordinates);
    const pricing = quoteForDistance(finalRoute.distanceKm, vehicleType, normalizedChildren.length, workingDays);
    const pricedChildren = normalizedChildren.map(({ name, age, gender, school, grade, section }) => ({ name, age, gender, school, grade, section }));
    return res.status(200).json({ success: true, data: { child: pricedChildren[0], children: pricedChildren, route: { pickup: route.pickup.trim(), dropoff: route.dropoff.trim(), pickupCoordinates, dropoffCoordinates, pickupTime: route.pickupTime, schoolPickupTime: route.schoolPickupTime, ...finalRoute }, quote: { ...pricing, expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString() } } });
  } catch (error) {
    console.error("BOOKING QUOTE ERROR", error);
    const status = error.code === "INVALID_ROUTE_COORDINATES" ? 400 : error.code === "MAPS_ROUTE_UNAVAILABLE" || error.response ? 503 : 500;
    return res.status(status).json({ success: false, message: status === 503 ? error.publicMessage || "Accurate driving distance is temporarily unavailable. Please try again shortly." : status === 400 ? error.message : "Unable to calculate the price" });
  }
});

router.post("/request", verifyParent, requireIndividualParent, async (req, res) => {
  try {
    const { child, children: childInput, route, quote, driverChoice, requestedDriverId, startDate } = req.body || {};
    const normalizedChildren = normalizeChildren(childInput, child);
    if (!["existing", "new"].includes(driverChoice) || !validChildren(normalizedChildren) || !route?.pickup || !route?.dropoff || !route?.pickupTime || !route?.schoolPickupTime || !quote?.totalMonthly || Number(quote.childCount || 1) !== normalizedChildren.length) return res.status(400).json({ success: false, message: "Complete the child, route, price and driver choice first" });
    if (new Date(quote.expiresAt).getTime() <= Date.now()) return res.status(400).json({ success: false, message: "This quote has expired. Please calculate a new quote" });
    const verifiedQuote = quoteForDistance(route.distanceKm, quote.vehicleType, normalizedChildren.length, quote.workingDays || 26);
    if (quote.pricingVersion !== CURRENT_PRICING_VERSION || Math.round(Number(quote.totalMonthly) * 100) !== Math.round(verifiedQuote.totalMonthly * 100)) return res.status(409).json({ success: false, message: 'Pricing has changed. Please calculate your monthly price again.' });
    Object.assign(quote, verifiedQuote);
    let normalizedDriverId = "";
    if (driverChoice === "existing") {
      normalizedDriverId = String(requestedDriverId || "").trim().toUpperCase();
      const driver = await Driver.findOne({ driverId: normalizedDriverId, accountSource: { $ne: "institute" } }).select("driverId status");
      if (!driver || driver.status !== "approved") return res.status(404).json({ success: false, message: "Approved driver not found for that ASAN ID" });
      const existingBookings = await Booking.find({ parentId: req.parent._id, $or: [{ requestedDriverId: normalizedDriverId }, { assignedDriverId: normalizedDriverId }], status: { $in: activeStatuses } }).select("child children").lean();
      const overlapping = overlappingBookingChildren(normalizedChildren, existingBookings);
      if (overlapping.length) return res.status(409).json({ success: false, message: `An ongoing booking with ASAN ID ${normalizedDriverId} already includes: ${overlapping.map((item) => item.name).join(", ")}. Remove those children from this request to book for other children.` });
      const knownDriverIds = [...new Set([...(req.parent.driverIds || []), req.parent.driverId, normalizedDriverId].map((value) => String(value || "").trim().toUpperCase()).filter(Boolean))];
      req.parent.driverIds = knownDriverIds;
      req.parent.driverId = req.parent.driverId || normalizedDriverId;
      await req.parent.save();
    }
    const childRecords = await Promise.all(normalizedChildren.map(async (item) => {
      let record = await Child.findOne({ parentId: req.parent._id, name: item.name, age: item.age, school: item.school });
      const childDetails = { name: item.name, age: item.age, gender: item.gender, school: item.school, grade: item.grade, section: item.section, pickupTime: route.pickupTime, eveningPickup: route.schoolPickupTime, pickupLocation: route.pickup.trim(), dropoffLocation: route.dropoff.trim(), location: route.pickupCoordinates, dropLocationCoords: route.dropoffCoordinates, routeDistance: Number(route.distanceKm), estimatedDuration: Number(route.durationMinutes) || 0 };
      if (record) record = await Child.findOneAndUpdate({ _id: record._id, parentId: req.parent._id }, { $set: childDetails }, { new: true });
      else record = await Child.create({ parentId: req.parent._id, ...childDetails });
      return record;
    }));
    const bookingChildren = normalizedChildren.map(({ name, age, gender, school, grade, section }) => ({ name, age, gender, school, grade, section }));
    const primaryChild = bookingChildren[0];
    const booking = await Booking.create({ parentId: req.parent._id, childId: childRecords[0]._id, childIds: childRecords.map((record) => record._id), child: primaryChild, children: bookingChildren, route, quote, driverChoice, requestedDriverId: normalizedDriverId, startDate: startDate ? new Date(startDate) : null, status: driverChoice === "existing" ? "awaiting_driver" : "driver_searching" });
    const childNames = bookingChildren.map((item) => item.name).join(", ");
    const request = await DriverRequest.create({ parentId: req.parent._id, childId: childRecords[0]._id, bookingId: booking._id, requestType: driverChoice === "existing" ? "existing_driver" : "new_driver", requestedDriverId: normalizedDriverId, status: "Pending", matchingStatus: "Searching", notes: `Booking ${booking._id} · ${bookingChildren.length} ${bookingChildren.length === 1 ? "child" : "children"} (${childNames}) · Monthly price ₹${quote.totalMonthly}` });
    booking.driverRequestId = request._id;
    await booking.save();
    const { dispatchNextOfferBatch } = await import("../services/bookingMatchingService.js");
    const dispatch = driverChoice === "existing"
      ? await dispatchNextOfferBatch({ requestId: request._id, io: req.app.get("io") })
      : { request, offersSent: 0 };
    req.app.get("io")?.to("admin").emit("driver_request_created", { requestId: String(request._id) });
    const latestBooking = await Booking.findById(booking._id);
    const requestSentToDriver = driverChoice === "existing" && dispatch.offersSent > 0 && dispatch.request?.matchingStatus === "Offered";
    const message = driverChoice === "existing"
      ? requestSentToDriver
        ? `Ride request sent to ASAN ID ${normalizedDriverId}. Waiting for the driver to respond.`
        : dispatch.request?.rejectionReason || `The request could not be sent to ASAN ID ${normalizedDriverId}. Please contact the institute.`
      : "Your request is in the institute review queue";
    return res.status(201).json({ success: true, message, data: { booking: latestBooking, request: dispatch.request, targetDriverId: normalizedDriverId || null, offerSent: driverChoice === "existing" ? requestSentToDriver : dispatch.offersSent > 0 } });
  } catch (error) { console.error("BOOKING REQUEST ERROR", error); return res.status(500).json({ success: false, message: "Unable to create the booking request" }); }
});

router.get("/mine", verifyParent, requireIndividualParent, async (req, res) => {
  try { const bookings = await Booking.find({ parentId: req.parent._id }).populate("childId", "name school grade").populate("driverRequestId", "status matchingStatus assignedDriverId rejectionReason offerExpiresAt").populate("paymentId", "amount currency status paymentId paidAt provider").sort({ createdAt: -1 }); return res.json({ success: true, data: bookings }); }
  catch (error) { return res.status(500).json({ success: false, message: "Unable to load bookings" }); }
});

router.put('/mine/:id/renewal-choice', verifyParent, requireIndividualParent, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id) || !['end', 'continue', 'undecided'].includes(req.body?.choice)) return res.status(400).json({ success: false, message: 'Choose a valid monthly ride option.' });
    const booking = await Booking.findOne({ _id: req.params.id, parentId: req.parent._id });
    if (!booking) return res.status(404).json({ success: false, message: 'Booking not found.' });
    if (!['active', 'expired'].includes(booking.status) || !isPaidService(booking)) return res.status(409).json({ success: false, message: 'This option is available for a confirmed monthly service.' });
    const updated = await Booking.findOneAndUpdate({ _id: booking._id, parentId: req.parent._id, status: { $in: ['active', 'expired'] } }, { $set: { renewalDecision: req.body.choice, renewalDecidedAt: new Date() } }, { new: true });
    if (!updated) return res.status(409).json({ success: false, message: 'Booking changed. Refresh and try again.' });
    const message = req.body.choice === 'end' ? 'Your ride will not renew. The paid service remains valid until its end date, and your payment history is kept.' : req.body.choice === 'continue' ? 'Your preference is saved. Review the next booking and payment when the current service ends. No automatic payment is enabled.' : 'Your choice was cleared. No automatic renewal or payment is enabled.';
    if (booking.renewalDecision !== req.body.choice) await notifyBookingStatus({ parent: req.parent._id, recipientType: 'parent', title: 'Monthly ride preference saved', message, type: 'general', notificationKey: 'BOOKING_RENEWAL_CHOICE', meta: { bookingId: String(booking._id) } }, req.app.get('io'));
    req.app.get('io')?.to(String(req.parent._id)).emit('booking_status_updated', { bookingId: String(booking._id), status: updated.status });
    return res.json({ success: true, message, data: updated });
  } catch { return res.status(500).json({ success: false, message: 'Unable to save your choice. Please retry.' }); }
});

router.put("/mine/:id/cancel", verifyParent, requireIndividualParent, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Invalid booking ID" });
    const cancellableStatuses = ["awaiting_driver", "driver_searching", "awaiting_payment"];
    const booking = await Booking.findOne({ _id: req.params.id, parentId: req.parent._id });
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    if (booking.status === "cancelled") {
      const removedChildIds = await removeCancelledBookingChildren(booking);
      return res.json({ success: true, message: "Booking is already cancelled", data: booking, removedChildIds });
    }
    if (!cancellableStatuses.includes(booking.status)) return res.status(409).json({ success: false, message: "This booking can no longer be cancelled from the dashboard" });

    const payment = booking.status === "awaiting_payment" ? await BookingPayment.findOne({ bookingId: booking._id, parentId: req.parent._id }) : null;
    const terminalPaymentStatuses = new Set(["PAID", "FAILED", "EXPIRED", "TERMINATED", "CANCELLED", "REFUNDING", "REFUNDED", "REFUND_FAILED"]);
    if (payment?.status === "PAID") return res.status(409).json({ success: false, message: "This booking has already been paid and cannot be cancelled." });
    if (payment?.orderId.startsWith("order_") && !terminalPaymentStatuses.has(payment.status)) {
      const paymentStatus = await reconcilePayment(payment, req.app.get("io"));
      if (paymentStatus.paid) return res.status(409).json({ success: false, message: "Payment was completed and the ride service is active, so this booking can no longer be cancelled." });
    }
    const currentBooking = await Booking.findOne({ _id: booking._id, parentId: req.parent._id });
    if (currentBooking?.status !== booking.status) return res.status(409).json({ success: false, message: "The booking status changed. Refresh and try again." });

    const openRequest = booking.driverRequestId
      ? await DriverRequest.findOne({ _id: booking.driverRequestId, parentId: req.parent._id, status: booking.status === "awaiting_payment" ? "Assigned" : "Pending" }).select("currentOfferDriverIds assignedDriverId")
      : null;
    if (!openRequest) return res.status(409).json({ success: false, message: "The driver request status changed. Refresh the booking status." });
    const offeredDriverIds = [...(openRequest.currentOfferDriverIds || [])];
    if (openRequest.assignedDriverId) offeredDriverIds.push(openRequest.assignedDriverId);
    const requestFilter = { _id: booking.driverRequestId, parentId: req.parent._id, status: booking.status === "awaiting_payment" ? "Assigned" : "Pending" };
    const requestUpdate = { $set: { status: "Cancelled", matchingStatus: "Exhausted", currentOfferDriverIds: [], offerExpiresAt: null, respondedAt: new Date(), rejectionReason: "Cancelled by parent" } };
    let cancelledBooking;
    let cancelledRequest;
    if (booking.status === "awaiting_payment") {
      // Claim cancellation on the booking first so a concurrent payment reconciliation
      // either wins and activates the service, or sees a cancelled booking and refunds.
      cancelledBooking = await Booking.findOneAndUpdate(
        { _id: booking._id, parentId: req.parent._id, status: "awaiting_payment" },
        { $set: { status: "cancelled" } },
        { new: true }
      );
      if (!cancelledBooking) return res.status(409).json({ success: false, message: "The booking status changed. Refresh and try again." });
      cancelledRequest = await DriverRequest.findOneAndUpdate(requestFilter, requestUpdate, { new: true });
      if (!cancelledRequest) console.error("CANCEL BOOKING: assigned driver request was already changed", String(booking.driverRequestId));
    } else {
      // A driver can accept only while this request is Pending. Claiming the request
      // first makes acceptance and cancellation mutually exclusive without a DB transaction.
      cancelledRequest = await DriverRequest.findOneAndUpdate(requestFilter, requestUpdate, { new: true });
      if (!cancelledRequest) return res.status(409).json({ success: false, message: "A driver has already responded to this request. Refresh the booking status." });
      cancelledBooking = await Booking.findOneAndUpdate(
        { _id: booking._id, parentId: req.parent._id, status: booking.status },
        { $set: { status: "cancelled" } },
        { new: true }
      );
      if (!cancelledBooking) return res.status(409).json({ success: false, message: "The booking status changed. Refresh and try again." });
    }
    if (payment) await BookingPayment.updateOne({ _id: payment._id, status: { $ne: "PAID" } }, { $set: { status: "CANCELLED" } });

    const removedChildIds = await removeCancelledBookingChildren(cancelledBooking);
    const io = req.app.get("io");
    for (const driverId of new Set(offeredDriverIds)) {
      await notifyBookingStatus({ driver: driverId, recipientType: "driver", title: "Booking cancelled by parent", message: "The parent cancelled this ride booking. This request is no longer active.", type: "general", notificationKey: "BOOKING_CANCELLED", meta: { bookingId: String(booking._id), requestId: String(booking.driverRequestId) } }, io);
      io?.to(String(driverId)).emit("booking_request_cancelled", { requestId: String(cancelledRequest?._id || booking.driverRequestId), bookingId: String(booking._id) });
    }
    await notifyBookingStatus({ parent: req.parent._id, recipientType: "parent", title: "Booking cancelled", message: "Your ride booking has been cancelled.", type: "general", notificationKey: "BOOKING_CANCELLED", meta: { bookingId: String(booking._id) } }, io);
    io?.to(String(req.parent._id)).emit("booking_status_updated", { bookingId: String(cancelledBooking._id), status: cancelledBooking.status });
    io?.to("admin").emit("booking_status_updated", { bookingId: String(cancelledBooking._id), status: cancelledBooking.status });
    return res.json({ success: true, message: payment ? "Booking cancelled. If a payment was completed at the same time, it will be refunded automatically." : "Booking request cancelled", data: cancelledBooking, removedChildIds });
  } catch (error) {
    console.error("CANCEL BOOKING ERROR", error);
    const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
    const message = status < 500 ? error.message : "Unable to cancel this booking request. Please retry.";
    return res.status(status).json({ success: false, message });
  }
});

router.put("/mine/:id/retry-search", verifyParent, requireIndividualParent, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(400).json({ success: false, message: "Invalid booking ID" });
    const booking = await Booking.findOne({ _id: req.params.id, parentId: req.parent._id });
    if (!booking || booking.status !== "awaiting_driver" || booking.driverChoice !== "existing") return res.status(404).json({ success: false, message: "No eligible existing-driver request was found" });
    const request = await DriverRequest.findOne({ _id: booking.driverRequestId, parentId: req.parent._id, status: "Pending", matchingStatus: "Exhausted" });
    if (!request) return res.status(409).json({ success: false, message: "This request cannot be changed to driver search" });
    request.requestType = "new_driver";
    request.requestedDriverId = "";
    request.matchingStatus = "Searching";
    request.offeredDriverIds = [];
    request.currentOfferDriverIds = [];
    request.rejectedDriverIds = [];
    request.offerExpiresAt = null;
    request.rejectionReason = "";
    await request.save();
    booking.driverChoice = "new";
    booking.requestedDriverId = "";
    booking.status = "driver_searching";
    await booking.save();

    req.app.get("io")?.to("admin").emit("driver_request_created", { requestId: String(request._id) });
    const refreshedBooking = await Booking.findById(booking._id).populate("driverRequestId", "status matchingStatus rejectionReason");
    return res.json({ success: true, message: "Your request is with the institute. An administrator will select a driver.", data: refreshedBooking });
  } catch (error) {
    console.error("RETRY DRIVER SEARCH ERROR", error);
    return res.status(500).json({ success: false, message: "Unable to request an admin-assigned driver" });
  }
});

export default router;
