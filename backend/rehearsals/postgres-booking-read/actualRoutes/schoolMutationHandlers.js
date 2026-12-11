// Isolated copy of the School create/cancel handlers pinned to the application revision.
// Only dependency injection and the staging duplicate-admission hook differ.
import mongoose from 'mongoose';
import { requireIndividualParent } from '../../../institute/workflowPolicy.js';
import { quoteForDistance, CURRENT_PRICING_VERSION } from '../../../services/bookingPricing.js';
import { overlappingBookingChildren } from '../../../services/bookingChildOverlap.js';

const activeStatuses = ["quoted", "awaiting_driver", "driver_searching", "driver_accepted", "awaiting_payment", "active"];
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

export function registerSchoolBookingQa(router, { verifyParent, Booking, Child, Driver, DriverRequest, BookingPayment,
    removeCancelledBookingChildren, dispatchNextOfferBatch, reconcilePayment, notifyBookingStatus,
    admission=async()=>null, atomic=(_mode,handler)=>handler }) {
  async function create(req, res) {
    try {
      const { child, children: childInput, route, quote, driverChoice, requestedDriverId, startDate } = req.body || {};
      const normalizedChildren = normalizeChildren(childInput, child);
      if (!["existing", "new"].includes(driverChoice) || !validChildren(normalizedChildren) || !route?.pickup || !route?.dropoff || !route?.pickupTime || !route?.schoolPickupTime || !quote?.totalMonthly || Number(quote.childCount || 1) !== normalizedChildren.length) return res.status(400).json({ success: false, message: "Complete the child, route, price and driver choice first" });
      if (new Date(quote.expiresAt).getTime() <= Date.now()) return res.status(400).json({ success: false, message: "This quote has expired. Please calculate a new quote" });
      const verifiedQuote = quoteForDistance(route.distanceKm, quote.vehicleType, normalizedChildren.length, quote.workingDays || 26);
      if (quote.pricingVersion !== CURRENT_PRICING_VERSION || Math.round(Number(quote.totalMonthly) * 100) !== Math.round(verifiedQuote.totalMonthly * 100)) return res.status(409).json({ success: false, message: 'Pricing has changed. Please calculate your monthly price again.' });
      Object.assign(quote, verifiedQuote);
      const duplicate = await admission(req.parent._id, { children: normalizedChildren, route, quote, driverChoice, requestedDriverId, startDate });
      if (duplicate) return res.status(200).json({ success:true, message:"This ride has already been requested", data:duplicate });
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
    } catch (error) { console.error("BOOKING REQUEST QA", error.code || error.name); return res.status(500).json({ success: false, message: "Unable to create the booking request" }); }
  }

  async function cancel(req, res) {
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
      console.error("CANCEL BOOKING QA", error.code || error.name);
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
      const message = status < 500 ? error.message : "Unable to cancel this booking request. Please retry.";
      return res.status(status).json({ success: false, message });
    }
  }

  router.post('/request', verifyParent, requireIndividualParent, atomic('create',create));
  router.put('/mine/:id/cancel', verifyParent, requireIndividualParent, atomic('cancel',cancel));
}
