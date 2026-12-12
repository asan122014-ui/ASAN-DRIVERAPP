// Staging snapshot of the real Parent commute routes and Admin's queue and commute assignment.
import express from 'express';
import {rateLimit} from 'express-rate-limit';
import mongoose from 'mongoose';
import {requireIndividualParent} from '../../../institute/workflowPolicy.js';
import {submitCommuteRequest,CommuteRequestError} from '../../../services/commuteRequest.js';
import {calculateCommuteQuote,CommuteQuoteInputError} from '../../../services/commuteQuote.js';
import {listParentCommuteRequests,deletePendingCommuteRequest} from '../../../services/parentCommuteTracker.js';

export function routePair({verifyParent,verifyAdmin,DriverRequest,Child,Driver,getTrafficRoute,notifyBookingStatus,expireAdminOffers}){
const router=express.Router();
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

const admin=express.Router();
const isValidObjectId = (
  value
) =>
  mongoose.Types.ObjectId.isValid(
    String(
      value || ""
    )
  );

const normalizeDriverId = (
  driverId
) =>
  String(
    driverId || ""
  )
    .trim()
    .toUpperCase();

/* =========================================================
   HTTP ERROR
========================================================= */

const createHttpError = (
  statusCode,
  message,
  data = undefined
) => {
  const error =
    new Error(message);

  error.statusCode =
    statusCode;

  if (
    data !==
    undefined
  ) {
    error.data =
      data;
  }

  return error;
};

/* =========================================================
   ERROR RESPONSE
========================================================= */

const handleControllerError = (
  error,
  res,
  fallbackMessage
) => {
  if (
    error?.statusCode
  ) {
    return res
      .status(
        error.statusCode
      )
      .json({
        success: false,

        message:
          error.message,

        ...(error.data !==
        undefined
          ? {
              data:
                error.data,
            }
          : {}),
      });
  }

  if (
    error?.name ===
    "ValidationError"
  ) {
    return res.status(400).json({
      success: false,
      message:
        error.message,
    });
  }

  console.error(
    fallbackMessage,
    error
  );

  return res.status(500).json({
    success: false,
    message:
      fallbackMessage,
  });
};

/* =========================================================
   DISTANCE CALCULATOR
========================================================= */

const getDistance = (
  lat1,
  lon1,
  lat2,
  lon2
) => {
  const values = [
    lat1,
    lon1,
    lat2,
    lon2,
  ].map(Number);

  if (
    values.some(
      (value) =>
        !Number.isFinite(
          value
        )
    )
  ) {
    return null;
  }

  const [
    startLat,
    startLon,
    endLat,
    endLon,
  ] =
    values;

  if (
    startLat < -90 ||
    startLat > 90 ||
    endLat < -90 ||
    endLat > 90 ||
    startLon < -180 ||
    startLon > 180 ||
    endLon < -180 ||
    endLon > 180
  ) {
    return null;
  }

  const R =
    6371;

  const dLat =
    ((endLat -
      startLat) *
      Math.PI) /
    180;

  const dLon =
    ((endLon -
      startLon) *
      Math.PI) /
    180;

  const a =
    Math.sin(
      dLat / 2
    ) *
      Math.sin(
        dLat / 2
      ) +
    Math.cos(
      (startLat *
        Math.PI) /
        180
    ) *
      Math.cos(
        (endLat *
          Math.PI) /
          180
      ) *
      Math.sin(
        dLon / 2
      ) *
      Math.sin(
        dLon / 2
      );

  return (
    R *
    (2 *
      Math.atan2(
        Math.sqrt(a),
        Math.sqrt(
          1 - a
        )
      ))
  );
};
const getAllRequests =
  async (
    req,
    res
  ) => {
    try {
      try {
        await expireAdminOffers(req.app.get("io"));
      } catch (error) {
        // Request visibility must survive a secondary expiry-worker failure.
        console.error("ADMIN OFFER EXPIRY ERROR", error.message);
      }
      const requests =
        await DriverRequest.find()
          .populate(
            "parentId",
            "name email phone address homeLocation driverId"
          )
          .populate(
            "childId",
            "name school grade"
          )
          .populate(
            "bookingId"
          )
          .sort({
            createdAt:
              -1,
          });

      const approvedDrivers =
        await Driver.find({ accountSource: { $ne: "institute" },
          status:
            "approved",
        }).select(
          "name driverId phone vehicleNumber address homeLocation location status isOnline currentStatus"
        );

      const data =
        [];

      for (
        const request of
        requests
      ) {
        /* =================================================
           ORPHAN REQUEST
        ================================================= */

        if (
          !request.parentId
        ) {
          data.push({
            ...request.toObject(),

            orphaned:
              true,

            nearestDrivers:
              [],
          });

          continue;
        }

        const parent =
          request.parentId;

        let nearestDrivers =
          [];

        const booking = request.bookingId;
        const pickup = request.commute?.pickupCoordinates ?? booking?.route?.pickupCoordinates;
        const parentCoordinates = Array.isArray(parent.homeLocation?.coordinates)
          ? parent.homeLocation.coordinates
          : null;
        const originLng = Number(pickup?.lng ?? parentCoordinates?.[0]);
        const originLat = Number(pickup?.lat ?? parentCoordinates?.[1]);

        if (Number.isFinite(originLng) && Number.isFinite(originLat)) {
            nearestDrivers =
              approvedDrivers
                .map(
                  (
                    driver
                  ) => {
                    const coordinates = Array.isArray(driver.location?.coordinates)
                      ? driver.location.coordinates
                      : driver.homeLocation?.coordinates;

                    if (
                      !Array.isArray(
                        coordinates
                      ) ||
                      coordinates.length !==
                        2
                    ) {
                      return null;
                    }

                    const driverLng =
                      Number(
                        coordinates[
                          0
                        ]
                      );

                    const driverLat =
                      Number(
                        coordinates[
                          1
                        ]
                      );

                    const distance =
                      getDistance(
                        originLat,
                        originLng,
                        driverLat,
                        driverLng
                      );

                    if (
                      distance ===
                      null
                    ) {
                      return null;
                    }

                    return {
                      _id:
                        driver._id,

                      name:
                        driver.name,

                      driverId:
                        driver.driverId,

                      phone:
                        driver.phone,

                      vehicleNumber:
                        driver.vehicleNumber,

                      address:
                        driver.address,

                      isOnline: driver.isOnline,

                      currentStatus: driver.currentStatus,

                      eligible: driver.status === "approved" && driver.isOnline && driver.currentStatus === "idle",

                      distance:
                        Number(
                          distance.toFixed(
                            2
                          )
                        ),
                    };
                  }
                )
                .filter(
                  Boolean
                )
                .sort(
                  (
                    a,
                    b
                  ) =>
                    a.distance -
                    b.distance
                )
                .slice(
                  0,
                  5
                );
        }

        data.push({
          ...request.toObject(),

          orphaned:
            false,

          booking: booking ? {
            _id: booking._id,
            status: booking.status,
            driverChoice: booking.driverChoice,
            monthlyPrice: booking.quote?.totalMonthly,
            vehicleType: booking.quote?.vehicleType,
            route: booking.route,
          } : null,

          nearestDrivers,
        });
      }

      return res.status(200).json({
        success: true,

        count:
          data.length,

        data,
      });
    } catch (error) {
      return handleControllerError(
        error,
        res,
        "Failed to fetch Driver requests"
      );
    }
  };
admin.get('/',verifyAdmin,getAllRequests);
admin.put('/:id/assign',verifyAdmin,async(req,res)=>{
  try{
    const {id}=req.params;
    const {driverId}=req.body||{};
    if(!isValidObjectId(id))return res.status(400).json({success:false,message:"Invalid Driver Request ID"});
    const normalizedDriverId=normalizeDriverId(driverId);
    if(!normalizedDriverId)return res.status(400).json({success:false,message:"Driver ID is required"});
    const bookingRequest=await DriverRequest.findById(id).select("bookingId requestType");
      if (bookingRequest?.requestType === "commute") {
        if (req.body?.driverConfirmed !== true) throw createHttpError(400, "Confirm the driver agreed to this ride before matching.");
        const driver = await Driver.findOne({ driverId: normalizedDriverId, status: "approved", accountSource: { $ne: "institute" } }).select("driverId");
        if (!driver) throw createHttpError(404, "Approved driver not found.");
        const request = await DriverRequest.findOneAndUpdate(
          { _id: id, requestType: "commute", status: "Pending" },
          { $set: { status: "Assigned", matchingStatus: "Accepted", assignedDriverId: driver.driverId, assignedAt: new Date() } },
          { new: true }
        );
        if (!request) throw createHttpError(409, "This ride request is no longer pending.");
        // A commute match must never assign a school driver or create a payment.
        const io = req.app.get("io");
        io?.to("admin").emit("driver_request_updated", { requestId: String(request._id), status: "Assigned" });
        await notifyBookingStatus({
          parent: request.parentId, recipientType: "parent", title: "Driver found for your ride",
          message: "A driver has agreed to your ride request. Our team will contact you with the next steps.",
          type: "general", notificationKey: "COMMUTE_DRIVER_FOUND", meta: { requestId: String(request._id) },
        }, io);
        return res.json({ success: true, message: "Driver match recorded. The parent can see the update in Notifications.", data: request });
      }
    return res.status(404).json({success:false,message:'No commute request is available for assignment.'});
  }catch(error){return handleControllerError(error,res,"Failed to assign Driver");}
});
return {parent:router,admin};
}
