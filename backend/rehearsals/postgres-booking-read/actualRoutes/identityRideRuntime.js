// Test-only adapters for pinned application routes. External OTP and push delivery are never called.
import express from 'express';
import {issueSession, sessionHandlers, validateSocketSession} from '../../../services/authSessions.js';
import {trackingChildren, sendTrackingLocation} from '../../../services/parentTrackingAuthorization.js';

export function loginRoutes({Parent,Driver,consumeOtp}){
  const verifyStoredOtp=({email,otp})=>consumeOtp('parent',email,otp);
  const verifyStoredDriverOtp=({email,otp})=>consumeOtp('driver',email,otp);
  const offline=()=>{throw Error('External provider disabled in staging');};
  const verifyPlayReviewCode=offline, verifyParentPlayReviewCode=offline,createRejectionToken=offline,getSafeRejectedDriver=offline;
  const RejectedDriver={findActiveByEmail:async()=>null};
  const isParentPlayReviewAccount=()=>false,isPlayReviewAccount=()=>false;
  const DRIVER_LOGIN_PURPOSE="driver_login";
  const driverProof=(()=>{
const normalizeEmail = (
  email
) => {
  return String(
    email || ""
  )
    .trim()
    .toLowerCase();
};
const isValidEmail = (
  email
) => {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    email
  );
};
const validateOtpInput = (
  otp
) => {
  const value =
    String(
      otp || ""
    ).trim();

  if (
    !/^\d{6}$/.test(
      value
    )
  ) {
    return null;
  }

  return value;
};
const getSafeDriver = (
  driver
) => {
  if (
    !driver
  ) {
    return null;
  }

  const data =
    typeof driver.toJSON ===
    "function"
      ? driver.toJSON()
      : {
          ...driver,
        };

  delete data.password;
  delete data.__v;

  return data;
};
const getDriverStatusInfo = (
  driver
) => {
  if (
    driver.status ===
    "approved"
  ) {
    return {
      status:
        "approved",

      code:
        "DRIVER_APPROVED",

      nextStep:
        "dashboard",

      message:
        "Login successful",

      rejectionReason:
        null,
    };
  }

  if (
    driver.status ===
    "pending"
  ) {
    return {
      status:
        "pending",

      code:
        "DRIVER_PENDING",

      nextStep:
        "approval-pending",

      message:
        "Your Driver application is under review",

      rejectionReason:
        null,
    };
  }

  /*
    Legacy support only.

    New rejected Drivers should normally live inside
    RejectedDriver rather than Driver.
  */

  if (
    driver.status ===
    "rejected"
  ) {
    return {
      status:
        "rejected",

      code:
        "DRIVER_REJECTED",

      nextStep:
        "application-rejected",

      message:
        "Your Driver application was rejected",

      rejectionReason:
        driver
          .rejectionReason ||
        null,
    };
  }

  return {
    status:
      driver.status ||
      "unknown",

    code:
      "DRIVER_STATUS_UNKNOWN",

    nextStep:
      "status",

    message:
      "Driver account status could not be determined",

    rejectionReason:
      null,
  };
};
const verifyLoginOtp =
  async (
    req,
    res
  ) => {
    try {
      const email =
        normalizeEmail(
          req.body
            ?.email
        );

      const otp =
        validateOtpInput(
          req.body
            ?.otp
        );

      /* ===================================================
         EMAIL
      =================================================== */

      if (
        !email ||
        !isValidEmail(
          email
        )
      ) {
        return res
          .status(400)
          .json({
            success:
              false,

            message:
              "Enter a valid email address",
          });
      }

      /* ===================================================
         OTP
      =================================================== */

      if (
        !otp
      ) {
        return res
          .status(400)
          .json({
            success:
              false,

            message:
              "Enter a valid 6-digit OTP",
          });
      }

      /* ===================================================
         VERIFY
      =================================================== */

      const reviewDriver = await Driver.findByEmail(email);
      const verification = isPlayReviewAccount(reviewDriver)
        ? { valid: verifyPlayReviewCode(reviewDriver, otp), status: 400,
            message: "Invalid review access code" }
        : await verifyStoredDriverOtp({ email, otp,
            purpose: DRIVER_LOGIN_PURPOSE, consume: true });

      if (
        !verification.valid
      ) {
        return res
          .status(
            verification.status
          )
          .json({
            success:
              false,

            message:
              verification.message,
          });
      }

      /* ===================================================
         CURRENT DRIVER
      =================================================== */

      const driver =
        await Driver.findByEmail(
          email
        );

      /* ===================================================
         DRIVER WAS REJECTED AFTER OTP REQUEST
      =================================================== */

      if (
        !driver
      ) {
        const rejection =
          await RejectedDriver
            .findActiveByEmail(
              email
            );

        if (
          rejection
        ) {
          const rejectionToken =
            createRejectionToken(
              rejection
            );

          return res
            .status(200)
            .json({
              success:
                true,

              message:
                "Your Driver application was rejected",

              status:
                "rejected",

              code:
                "DRIVER_REJECTED",

              nextStep:
                "application-rejected",

              rejectionReason:
                rejection
                  .rejectionReason,

              rejectedAt:
                rejection
                  .rejectedAt,

              token:
                rejectionToken,

              tokenType:
                "Bearer",

              expiresIn:
                "24h",

              data:
                getSafeRejectedDriver(
                  rejection
                ),
            });
        }

        return res
          .status(404)
          .json({
            success:
              false,

            message:
              "Driver account not found",
          });
      }

      /* ===================================================
         TOKEN
      =================================================== */

      const session = await issueSession(driver, 'driver');
      const token = session.token;
      // Only successful server-side authentication may authorize private response media.
      req.driver = driver;

      const statusInfo =
        getDriverStatusInfo(
          driver
        );

      return res
        .status(200)
        .json({
          success:
            true,

          message:
            statusInfo.message,

          ...session,
          token,

          tokenType:
            "Bearer",

          expiresIn:
            "7d",

          status:
            statusInfo.status,

          code:
            statusInfo.code,

          nextStep:
            statusInfo.nextStep,

          rejectionReason:
            statusInfo
              .rejectionReason ||
            null,

          data:
            getSafeDriver(
              driver
            ),
        });
    } catch (
      error
    ) {
      console.error(
        "VERIFY DRIVER LOGIN OTP ERROR:",
        error
      );

      return res
        .status(500)
        .json({
          success:
            false,

          message:
            "Failed to verify login OTP",
        });
    }
  };
    return verifyLoginOtp;
  })();
  const parentProof=(()=>{
const normalizeEmail = (
  email
) => {
  if (!email) {
    return "";
  }

  return String(
    email
  )
    .trim()
    .toLowerCase();
};
const isValidEmail = (
  email
) => {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    email
  );
};
const validateOtpInput = (
  otp
) => {
  const value =
    String(
      otp || ""
    ).trim();

  if (
    !/^\d{6}$/.test(
      value
    )
  ) {
    return null;
  }

  return value;
};
const getSafeParent = (
  parent
) => {
  if (!parent) {
    return null;
  }

  const data =
    typeof parent.toJSON ===
    "function"
      ? parent.toJSON()
      : { ...parent };

  delete data.password;
  delete data.firebaseUid;
  delete data.__v;

  return data;
};
const sendAuthenticatedParent = async (
  res,
  parent,
  statusCode = 200,
  message = "Authentication successful"
) => {
  const session = await issueSession(parent, 'parent');

  return res
    .status(
      statusCode
    )
    .json({
      success: true,

      message,

      ...session,

      data:
        getSafeParent(
          parent
        ),
    });
};
const verifyLoginOtp =
  async (
    req,
    res
  ) => {
    try {
      const email =
        normalizeEmail(
          req.body
            ?.email
        );

      const otp =
        validateOtpInput(
          req.body?.otp
        );

      if (
        !email ||
        !isValidEmail(
          email
        )
      ) {
        return res
          .status(400)
          .json({
            success:
              false,

            message:
              "Enter a valid email address",
          });
      }

      if (!otp) {
        return res
          .status(400)
          .json({
            success:
              false,

            message:
              "Enter a valid 6-digit OTP",
          });
      }

      /* ===================================================
         VERIFY OTP
      =================================================== */

      const reviewParent = await Parent.findByEmail(email);
      const verification = isParentPlayReviewAccount(reviewParent)
        ? { valid: verifyParentPlayReviewCode(reviewParent, otp), status: 400,
            message: "Invalid review access code" }
        : await verifyStoredOtp({
          email,
          otp,

          purpose:
            "login",
        });

      if (
        !verification.valid
      ) {
        return res
          .status(
            verification.status
          )
          .json({
            success:
              false,

            message:
              verification.message,
          });
      }

      /* ===================================================
         FETCH PARENT AGAIN

         Important because account state could
         change after OTP was sent.
      =================================================== */

      const parent =
        await Parent.findByEmail(
          email
        );

      if (!parent) {
        return res
          .status(404)
          .json({
            success:
              false,

            message:
              "Parent account not found",
          });
      }

      if (
        parent.isActive ===
        false
      ) {
        return res
          .status(403)
          .json({
            success:
              false,

            message:
              "Parent account is inactive",
          });
      }

      return await sendAuthenticatedParent(
        res,
        parent,
        200,
        "Login successful"
      );
    } catch (
      error
    ) {
      console.error(
        "VERIFY LOGIN OTP ERROR:",
        error
      );

      return res
        .status(500)
        .json({
          success:
            false,

          message:
            "Failed to verify login OTP",
        });
    }
  };
    return verifyLoginOtp;
  })();
  return Object.fromEntries([['parent',parentProof],['driver',driverProof]].map(([kind,verify])=>{
    const router=express.Router(),sessions=sessionHandlers(kind);
    router.post('/verify-login-otp',verify);
    router.post('/session/refresh',sessions.refresh);
    router.post('/session/logout',sessions.logout);
    return [kind,router];
  }));
}
export function mountRideSockets(io,{Parent,Driver}){
  const normalizeDriverId=value=>String(value||'').trim().toUpperCase();
const verifyParentDriverLink = async (socket, requestedDriverId) => {
  if (socket.user?.role !== 'parent') return null;
  const parent = await Parent.findById(socket.user.parentId).select('_id isActive accountSource instituteId').lean();
  const driverId = normalizeDriverId(requestedDriverId);
  if (!driverId || !(await trackingChildren(parent, {driverId})).length) return null;
  if (!await Driver.exists({driverId,status:'approved'})) return null;
  return driverId;
};
  io.use(async(socket,next)=>{
    try{
      const token=socket.handshake.auth.token, decoded=await validateSocketSession(token);
      if(decoded.tokenType==='parent')socket.user={role:'parent',parentId:decoded.id};
      else if(decoded.tokenType==='driver'){
        const driver=await Driver.findById(decoded.id);
        if(!driver?.driverId||driver.status!=='approved')throw Error('Captain approval required');
        socket.user={role:'driver',driverId:driver.driverId};
      }else throw Error('This stage accepts Parent and Captain only');
      socket.data.user=socket.user;
      socket.data.sessionToken=token;
      socket.data.sessionId=decoded.sid;
      next();
    }catch{next(Error('Session unavailable'));}
  });
  io.on('connection',socket=>{
    const user=socket.user;
    socket.join(user.parentId||user.driverId);
    socket.join('auth-session:'+socket.data.sessionId);
    socket.use(async(_packet,next)=>{
      try{await validateSocketSession(socket.data.sessionToken);next();}
      catch{socket.disconnect(true);next(Error('Session unavailable'));}
    });
socket.on(
      "join_driver_room",

      async (
        data
      ) => {
        try {
          const rawDriverId =
            typeof data ===
            "string"
              ? data
              : data?.driverId;

          const requestedDriverId =
            normalizeDriverId(
              rawDriverId
            );

          if (
            !requestedDriverId
          ) {
            return;
          }

          if (
            user.role ===
            "driver"
          ) {
            if (
              requestedDriverId !==
              user.driverId
            ) {
              return;
            }

            socket.join(
              user.driverId
            );

            return;
          }

          if (
            user.role ===
            "parent"
          ) {
            const authorizedDriverId =
              await verifyParentDriverLink(
                socket,
                requestedDriverId
              );

            if (
              !authorizedDriverId
            ) {
              return;
            }

            socket.join(`tracking:${authorizedDriverId}`);

return;
          }
        } catch (
          error
        ) {
          console.error(
            "JOIN DRIVER ROOM ERROR:",
            error.message
          );
        }
      }
    );
socket.on(
      "send_location",

      async (
        data = {}
      ) => {
        try {
          if (
            user.role !==
            "driver"
          ) {
            return;
          }

          const {
            lat,
            lng,
            eta,
            speed,
            heading,
            accuracy,
          } = data;

          if (
            lat === undefined ||
            lng === undefined
          ) {
            return;
          }

          const latitude =
            Number(
              lat
            );

          const longitude =
            Number(
              lng
            );

          if (
            !Number.isFinite(
              latitude
            ) ||
            !Number.isFinite(
              longitude
            )
          ) {
            return;
          }

          if (
            latitude < -90 ||
            latitude > 90 ||
            longitude < -180 ||
            longitude > 180
          ) {
            return;
          }

          /* SPEED */

          const speedNumber =
            Number(
              speed
            );

          const safeSpeed =
            Number.isFinite(
              speedNumber
            ) &&
            speedNumber >= 0
              ? speedNumber
              : 0;

          /* HEADING */

          const headingNumber =
            Number(
              heading
            );

          const safeHeading =
            Number.isFinite(
              headingNumber
            ) &&
            headingNumber >= 0 &&
            headingNumber <= 360
              ? headingNumber
              : 0;

          /* ACCURACY */

          const accuracyNumber =
            Number(
              accuracy
            );

          const safeAccuracy =
            Number.isFinite(
              accuracyNumber
            ) &&
            accuracyNumber >= 0
              ? accuracyNumber
              : null;

          /* ETA */

          const safeEta =
            typeof eta ===
              "string" &&
            eta.trim()
              ? eta
                  .trim()
                  .slice(
                    0,
                    100
                  )
              : "--";

          const updatedAt =
            new Date();

          /* LOAD DRIVER */

          const driver =
            await Driver.findOne({
              driverId:
                user.driverId,

              status:
                "approved",
            });

          if (
            !driver
          ) {
            return;
          }

          /* UPDATE LOCATION */

          driver.updateLiveLocation({
            lat:
              latitude,

            lng:
              longitude,

            eta:
              safeEta,

            speed:
              safeSpeed,

            heading:
              safeHeading,

            accuracy:
              safeAccuracy,
          });

          driver.isOnline =
            true;

          if (
            driver.currentStatus ===
            "offline"
          ) {
            driver.currentStatus =
              "idle";
          }

          await driver.save();

          /* BROADCAST */

          const locationPayload = {
            driverId:
              user.driverId,

            lat:
              latitude,

            lng:
              longitude,

            eta:
              safeEta,

            speed:
              safeSpeed,

            heading:
              safeHeading,

            accuracy:
              safeAccuracy,

            updatedAt:
              driver
                .lastLocation
                ?.updatedAt
                ?.toISOString?.() ||
              updatedAt.toISOString(),
          };

          await sendTrackingLocation(io, user.driverId, locationPayload, validateSocketSession);
        } catch (
          error
        ) {
          console.error(
            "LIVE LOCATION ERROR:",
            error.message
          );
        }
      }
    )
  });
}
export function notificationReads({Notification, verifyParent,verifyDriver}){
  const normalizeDriverId=id=>String(id||'').trim().toUpperCase();
  const addChildFilter=(filter,id)=>{if(id)filter.child=id;};
  const handleControllerError=(_error,res,message)=>res.status(500).json({success:false,message});
const requireOwnParentParam = (
  req,
  res,
  next
) => {
  const requestedParentId =
    String(
      req.params?.parentId ||
        ""
    ).trim();

  const authenticatedParentId =
    String(
      req.parent?._id ||
        ""
    ).trim();

  if (!requestedParentId) {
    return res.status(400).json({
      success: false,
      message:
        "Parent ID is required",
    });
  }

  if (!authenticatedParentId) {
    return res.status(401).json({
      success: false,
      message:
        "Parent authentication required",
    });
  }

  if (
    requestedParentId !==
    authenticatedParentId
  ) {
    return res.status(403).json({
      success: false,
      message:
        "You cannot access another Parent's notifications",
    });
  }

  return next();
};
const getNotifications =
  async (
    req,
    res
  ) => {
    try {
      const driverId =
        normalizeDriverId(
          req.driver?.driverId
        );

      if (!driverId) {
        return res.status(401).json({
          success: false,

          message:
            "Driver authentication required",
        });
      }

      /* ===================================================
         DRIVER FILTER

         DO NOT add read:false here.
      =================================================== */

      const filter = {
        driver:
          driverId,

        recipientType:
          "driver",
      };

      /* ===================================================
         OPTIONAL CHILD FILTER
      =================================================== */

      addChildFilter(
        filter,
        req.query?.childId
      );

      /* ===================================================
         FETCH ALL DRIVER NOTIFICATIONS
      =================================================== */

      if (req.query.countOnly === "true") {
        const unreadCount = await Notification.countDocuments({ ...filter, read: false });
        return res.json({ success: true, unreadCount, count: unreadCount, data: [] });
      }

      const notifications =
        await Notification.find(
          filter
        )
          .sort({
            createdAt:
              -1,
          })
          .lean();

      /* ===================================================
         UNREAD COUNT
      =================================================== */

      const unreadCount =
        notifications.reduce(
          (
            count,
            notification
          ) => {
            return notification.read
              ? count
              : count + 1;
          },
          0
        );

      /* ===================================================
         RESPONSE
      =================================================== */

      return res
        .status(200)
        .json({
          success: true,

          /*
            Total notifications still stored
            inside the 4-day retention period.
          */

          count:
            notifications.length,

          /*
            Used by Dashboard bell.
          */

          unreadCount,

          /*
            Contains BOTH read and unread.
          */

          data:
            notifications,
        });
    } catch (error) {
      return handleControllerError(
        error,
        res,
        "Failed to fetch notifications"
      );
    }
  };
const getParentNotifications =
  async (
    req,
    res
  ) => {
    try {
      const parent =
        req.parent;

      if (!parent) {
        return res
          .status(401)
          .json({
            success: false,

            message:
              "Parent authentication required",
          });
      }

      if (req.query.countOnly === "true") {
        const unreadCount = await Notification.countDocuments({ parent: parent._id, recipientType: "parent", read: false });
        return res.json({ success: true, unreadCount, count: unreadCount, data: [] });
      }

      const notifications =
        await Notification.find({
          parent:
            parent._id,

          recipientType:
            "parent",
        })
          .sort({
            createdAt:
              -1,
          })
          .lean();

      const unreadCount =
        notifications.reduce(
          (
            count,
            notification
          ) =>
            notification.read
              ? count
              : count + 1,

          0
        );

      return res
        .status(200)
        .json({
          success: true,

          count:
            notifications.length,

          unreadCount,

          data:
            notifications,
        });
    } catch (error) {
      return handleControllerError(
        error,
        res,
        "Failed to fetch Parent notifications"
      );
    }
  };
  const list=express.Router();
  list.get('/',verifyDriver,getNotifications);
  list.get('/parent/:parentId',verifyParent,requireOwnParentParam,getParentNotifications);
  return list;
}
export function noticePipeline({Notification,Parent,Driver,PushDelivery,wakePushDeliveryWorker}){
// Call after the booking transition commits; notification failure must not undo it.
async function deliverBookingNotice(notice, io) {
  try {
    const parentRecipient = notice.recipientType === "parent";
    const recipient = parentRecipient
      ? await Parent.findById(notice.parent).select("fcmTokens")
      : await Driver.findOne({ driverId: notice.driver }).select("fcmTokens");
    const room = String(parentRecipient ? notice.parent : notice.driver);
    io?.to(room).emit("notification", notice.toObject ? notice.toObject() : notice);
    const tokens = [...new Set((recipient?.fcmTokens || []).filter((token) => typeof token === "string" && token.trim()))];
    const data = Object.fromEntries(Object.entries({
      notificationId: notice._id, notificationKey: notice.notificationKey,
      type: notice.type, recipientType: notice.recipientType,
      ...(notice.meta?.toObject ? notice.meta.toObject() : notice.meta || {}),
    }).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]));
    const jobs = [];
    for (let index = 0; index < tokens.length; index += 500) jobs.push({
      recipientType: notice.recipientType, tokens: tokens.slice(index, index + 500),
      notification: { title: notice.title, body: notice.message }, data,
    });
    if (jobs.length) { await PushDelivery.insertMany(jobs); wakePushDeliveryWorker(); }
  } catch (error) { console.error("BOOKING NOTICE DELIVERY ERROR", error.message); }
}

async function notifyBookingStatus(details, io) {
  try {
    const notice = await Notification.create({ priority: "high", ...details });
    await deliverBookingNotice(notice, io);
  } catch (error) { console.error("BOOKING NOTICE STORAGE ERROR", error.message); }
}

return notifyBookingStatus;
}
