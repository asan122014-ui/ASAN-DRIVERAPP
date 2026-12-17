-- PostgreSQL model schema with reviewed index and validation conversions.

-- Load through the validated migration pipeline; preserves existing string identifiers.

BEGIN;

CREATE SCHEMA asan_app;

REVOKE ALL ON SCHEMA asan_app FROM PUBLIC;

CREATE TABLE asan_app."admins" (
  "_id" text PRIMARY KEY,
  "sessionVersion" numeric DEFAULT 0,
  "email" text CHECK (length("email") > 0) NOT NULL,
  "password" text CHECK (length("password") > 0) CHECK (length("password") >= 8) NOT NULL,
  "role" text DEFAULT 'reviewer' CHECK ("role" IN ('superadmin','reviewer')),
  "isActive" boolean DEFAULT true,
  "lastLoginAt" timestamptz,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_1" ON asan_app."admins" ("email");

CREATE INDEX "model_index_2" ON asan_app."admins" ("role");

CREATE INDEX "model_index_3" ON asan_app."admins" ("isActive");

CREATE TABLE asan_app."adminlogs" (
  "_id" text PRIMARY KEY,
  "adminId" text CHECK (length("adminId") > 0) NOT NULL,
  "action" text CHECK (length("action") > 0) CHECK (length("action") >= 3) CHECK (length("action") <= 100) NOT NULL,
  "driverId" text,
  "message" text DEFAULT '' CHECK (length("message") <= 1000),
  "metadata" jsonb,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_4" ON asan_app."adminlogs" ("adminId");

CREATE INDEX "model_index_5" ON asan_app."adminlogs" ("action");

CREATE INDEX "model_index_6" ON asan_app."adminlogs" ("driverId");

CREATE INDEX "model_index_7" ON asan_app."adminlogs" ("adminId", "createdAt" DESC);

CREATE INDEX "model_index_8" ON asan_app."adminlogs" ("driverId", "createdAt" DESC);

CREATE INDEX "model_index_9" ON asan_app."adminlogs" ("action", "createdAt" DESC);

CREATE INDEX "model_index_10" ON asan_app."adminlogs" ("createdAt" DESC);

CREATE TABLE asan_app."announcements" (
  "_id" text PRIMARY KEY,
  "adminId" text CHECK (length("adminId") > 0) NOT NULL,
  "requestId" text CHECK (length("requestId") > 0) NOT NULL,
  "payloadHash" text CHECK (length("payloadHash") > 0) NOT NULL,
  "title" text CHECK (length("title") > 0) CHECK (length("title") <= 120) NOT NULL,
  "message" text CHECK (length("message") > 0) CHECK (length("message") <= 2000) NOT NULL,
  "recipientType" text CHECK (length("recipientType") > 0) NOT NULL CHECK ("recipientType" IN ('parent','driver')),
  "scope" text CHECK (length("scope") > 0) NOT NULL CHECK ("scope" IN ('all','selected')),
  "recipientCount" numeric NOT NULL,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_11" ON asan_app."announcements" ("adminId", "requestId");

CREATE INDEX "model_index_12" ON asan_app."announcements" ("createdAt" DESC);

CREATE TABLE asan_app."announcementdeliveries" (
  "_id" text PRIMARY KEY,
  "announcementId" text CHECK (length("announcementId") > 0) NOT NULL,
  "recipientId" text CHECK (length("recipientId") > 0) NOT NULL,
  "recipientType" text CHECK (length("recipientType") > 0) NOT NULL CHECK ("recipientType" IN ('parent','driver')),
  "recipientName" text,
  "tokenCount" numeric DEFAULT 0,
  "acceptedCount" numeric DEFAULT 0,
  "failedCount" numeric DEFAULT 0,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_13" ON asan_app."announcementdeliveries" ("announcementId");

CREATE UNIQUE INDEX "model_index_14" ON asan_app."announcementdeliveries" ("announcementId", "recipientId");

CREATE TABLE asan_app."authsessions" (
  "_id" text PRIMARY KEY,
  "accountVersion" numeric DEFAULT 0,
  "accountId" text CHECK (length("accountId") > 0) NOT NULL,
  "kind" text CHECK (length("kind") > 0) NOT NULL CHECK ("kind" IN ('parent','driver')),
  "currentHash" text CHECK (length("currentHash") > 0) NOT NULL,
  "previousHash" text,
  "previousUntil" timestamptz,
  "rotationHash" text,
  "revokedAt" timestamptz,
  "lastRenewedAt" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_15" ON asan_app."authsessions" ("accountId");

CREATE TABLE asan_app."billingsettings" (
  "_id" text PRIMARY KEY,
  "ratePerKm" numeric DEFAULT 3 CHECK ("ratePerKm" >= 0) NOT NULL,
  "platformCommission" numeric DEFAULT 2 CHECK ("platformCommission" >= 0) CHECK ("platformCommission" <= 100) NOT NULL,
  "billingType" text DEFAULT 'postpaid' CHECK ("billingType" IN ('postpaid','prepaid')),
  "minimumFare" numeric DEFAULT 50 CHECK ("minimumFare" >= 0),
  "paymentDueDays" numeric DEFAULT 5 CHECK ("paymentDueDays" >= 1),
  "isActive" boolean DEFAULT true,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_16" ON asan_app."billingsettings" ("isActive");

CREATE TABLE asan_app."bookings" (
  "_id" text PRIMARY KEY,
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "renewedFromBookingId" text,
  "childId" text,
  "childIds" jsonb DEFAULT '[]'::jsonb,
  "child" jsonb,
  "children" jsonb DEFAULT '[]'::jsonb,
  "route" jsonb,
  "quote" jsonb,
  "renewalQuote" jsonb,
  "renewalEffectiveAt" timestamptz,
  "driverChoice" text CHECK (length("driverChoice") > 0) NOT NULL CHECK ("driverChoice" IN ('existing','new')),
  "requestedDriverId" text DEFAULT '',
  "driverRequestId" text,
  "assignedDriverId" text DEFAULT '',
  "status" text DEFAULT 'quoted' CHECK ("status" IN ('quoted','awaiting_driver','driver_searching','driver_accepted','awaiting_payment','active','cancelled','expired')),
  "startDate" timestamptz,
  "paymentId" text,
  "couponCode" text DEFAULT '',
  "couponAppliedAt" timestamptz,
  "waivedAmount" numeric DEFAULT 0 CHECK ("waivedAmount" >= 0),
  "paidAt" timestamptz,
  "serviceStartsAt" timestamptz,
  "serviceEndsAt" timestamptz,
  "renewalDecision" text DEFAULT 'undecided' CHECK ("renewalDecision" IN ('undecided','continue','end')),
  "renewalDecidedAt" timestamptz,
  "serviceReminderAt" timestamptz,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_17" ON asan_app."bookings" ("parentId");

CREATE INDEX "model_index_18" ON asan_app."bookings" ("status");

CREATE INDEX "model_index_19" ON asan_app."bookings" ("parentId", "createdAt" DESC);

CREATE TABLE asan_app."bookingpayments" (
  "_id" text PRIMARY KEY,
  "bookingId" text CHECK (length("bookingId") > 0) NOT NULL,
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "orderId" text CHECK (length("orderId") > 0) NOT NULL,
  "provider" text DEFAULT 'razorpay' CHECK ("provider" IN ('cashfree','razorpay','coupon')),
  "idempotencyKey" text CHECK (length("idempotencyKey") > 0) NOT NULL,
  "attempt" numeric DEFAULT 1,
  "amount" numeric CHECK ("amount" >= 0) NOT NULL,
  "currency" text DEFAULT 'INR',
  "environment" text CHECK (length("environment") > 0) NOT NULL CHECK ("environment" IN ('sandbox','production')),
  "status" text DEFAULT 'CREATING' CHECK ("status" IN ('CREATING','CREATED','ACTIVE','PENDING','FAILED','EXPIRED','TERMINATED','CANCELLED','REFUNDING','REFUNDED','REFUND_FAILED','PAID','WAIVED')),
  "paymentId" text DEFAULT '',
  "paidAt" timestamptz,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "quoteSnapshot" jsonb,
  "routeSnapshot" jsonb,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_20" ON asan_app."bookingpayments" ("bookingId");

CREATE INDEX "model_index_21" ON asan_app."bookingpayments" ("parentId");

CREATE UNIQUE INDEX "model_index_22" ON asan_app."bookingpayments" ("orderId");

CREATE TABLE asan_app."children" (
  "_id" text PRIMARY KEY,
  "deletedAt" timestamptz,
  "isActive" boolean DEFAULT true,
  "accountSource" text DEFAULT 'individual' CHECK ("accountSource" IN ('individual','institute')),
  "instituteId" text,
  "instituteName" text DEFAULT '',
  "instituteReference" text DEFAULT '',
  "monthlyTransportFee" numeric CHECK ("monthlyTransportFee" >= 1) CHECK ("monthlyTransportFee" <= 1000000),
  "pickupMode" text DEFAULT 'door_to_door' CHECK ("pickupMode" IN ('door_to_door','route_stops','unassigned')),
  "pickupStopId" text DEFAULT '',
  "pickupStopName" text DEFAULT '',
  "assignedRouteId" text DEFAULT '',
  "assignedRouteName" text DEFAULT '',
  "assignedVehicleNumber" text DEFAULT '',
  "activeBookingId" text,
  "name" text CHECK (length("name") > 0) NOT NULL,
  "age" numeric CHECK ("age" >= 1) CHECK ("age" <= 25),
  "school" text DEFAULT '',
  "grade" text DEFAULT '',
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "driverId" text DEFAULT '',
  "status" text DEFAULT 'waiting' CHECK ("status" IN ('waiting','onboard','dropped','absent')),
  "location" jsonb,
  "dropLocationCoords" jsonb,
  "pickupTime" text DEFAULT '',
  "dropoffTime" text DEFAULT '',
  "eveningPickup" text DEFAULT '',
  "eveningDrop" text DEFAULT '',
  "pickupLocation" text DEFAULT '',
  "dropoffLocation" text DEFAULT '',
  "routeDistance" numeric DEFAULT 0 CHECK ("routeDistance" >= 0),
  "estimatedDuration" numeric DEFAULT 0 CHECK ("estimatedDuration" >= 0),
  "registrationFeePaid" boolean DEFAULT false,
  "securityDeposit" numeric DEFAULT 0 CHECK ("securityDeposit" >= 0),
  "depositBalance" numeric DEFAULT 0 CHECK ("depositBalance" >= 0),
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_23" ON asan_app."children" ("accountSource");

CREATE INDEX "model_index_24" ON asan_app."children" ("instituteId");

CREATE INDEX "model_index_25" ON asan_app."children" ("parentId");

CREATE INDEX "model_index_26" ON asan_app."children" ("driverId");

CREATE TABLE asan_app."childlocationchangerequests" (
  "_id" text PRIMARY KEY,
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "childId" text CHECK (length("childId") > 0) NOT NULL,
  "parentName" text DEFAULT '',
  "parentPhone" text DEFAULT '',
  "childName" text DEFAULT '',
  "locationType" text CHECK (length("locationType") > 0) NOT NULL CHECK ("locationType" IN ('home','school','both')),
  "reason" text CHECK (length("reason") > 0) CHECK (length("reason") <= 1000) NOT NULL,
  "status" text DEFAULT 'pending' CHECK ("status" IN ('pending','approved','rejected','awaiting_payment','completed')),
  "decidedBy" text,
  "decidedAt" timestamptz,
  "decisionNote" text DEFAULT '',
  "proposedAddress" text DEFAULT '',
  "proposedCoordinates" jsonb,
  "proposedSchoolAddress" text DEFAULT '',
  "proposedSchoolCoordinates" jsonb,
  "proposedDurationMinutes" numeric DEFAULT 0,
  "oldDistanceKm" numeric DEFAULT 0,
  "newDistanceKm" numeric DEFAULT 0,
  "addedDistanceKm" numeric DEFAULT 0,
  "remainingServiceDays" numeric DEFAULT 0,
  "extraDistanceDailyCharge" numeric DEFAULT 0,
  "distanceChargeDue" numeric DEFAULT 0,
  "platformFeeDue" numeric DEFAULT 0,
  "oldMonthlyPrice" numeric DEFAULT 0,
  "newMonthlyPrice" numeric DEFAULT 0,
  "amountDue" numeric DEFAULT 0,
  "driverAmountDue" numeric DEFAULT 0,
  "nextQuote" jsonb,
  "bookingId" text,
  "paymentOrderId" text DEFAULT '',
  "paymentId" text DEFAULT '',
  "paidAt" timestamptz,
  "waivedAmount" numeric DEFAULT 0,
  "chargeWaivedAt" timestamptz,
  "appliedAt" timestamptz,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_27" ON asan_app."childlocationchangerequests" ("parentId");

CREATE INDEX "model_index_28" ON asan_app."childlocationchangerequests" ("childId");

CREATE INDEX "model_index_29" ON asan_app."childlocationchangerequests" ("status");

CREATE INDEX "model_index_30" ON asan_app."childlocationchangerequests" ("childId", "locationType", "status");

CREATE TABLE asan_app."drivers" (
  "_id" text PRIMARY KEY,
  "deletedAt" timestamptz,
  "isActive" boolean DEFAULT true,
  "accountSource" text DEFAULT 'individual' CHECK ("accountSource" IN ('individual','institute')),
  "instituteId" text,
  "instituteName" text DEFAULT '',
  "instituteReference" text DEFAULT '',
  "isPlayReviewAccount" boolean DEFAULT false,
  "name" text CHECK (length("name") > 0) CHECK (length("name") >= 2) CHECK (length("name") <= 100) NOT NULL,
  "phone" text CHECK (length("phone") > 0) NOT NULL,
  "email" text CHECK (length("email") > 0) NOT NULL,
  "address" text CHECK (length("address") > 0) CHECK (length("address") <= 500) NOT NULL,
  "homeLocation" jsonb,
  "vehicleNumber" text CHECK (length("vehicleNumber") > 0) NOT NULL,
  "vehicleType" text CHECK (length("vehicleType") > 0) NOT NULL,
  "licenseNumber" text CHECK (length("licenseNumber") > 0) NOT NULL,
  "vehicleModel" text DEFAULT '',
  "licenseFront" text CHECK (length("licenseFront") > 0) NOT NULL,
  "licenseBack" text CHECK (length("licenseBack") > 0) NOT NULL,
  "rcFront" text CHECK (length("rcFront") > 0) NOT NULL,
  "rcBack" text CHECK (length("rcBack") > 0) NOT NULL,
  "insurance" text CHECK (length("insurance") > 0) NOT NULL,
  "idFront" text CHECK (length("idFront") > 0) NOT NULL,
  "idBack" text CHECK (length("idBack") > 0) NOT NULL,
  "profilePhoto" text DEFAULT '',
  "profilePhotoPublicId" text DEFAULT '',
  "avatar" text DEFAULT '',
  "driverId" text,
  "status" text DEFAULT 'pending' CHECK ("status" IN ('pending','approved','rejected')),
  "rejectionReason" text CHECK (length("rejectionReason") <= 500),
  "approvedAt" timestamptz,
  "rejectedAt" timestamptz,
  "reviewedBy" text,
  "fcmTokens" jsonb DEFAULT '[]'::jsonb,
  "rating" numeric DEFAULT 0 CHECK ("rating" >= 0) CHECK ("rating" <= 5),
  "totalTrips" numeric DEFAULT 0 CHECK ("totalTrips" >= 0),
  "todayTrips" numeric DEFAULT 0 CHECK ("todayTrips" >= 0),
  "studentsAssigned" numeric DEFAULT 0 CHECK ("studentsAssigned" >= 0),
  "location" jsonb,
  "lastLocation" jsonb,
  "isOnline" boolean DEFAULT false,
  "currentStatus" text DEFAULT 'offline' CHECK ("currentStatus" IN ('idle','on_trip','offline')),
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_31" ON asan_app."drivers" ("accountSource");

CREATE INDEX "model_index_32" ON asan_app."drivers" ("instituteId");

CREATE UNIQUE INDEX "model_index_33" ON asan_app."drivers" ("phone");

CREATE UNIQUE INDEX "model_index_34" ON asan_app."drivers" ("email");

CREATE INDEX "model_index_35" ON asan_app."drivers" ("status");

CREATE INDEX "model_index_36" ON asan_app."drivers" ("approvedAt");

CREATE INDEX "model_index_37" ON asan_app."drivers" ("rejectedAt");

CREATE INDEX "model_index_38" ON asan_app."drivers" ("reviewedBy");

CREATE INDEX "model_index_39" ON asan_app."drivers" ("isOnline");

CREATE INDEX "model_index_40" ON asan_app."drivers" ("currentStatus");

CREATE INDEX "model_index_41" ON asan_app."drivers" ("status", "isOnline", "currentStatus");

CREATE INDEX "model_index_42" ON asan_app."drivers" ("reviewedBy", "status", "createdAt" DESC);

CREATE INDEX "model_index_43" ON asan_app."drivers" ("approvedAt" DESC, "status");

CREATE INDEX "model_index_44" ON asan_app."drivers" ("rejectedAt" DESC, "status");

CREATE TABLE asan_app."driverpayouts" (
  "_id" text PRIMARY KEY,
  "invoiceId" text,
  "bookingId" text,
  "driverId" text CHECK (length("driverId") > 0) NOT NULL,
  "installment" text CHECK (length("installment") > 0) NOT NULL CHECK ("installment" IN ('mid_service','service_complete')),
  "amount" numeric CHECK ("amount" >= 0) NOT NULL,
  "status" text DEFAULT 'Pending' CHECK ("status" IN ('Pending','Paid')),
  "paidAt" timestamptz,
  "proof" jsonb,
  "markedPaidBy" text,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_45" ON asan_app."driverpayouts" ("driverId", "createdAt" DESC);

CREATE TABLE asan_app."driverrequests" (
  "_id" text PRIMARY KEY,
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "childId" text,
  "bookingId" text,
  "requestType" text DEFAULT 'legacy' CHECK ("requestType" IN ('existing_driver','new_driver','legacy')),
  "requestedDriverId" text DEFAULT '',
  "matchingStatus" text DEFAULT 'NotStarted' CHECK ("matchingStatus" IN ('NotStarted','Searching','Offered','Accepted','Exhausted')),
  "offeredDriverIds" jsonb DEFAULT '[]'::jsonb,
  "currentOfferDriverIds" jsonb DEFAULT '[]'::jsonb,
  "rejectedDriverIds" jsonb DEFAULT '[]'::jsonb,
  "delayedDriverIds" jsonb DEFAULT '[]'::jsonb,
  "offerExpiresAt" timestamptz,
  "respondedAt" timestamptz,
  "assignedDriverId" text DEFAULT '',
  "status" text DEFAULT 'Pending' CHECK ("status" IN ('Pending','Assigned','Rejected','Cancelled')),
  "assignedAt" timestamptz,
  "rejectionReason" text DEFAULT '',
  "notes" text DEFAULT '',
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_46" ON asan_app."driverrequests" ("bookingId");

CREATE INDEX "model_index_47" ON asan_app."driverrequests" ("requestType");

CREATE INDEX "model_index_48" ON asan_app."driverrequests" ("requestedDriverId");

CREATE INDEX "model_index_49" ON asan_app."driverrequests" ("matchingStatus");

CREATE INDEX "model_index_50" ON asan_app."driverrequests" ("status", "createdAt" DESC);

CREATE INDEX "model_index_51" ON asan_app."driverrequests" ("parentId", "status", "createdAt" DESC);

CREATE INDEX "model_index_52" ON asan_app."driverrequests" ("childId", "status", "createdAt" DESC);

CREATE INDEX "model_index_53" ON asan_app."driverrequests" ("assignedDriverId", "status", "createdAt" DESC);

CREATE INDEX "model_index_54" ON asan_app."driverrequests" ("matchingStatus", "offerExpiresAt");

CREATE TABLE asan_app."invoices" (
  "_id" text PRIMARY KEY,
  "billingSource" text DEFAULT 'distance' CHECK ("billingSource" IN ('distance','institute_fixed')),
  "instituteId" text,
  "instituteName" text DEFAULT '',
  "routeName" text DEFAULT '',
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "childId" text CHECK (length("childId") > 0) NOT NULL,
  "driverId" text CHECK (length("driverId") > 0) NOT NULL,
  "invoiceNumber" text,
  "month" text CHECK (length("month") > 0) NOT NULL,
  "generatedAt" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "completedDays" numeric DEFAULT 0 CHECK ("completedDays" >= 0),
  "totalDistance" numeric DEFAULT 0 CHECK ("totalDistance" >= 0),
  "ratePerKm" numeric CHECK ("ratePerKm" >= 0) NOT NULL,
  "baseAmount" numeric DEFAULT 0 CHECK ("baseAmount" >= 0),
  "platformCommission" numeric DEFAULT 0 CHECK ("platformCommission" >= 0),
  "totalAmount" numeric DEFAULT 0 CHECK ("totalAmount" >= 0),
  "dueDate" timestamptz NOT NULL,
  "status" text DEFAULT 'Pending' CHECK ("status" IN ('Pending','Paid','Processing','Overdue','Cancelled')),
  "paymentMethod" text CHECK ("paymentMethod" IN ('Razorpay','Cash','UPI','Card','Net Banking','Manual','Coupon')),
  "paymentStatus" text DEFAULT 'Pending' CHECK ("paymentStatus" IN ('Pending','Success','Failed')),
  "paidAt" timestamptz,
  "razorpayOrderId" text,
  "razorpayPaymentId" text,
  "razorpaySignature" text,
  "razorpayOrderLockToken" text,
  "razorpayOrderLockExpiresAt" timestamptz,
  "pdfUrl" text,
  "remarks" text DEFAULT '',
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "couponCode" text DEFAULT '',
  "couponAppliedAt" timestamptz,
  "waivedAmount" numeric DEFAULT 0,
  "couponOriginalAmounts" jsonb,
  "__v" numeric
);

CREATE INDEX "model_index_55" ON asan_app."invoices" ("billingSource");

CREATE INDEX "model_index_56" ON asan_app."invoices" ("instituteId");

CREATE UNIQUE INDEX "model_index_57" ON asan_app."invoices" ("childId", "month");

CREATE INDEX "model_index_58" ON asan_app."invoices" ("parentId", "createdAt" DESC);

CREATE INDEX "model_index_59" ON asan_app."invoices" ("driverId", "createdAt" DESC);

CREATE INDEX "model_index_60" ON asan_app."invoices" ("status", "dueDate");

CREATE TABLE asan_app."locations" (
  "_id" text PRIMARY KEY,
  "driver" text CHECK (length("driver") > 0) NOT NULL,
  "driverId" text CHECK (length("driverId") > 0) NOT NULL,
  "tripId" text,
  "location" jsonb,
  "speed" numeric DEFAULT 0 CHECK ("speed" >= 0),
  "heading" numeric DEFAULT 0 CHECK ("heading" >= 0) CHECK ("heading" <= 360),
  "accuracy" numeric CHECK ("accuracy" >= 0),
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_61" ON asan_app."locations" ("driverId", "createdAt" DESC);

CREATE INDEX "model_index_62" ON asan_app."locations" ("driver", "createdAt" DESC);

CREATE INDEX "model_index_63" ON asan_app."locations" ("tripId", "createdAt" DESC);

CREATE TABLE asan_app."logs" (
  "_id" text PRIMARY KEY,
  "admin" text CHECK (length("admin") > 0) NOT NULL,
  "driver" text,
  "action" text CHECK (length("action") > 0) NOT NULL CHECK ("action" IN ('DRIVER_APPROVED','DRIVER_REJECTED','DRIVER_CREATED','TRIP_STARTED','TRIP_ENDED','STUDENT_ASSIGNED','NOTIFICATION_SENT')),
  "message" text DEFAULT '',
  "metadata" jsonb,
  "ipAddress" text,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_64" ON asan_app."logs" ("admin");

CREATE INDEX "model_index_65" ON asan_app."logs" ("driver");

CREATE INDEX "model_index_66" ON asan_app."logs" ("createdAt" DESC);

CREATE INDEX "model_index_67" ON asan_app."logs" ("admin", "createdAt" DESC);

CREATE INDEX "model_index_68" ON asan_app."logs" ("driver", "createdAt" DESC);

CREATE TABLE asan_app."loginbudgets" (
  "_id" text PRIMARY KEY,
  "count" numeric DEFAULT 0,
  "expiresAt" timestamptz,
  "__v" numeric
);

CREATE TABLE asan_app."notifications" (
  "_id" text PRIMARY KEY,
  "driver" text,
  "parent" text,
  "child" text,
  "recipientType" text CHECK (length("recipientType") > 0) NOT NULL CHECK ("recipientType" IN ('parent','driver')),
  "notificationKey" text DEFAULT '',
  "title" text CHECK (length("title") > 0) NOT NULL,
  "message" text CHECK (length("message") > 0) NOT NULL,
  "type" text DEFAULT 'general' CHECK ("type" IN ('pickup','drop','student_picked_up','student_dropped','trip_start','trip_started','return_trip_started','trip_end','trip_ended','trip_completed','trip_delayed','trip_cancelled','driver_arrived_pickup','approaching_school','driver_arrived_school','approaching_home','payment_received','morning_drop_photo_uploaded','morning_drop_verified','afternoon_pickup_photo_uploaded','afternoon_pickup_verified','driver_request_submitted','driver_request_accepted','driver_request_rejected','driver_assigned','driver_changed','delay','emergency','general')),
  "priority" text DEFAULT 'low' CHECK ("priority" IN ('low','medium','high')),
  "read" boolean DEFAULT false,
  "readAt" timestamptz,
  "meta" jsonb,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_69" ON asan_app."notifications" ("recipientType", "driver", "createdAt" DESC);

CREATE INDEX "model_index_70" ON asan_app."notifications" ("recipientType", "parent", "createdAt" DESC);

CREATE INDEX "model_index_71" ON asan_app."notifications" ("parent", "read", "createdAt" DESC);

CREATE INDEX "model_index_72" ON asan_app."notifications" ("driver", "read", "createdAt" DESC);

CREATE INDEX "model_index_73" ON asan_app."notifications" ("child", "createdAt" DESC);

CREATE INDEX "model_index_74" ON asan_app."notifications" ("notificationKey", "createdAt" DESC);

CREATE TABLE asan_app."otps" (
  "_id" text PRIMARY KEY,
  "email" text CHECK (length("email") > 0) NOT NULL,
  "otpHash" text CHECK (length("otpHash") > 0) NOT NULL,
  "purpose" text CHECK (length("purpose") > 0) NOT NULL CHECK ("purpose" IN ('login','register','driver_login','driver_register')),
  "expiresAt" timestamptz NOT NULL,
  "attempts" numeric DEFAULT 0 CHECK ("attempts" >= 0),
  "maxAttempts" numeric DEFAULT 5 CHECK ("maxAttempts" >= 1),
  "used" boolean DEFAULT false,
  "resendCount" numeric DEFAULT 0 CHECK ("resendCount" >= 0),
  "lastSentAt" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_75" ON asan_app."otps" ("email");

CREATE INDEX "model_index_76" ON asan_app."otps" ("purpose");

CREATE INDEX "model_index_77" ON asan_app."otps" ("expiresAt");

CREATE INDEX "model_index_78" ON asan_app."otps" ("used");

CREATE UNIQUE INDEX "model_index_79" ON asan_app."otps" ("email", "purpose");

CREATE TABLE asan_app."parents" (
  "_id" text PRIMARY KEY,
  "deletedAt" timestamptz,
  "isActive" boolean DEFAULT true,
  "accountSource" text DEFAULT 'individual' CHECK ("accountSource" IN ('individual','institute')),
  "instituteId" text,
  "instituteName" text DEFAULT '',
  "instituteReference" text DEFAULT '',
  "name" text CHECK (length("name") > 0) NOT NULL,
  "sessionVersion" numeric DEFAULT 0,
  "email" text CHECK (length("email") > 0) NOT NULL,
  "phone" text CHECK (length("phone") > 0) NOT NULL,
  "address" text CHECK (length("address") > 0) NOT NULL,
  "homeLocation" jsonb,
  "driverId" text,
  "driverIds" jsonb DEFAULT '[]'::jsonb,
  "fcmTokens" jsonb DEFAULT '[]'::jsonb,
  "isPlayReviewAccount" boolean DEFAULT false,
  "profilePhoto" text,
  "referralCode" text,
  "referredBy" text,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_80" ON asan_app."parents" ("accountSource");

CREATE INDEX "model_index_81" ON asan_app."parents" ("instituteId");

CREATE UNIQUE INDEX "model_index_82" ON asan_app."parents" ("email");

CREATE UNIQUE INDEX "model_index_83" ON asan_app."parents" ("phone");

CREATE INDEX "model_index_84" ON asan_app."parents" ("driverId");

CREATE TABLE asan_app."pushdeliveries" (
  "_id" text PRIMARY KEY,
  "announcementDeliveryId" text,
  "recipientType" text CHECK (length("recipientType") > 0) NOT NULL CHECK ("recipientType" IN ('parent','driver')),
  "tokens" jsonb,
  "notification" jsonb,
  "data" jsonb,
  "attempts" numeric DEFAULT 0,
  "availableAt" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" timestamptz,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_85" ON asan_app."pushdeliveries" ("availableAt");

CREATE TABLE asan_app."rejecteddrivers" (
  "_id" text PRIMARY KEY,
  "name" text CHECK (length("name") > 0) CHECK (length("name") <= 100) NOT NULL,
  "email" text CHECK (length("email") > 0) NOT NULL,
  "phone" text DEFAULT '',
  "originalDriverMongoId" text CHECK (length("originalDriverMongoId") > 0) NOT NULL,
  "originalDriverId" text,
  "rejectionReason" text CHECK (length("rejectionReason") > 0) CHECK (length("rejectionReason") >= 5) CHECK (length("rejectionReason") <= 500) NOT NULL,
  "rejectedAt" timestamptz DEFAULT CURRENT_TIMESTAMP NOT NULL,
  "reviewedBy" text CHECK (length("reviewedBy") > 0) NOT NULL,
  "emailSent" boolean DEFAULT false,
  "emailSentAt" timestamptz,
  "acknowledged" boolean DEFAULT false,
  "acknowledgedAt" timestamptz,
  "active" boolean DEFAULT true,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_86" ON asan_app."rejecteddrivers" ("email");

CREATE INDEX "model_index_87" ON asan_app."rejecteddrivers" ("originalDriverMongoId");

CREATE INDEX "model_index_88" ON asan_app."rejecteddrivers" ("originalDriverId");

CREATE INDEX "model_index_89" ON asan_app."rejecteddrivers" ("rejectedAt");

CREATE INDEX "model_index_90" ON asan_app."rejecteddrivers" ("reviewedBy");

CREATE INDEX "model_index_91" ON asan_app."rejecteddrivers" ("emailSent");

CREATE INDEX "model_index_92" ON asan_app."rejecteddrivers" ("acknowledged");

CREATE INDEX "model_index_93" ON asan_app."rejecteddrivers" ("active");

CREATE INDEX "model_index_94" ON asan_app."rejecteddrivers" ("email", "active", "rejectedAt" DESC);

CREATE INDEX "model_index_95" ON asan_app."rejecteddrivers" ("reviewedBy", "rejectedAt" DESC);

CREATE INDEX "model_index_96" ON asan_app."rejecteddrivers" ("originalDriverMongoId", "rejectedAt" DESC);

CREATE TABLE asan_app."securitychallenges" (
  "_id" text PRIMARY KEY,
  "purpose" text,
  "subject" text,
  "binding" text,
  "codeHash" text,
  "currentCodeHash" text,
  "attempts" numeric DEFAULT 0,
  "expiresAt" timestamptz NOT NULL,
  "usedAt" timestamptz,
  "__v" numeric
);

CREATE TABLE asan_app."securitydeposits" (
  "_id" text PRIMARY KEY,
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "totalDeposit" numeric DEFAULT 1000 NOT NULL,
  "availableBalance" numeric DEFAULT 1000 NOT NULL,
  "usedAmount" numeric DEFAULT 0,
  "status" text DEFAULT 'Active' CHECK ("status" IN ('Active','Low Balance','Exhausted')),
  "lastDeductedAt" timestamptz,
  "remarks" text DEFAULT '',
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_97" ON asan_app."securitydeposits" ("parentId");

CREATE TABLE asan_app."students" (
  "_id" text PRIMARY KEY,
  "deletedAt" timestamptz,
  "isActive" boolean DEFAULT true,
  "accountSource" text DEFAULT 'individual' CHECK ("accountSource" IN ('individual','institute')),
  "instituteId" text,
  "instituteName" text DEFAULT '',
  "instituteReference" text DEFAULT '',
  "name" text CHECK (length("name") > 0) NOT NULL,
  "className" text CHECK (length("className") > 0) NOT NULL,
  "schoolName" text CHECK (length("schoolName") > 0) NOT NULL,
  "parentId" text CHECK (length("parentId") > 0) NOT NULL,
  "parentName" text DEFAULT '',
  "parentPhone" text DEFAULT '',
  "pickupLocation" jsonb,
  "dropLocation" jsonb,
  "routeDistance" numeric DEFAULT 0 NOT NULL,
  "estimatedDuration" numeric DEFAULT 0,
  "driver" text,
  "status" text DEFAULT 'waiting' CHECK ("status" IN ('waiting','onboard','dropped')),
  "pickupTime" timestamptz,
  "dropTime" timestamptz,
  "active" boolean DEFAULT true,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_98" ON asan_app."students" ("accountSource");

CREATE INDEX "model_index_99" ON asan_app."students" ("instituteId");

CREATE INDEX "model_index_100" ON asan_app."students" ("parentId");

CREATE INDEX "model_index_101" ON asan_app."students" ("driver");

CREATE INDEX "model_index_102" ON asan_app."students" ("status");

CREATE INDEX "model_index_103" ON asan_app."students" ("driver", "status");

CREATE TABLE asan_app."trips" (
  "_id" text PRIMARY KEY,
  "instituteId" text,
  "instituteRouteName" text DEFAULT '',
  "instituteDriverName" text DEFAULT '',
  "instituteVehicleNumber" text DEFAULT '',
  "driverId" text CHECK (length("driverId") > 0) NOT NULL,
  "parent" text CHECK (length("parent") > 0) NOT NULL,
  "child" text CHECK (length("child") > 0) NOT NULL,
  "tripType" text CHECK (length("tripType") > 0) NOT NULL CHECK ("tripType" IN ('morning','afternoon')),
  "status" text DEFAULT 'in_transit' CHECK ("status" IN ('waiting','in_transit','completed','cancelled')),
  "pickupStatus" boolean DEFAULT false,
  "pickupTime" timestamptz,
  "dropStatus" boolean DEFAULT false,
  "dropTime" timestamptz,
  "students" jsonb,
  "totalStudents" numeric DEFAULT 0,
  "childName" text DEFAULT '',
  "route" jsonb,
  "routeDistanceKm" numeric CHECK ("routeDistanceKm" >= 0),
  "amount" numeric DEFAULT 0,
  "paymentReceived" boolean DEFAULT false,
  "paymentMethod" text CHECK ("paymentMethod" IN ('cash','upi','card')),
  "paymentReceivedAt" timestamptz,
  "startTime" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "endTime" timestamptz,
  "duration" numeric DEFAULT 0,
  "morningDrop" jsonb,
  "afternoonPickup" jsonb,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_104" ON asan_app."trips" ("instituteId");

CREATE INDEX "model_index_105" ON asan_app."trips" ("driverId");

CREATE INDEX "model_index_106" ON asan_app."trips" ("parent");

CREATE INDEX "model_index_107" ON asan_app."trips" ("child");

CREATE INDEX "model_index_108" ON asan_app."trips" ("status");

CREATE INDEX "model_index_109" ON asan_app."trips" ("driverId", "status");

CREATE INDEX "model_index_110" ON asan_app."trips" ("parent", "createdAt" DESC);

CREATE INDEX "model_index_111" ON asan_app."trips" ("child", "createdAt" DESC);

CREATE TABLE asan_app."websiteenquiries" (
  "_id" text PRIMARY KEY,
  "type" text CHECK (length("type") > 0) NOT NULL CHECK ("type" IN ('parent','driver')),
  "name" text CHECK (length("name") > 0) CHECK (length("name") <= 100) NOT NULL,
  "phone" text CHECK (length("phone") > 0) CHECK (length("phone") <= 15) NOT NULL,
  "area" text CHECK (length("area") > 0) CHECK (length("area") <= 160) NOT NULL,
  "school" text DEFAULT '' CHECK (length("school") <= 160),
  "pickupLocation" text DEFAULT '' CHECK (length("pickupLocation") <= 240),
  "dropLocation" text DEFAULT '' CHECK (length("dropLocation") <= 240),
  "preferredTransport" text DEFAULT '' CHECK ("preferredTransport" IN ('','auto','van','either')),
  "vehicleType" text DEFAULT '' CHECK ("vehicleType" IN ('','auto','van')),
  "vehicleNumber" text DEFAULT '' CHECK (length("vehicleNumber") <= 20),
  "experience" text DEFAULT '' CHECK ("experience" IN ('','0-2','3-5','5-10','10+')),
  "status" text DEFAULT 'New' CHECK ("status" IN ('New','Contacted','Closed')),
  "source" text DEFAULT 'asanrides-website',
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_112" ON asan_app."websiteenquiries" ("type");

CREATE INDEX "model_index_113" ON asan_app."websiteenquiries" ("status");

CREATE INDEX "model_index_114" ON asan_app."websiteenquiries" ("createdAt" DESC);

CREATE INDEX "model_index_115" ON asan_app."websiteenquiries" ("phone", "type", "createdAt" DESC);

CREATE TABLE asan_app."institute_demo_enquiries" (
  "_id" text PRIMARY KEY,
  "schoolName" text CHECK (length("schoolName") > 0) CHECK (length("schoolName") <= 200) NOT NULL,
  "contactName" text CHECK (length("contactName") > 0) CHECK (length("contactName") <= 120) NOT NULL,
  "email" text CHECK (length("email") > 0) CHECK (length("email") <= 254) NOT NULL,
  "phone" text CHECK (length("phone") > 0) CHECK (length("phone") <= 30) NOT NULL,
  "message" text CHECK (length("message") > 0) CHECK (length("message") <= 3000) NOT NULL,
  "status" text DEFAULT 'new' CHECK ("status" IN ('new','contacted','closed')),
  "source" text DEFAULT 'institute-landing',
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_116" ON asan_app."institute_demo_enquiries" ("createdAt" DESC);

CREATE TABLE asan_app."instituteenrollmentassets" (
  "_id" text PRIMARY KEY,
  "deletedAt" timestamptz,
  "cleanupPending" boolean DEFAULT false,
  "instituteId" text CHECK (length("instituteId") > 0) NOT NULL,
  "uploadedBy" text CHECK (length("uploadedBy") > 0) NOT NULL,
  "publicId" text CHECK (length("publicId") > 0) NOT NULL,
  "format" text,
  "field" text CHECK (length("field") > 0) NOT NULL,
  "originalName" text,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE INDEX "model_index_117" ON asan_app."instituteenrollmentassets" ("instituteId");

CREATE TABLE asan_app."institutes" (
  "_id" text PRIMARY KEY,
  "managedEnrollmentEnabled" boolean DEFAULT false,
  "driverPrefix" text,
  "driverSequence" numeric DEFAULT 0,
  "pickupMode" text DEFAULT 'door_to_door' CHECK ("pickupMode" IN ('door_to_door','route_stops')),
  "name" text CHECK (length("name") > 0) NOT NULL,
  "code" text CHECK (length("code") > 0) NOT NULL,
  "adminEmail" text CHECK (length("adminEmail") > 0) NOT NULL,
  "location" jsonb,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_118" ON asan_app."institutes" ("name");

CREATE UNIQUE INDEX "model_index_119" ON asan_app."institutes" ("code");

CREATE TABLE asan_app."institute_records" (
  "_id" text PRIMARY KEY,
  "id" text CHECK (length("id") > 0) NOT NULL,
  "module" text CHECK (length("module") > 0) NOT NULL,
  "instituteName" text DEFAULT '',
  "data" jsonb NOT NULL,
  "created" text CHECK (length("created") > 0) NOT NULL,
  "coreLink" jsonb,
  "routeDriverId" text,
  "assignmentRevision" numeric DEFAULT 0,
  "homePickupOrder" jsonb,
  "homeDropOrder" jsonb,
  "homePickupTimes" jsonb,
  "homeDropTimes" jsonb,
  "stops" jsonb,
  "deviated" boolean,
  "deviationAlert" text,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_120" ON asan_app."institute_records" ("id");

CREATE INDEX "model_index_121" ON asan_app."institute_records" ("module");

CREATE INDEX "model_index_122" ON asan_app."institute_records" ("instituteName");

CREATE TABLE asan_app."institute_users" (
  "_id" text PRIMARY KEY,
  "sessionVersion" numeric DEFAULT 0,
  "name" text CHECK (length("name") > 0) NOT NULL,
  "email" text CHECK (length("email") > 0) NOT NULL,
  "password" text CHECK (length("password") > 0) CHECK (length("password") >= 6) NOT NULL,
  "role" text DEFAULT 'Institute Admin' CHECK ("role" IN ('Institute Admin','Transport Manager','Accounts/Admin Staff','Viewer')),
  "instituteName" text DEFAULT '',
  "instituteCode" text DEFAULT '',
  "instituteLocation" jsonb,
  "lastLogin" timestamptz DEFAULT CURRENT_TIMESTAMP,
  "passwordResetTokenHash" text DEFAULT '',
  "passwordResetExpiresAt" timestamptz,
  "createdAt" timestamptz,
  "updatedAt" timestamptz,
  "__v" numeric
);

CREATE UNIQUE INDEX "model_index_123" ON asan_app."institute_users" ("email");

ALTER TABLE asan_app."adminlogs" ADD FOREIGN KEY ("adminId") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."adminlogs" ADD FOREIGN KEY ("driverId") REFERENCES asan_app."drivers" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."announcements" ADD FOREIGN KEY ("adminId") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."announcementdeliveries" ADD FOREIGN KEY ("announcementId") REFERENCES asan_app."announcements" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookings" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookings" ADD FOREIGN KEY ("renewedFromBookingId") REFERENCES asan_app."bookings" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookings" ADD FOREIGN KEY ("childId") REFERENCES asan_app."children" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookings" ADD FOREIGN KEY ("driverRequestId") REFERENCES asan_app."driverrequests" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookings" ADD FOREIGN KEY ("paymentId") REFERENCES asan_app."bookingpayments" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookingpayments" ADD FOREIGN KEY ("bookingId") REFERENCES asan_app."bookings" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."bookingpayments" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."children" ADD FOREIGN KEY ("instituteId") REFERENCES asan_app."institutes" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."children" ADD FOREIGN KEY ("activeBookingId") REFERENCES asan_app."bookings" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."children" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."childlocationchangerequests" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."childlocationchangerequests" ADD FOREIGN KEY ("childId") REFERENCES asan_app."children" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."childlocationchangerequests" ADD FOREIGN KEY ("decidedBy") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."childlocationchangerequests" ADD FOREIGN KEY ("bookingId") REFERENCES asan_app."bookings" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."drivers" ADD FOREIGN KEY ("instituteId") REFERENCES asan_app."institutes" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."drivers" ADD FOREIGN KEY ("reviewedBy") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."driverpayouts" ADD FOREIGN KEY ("invoiceId") REFERENCES asan_app."invoices" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."driverpayouts" ADD FOREIGN KEY ("bookingId") REFERENCES asan_app."bookings" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."driverpayouts" ADD FOREIGN KEY ("markedPaidBy") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."driverrequests" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."driverrequests" ADD FOREIGN KEY ("childId") REFERENCES asan_app."children" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."driverrequests" ADD FOREIGN KEY ("bookingId") REFERENCES asan_app."bookings" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."invoices" ADD FOREIGN KEY ("instituteId") REFERENCES asan_app."institutes" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."invoices" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."invoices" ADD FOREIGN KEY ("childId") REFERENCES asan_app."children" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."locations" ADD FOREIGN KEY ("driver") REFERENCES asan_app."drivers" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."locations" ADD FOREIGN KEY ("tripId") REFERENCES asan_app."trips" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."logs" ADD FOREIGN KEY ("admin") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."logs" ADD FOREIGN KEY ("driver") REFERENCES asan_app."drivers" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."notifications" ADD FOREIGN KEY ("parent") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."notifications" ADD FOREIGN KEY ("child") REFERENCES asan_app."children" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."parents" ADD FOREIGN KEY ("instituteId") REFERENCES asan_app."institutes" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."parents" ADD FOREIGN KEY ("referredBy") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."pushdeliveries" ADD FOREIGN KEY ("announcementDeliveryId") REFERENCES asan_app."announcementdeliveries" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."rejecteddrivers" ADD FOREIGN KEY ("reviewedBy") REFERENCES asan_app."admins" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."students" ADD FOREIGN KEY ("instituteId") REFERENCES asan_app."institutes" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."students" ADD FOREIGN KEY ("parentId") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."students" ADD FOREIGN KEY ("driver") REFERENCES asan_app."drivers" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."trips" ADD FOREIGN KEY ("parent") REFERENCES asan_app."parents" ("_id") DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE asan_app."trips" ADD FOREIGN KEY ("child") REFERENCES asan_app."children" ("_id") DEFERRABLE INITIALLY DEFERRED;


-- Strict GeoJSON validation. GiST point indexes support bounding-box candidate
-- selection; use spherical_distance_m for final radius filtering, never degree distance.
CREATE FUNCTION asan_app.geo_point(v jsonb) RETURNS point LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE x numeric; y numeric;
BEGIN
 IF jsonb_typeof(v) <> 'object' OR v->>'type' IS DISTINCT FROM 'Point'
 OR jsonb_typeof(v->'coordinates') IS DISTINCT FROM 'array' THEN
 RAISE EXCEPTION 'Invalid GeoJSON point' USING ERRCODE='23514'; END IF;
 IF jsonb_array_length(v->'coordinates') <> 2 THEN RAISE EXCEPTION 'Invalid coordinate pair' USING ERRCODE='23514'; END IF;
 x := (v->'coordinates'->>0)::numeric; y := (v->'coordinates'->>1)::numeric;
 IF x IS NULL OR y IS NULL OR NOT (x BETWEEN -180 AND 180 AND y BETWEEN -90 AND 90) THEN
 RAISE EXCEPTION 'Coordinates out of range' USING ERRCODE='23514'; END IF;
 RETURN point(x::float8,y::float8);
END $$;
CREATE FUNCTION asan_app.spherical_distance_m(a point,b point) RETURNS double precision
LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT 6371008.8 * 2 * asin(least(1.0,sqrt(
 power(sin(radians(b[1]-a[1])/2),2)+cos(radians(a[1]))*cos(radians(b[1]))*power(sin(radians(b[0]-a[0])/2),2))))
$$;
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_1" CHECK ((("child" #> '{name}' IS NOT NULL AND "child" #> '{name}' <> 'null'::jsonb) AND (NOT ("child" #> '{name}' IS NOT NULL AND "child" #> '{name}' <> 'null'::jsonb) OR jsonb_typeof("child" #> '{name}') = 'string') AND length("child" #>> '{name}') > 0));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_2" CHECK ((("child" #> '{age}' IS NOT NULL AND "child" #> '{age}' <> 'null'::jsonb) AND (NOT ("child" #> '{age}' IS NOT NULL AND "child" #> '{age}' <> 'null'::jsonb) OR jsonb_typeof("child" #> '{age}') = 'number') AND (NOT ("child" #> '{age}' IS NOT NULL AND "child" #> '{age}' <> 'null'::jsonb) OR ("child" #>> '{age}')::numeric >= 1) AND (NOT ("child" #> '{age}' IS NOT NULL AND "child" #> '{age}' <> 'null'::jsonb) OR ("child" #>> '{age}')::numeric <= 17)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_3" CHECK ((("child" #> '{school}' IS NOT NULL AND "child" #> '{school}' <> 'null'::jsonb) AND (NOT ("child" #> '{school}' IS NOT NULL AND "child" #> '{school}' <> 'null'::jsonb) OR jsonb_typeof("child" #> '{school}') = 'string') AND length("child" #>> '{school}') > 0));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_4" CHECK (((NOT ("child" #> '{grade}' IS NOT NULL AND "child" #> '{grade}' <> 'null'::jsonb) OR jsonb_typeof("child" #> '{grade}') = 'string')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_5" CHECK ((("route" #> '{pickup}' IS NOT NULL AND "route" #> '{pickup}' <> 'null'::jsonb) AND (NOT ("route" #> '{pickup}' IS NOT NULL AND "route" #> '{pickup}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{pickup}') = 'string') AND length("route" #>> '{pickup}') > 0));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_6" CHECK ((("route" #> '{dropoff}' IS NOT NULL AND "route" #> '{dropoff}' <> 'null'::jsonb) AND (NOT ("route" #> '{dropoff}' IS NOT NULL AND "route" #> '{dropoff}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{dropoff}') = 'string') AND length("route" #>> '{dropoff}') > 0));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_7" CHECK (((NOT ("route" #> '{pickupCoordinates,lat}' IS NOT NULL AND "route" #> '{pickupCoordinates,lat}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{pickupCoordinates,lat}') = 'number')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_8" CHECK (((NOT ("route" #> '{pickupCoordinates,lng}' IS NOT NULL AND "route" #> '{pickupCoordinates,lng}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{pickupCoordinates,lng}') = 'number')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_9" CHECK (((NOT ("route" #> '{dropoffCoordinates,lat}' IS NOT NULL AND "route" #> '{dropoffCoordinates,lat}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{dropoffCoordinates,lat}') = 'number')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_10" CHECK (((NOT ("route" #> '{dropoffCoordinates,lng}' IS NOT NULL AND "route" #> '{dropoffCoordinates,lng}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{dropoffCoordinates,lng}') = 'number')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_11" CHECK ((("route" #> '{distanceKm}' IS NOT NULL AND "route" #> '{distanceKm}' <> 'null'::jsonb) AND (NOT ("route" #> '{distanceKm}' IS NOT NULL AND "route" #> '{distanceKm}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{distanceKm}') = 'number') AND (NOT ("route" #> '{distanceKm}' IS NOT NULL AND "route" #> '{distanceKm}' <> 'null'::jsonb) OR ("route" #>> '{distanceKm}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_12" CHECK (((NOT ("route" #> '{durationMinutes}' IS NOT NULL AND "route" #> '{durationMinutes}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{durationMinutes}') = 'number') AND (NOT ("route" #> '{durationMinutes}' IS NOT NULL AND "route" #> '{durationMinutes}' <> 'null'::jsonb) OR ("route" #>> '{durationMinutes}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_13" CHECK (((NOT ("route" #> '{pickupTime}' IS NOT NULL AND "route" #> '{pickupTime}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{pickupTime}') = 'string')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_14" CHECK (((NOT ("route" #> '{schoolPickupTime}' IS NOT NULL AND "route" #> '{schoolPickupTime}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{schoolPickupTime}') = 'string')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_15" CHECK (((NOT ("quote" #> '{pricingVersion}' IS NOT NULL AND "quote" #> '{pricingVersion}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{pricingVersion}') = 'string')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_16" CHECK (((NOT ("quote" #> '{currency}' IS NOT NULL AND "quote" #> '{currency}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{currency}') = 'string')));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_17" CHECK (((NOT ("quote" #> '{vehicleType}' IS NOT NULL AND "quote" #> '{vehicleType}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{vehicleType}') = 'string') AND (NOT ("quote" #> '{vehicleType}' IS NOT NULL AND "quote" #> '{vehicleType}' <> 'null'::jsonb) OR "quote" #>> '{vehicleType}' IN ('AUTO','VAN'))));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_18" CHECK ((("quote" #> '{workingDays}' IS NOT NULL AND "quote" #> '{workingDays}' <> 'null'::jsonb) AND (NOT ("quote" #> '{workingDays}' IS NOT NULL AND "quote" #> '{workingDays}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{workingDays}') = 'number') AND (NOT ("quote" #> '{workingDays}' IS NOT NULL AND "quote" #> '{workingDays}' <> 'null'::jsonb) OR ("quote" #>> '{workingDays}')::numeric >= 1)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_19" CHECK ((("quote" #> '{childCount}' IS NOT NULL AND "quote" #> '{childCount}' <> 'null'::jsonb) AND (NOT ("quote" #> '{childCount}' IS NOT NULL AND "quote" #> '{childCount}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{childCount}') = 'number') AND (NOT ("quote" #> '{childCount}' IS NOT NULL AND "quote" #> '{childCount}' <> 'null'::jsonb) OR ("quote" #>> '{childCount}')::numeric >= 1)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_20" CHECK ((("quote" #> '{ratePerKm}' IS NOT NULL AND "quote" #> '{ratePerKm}' <> 'null'::jsonb) AND (NOT ("quote" #> '{ratePerKm}' IS NOT NULL AND "quote" #> '{ratePerKm}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{ratePerKm}') = 'number') AND (NOT ("quote" #> '{ratePerKm}' IS NOT NULL AND "quote" #> '{ratePerKm}' <> 'null'::jsonb) OR ("quote" #>> '{ratePerKm}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_21" CHECK (((NOT ("quote" #> '{dailyDistanceCharge}' IS NOT NULL AND "quote" #> '{dailyDistanceCharge}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{dailyDistanceCharge}') = 'number') AND (NOT ("quote" #> '{dailyDistanceCharge}' IS NOT NULL AND "quote" #> '{dailyDistanceCharge}' <> 'null'::jsonb) OR ("quote" #>> '{dailyDistanceCharge}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_22" CHECK ((("quote" #> '{distanceCharge}' IS NOT NULL AND "quote" #> '{distanceCharge}' <> 'null'::jsonb) AND (NOT ("quote" #> '{distanceCharge}' IS NOT NULL AND "quote" #> '{distanceCharge}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{distanceCharge}') = 'number') AND (NOT ("quote" #> '{distanceCharge}' IS NOT NULL AND "quote" #> '{distanceCharge}' <> 'null'::jsonb) OR ("quote" #>> '{distanceCharge}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_23" CHECK ((("quote" #> '{additionalChildCharge}' IS NOT NULL AND "quote" #> '{additionalChildCharge}' <> 'null'::jsonb) AND (NOT ("quote" #> '{additionalChildCharge}' IS NOT NULL AND "quote" #> '{additionalChildCharge}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{additionalChildCharge}') = 'number') AND (NOT ("quote" #> '{additionalChildCharge}' IS NOT NULL AND "quote" #> '{additionalChildCharge}' <> 'null'::jsonb) OR ("quote" #>> '{additionalChildCharge}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_24" CHECK ((("quote" #> '{rideSubtotal}' IS NOT NULL AND "quote" #> '{rideSubtotal}' <> 'null'::jsonb) AND (NOT ("quote" #> '{rideSubtotal}' IS NOT NULL AND "quote" #> '{rideSubtotal}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{rideSubtotal}') = 'number') AND (NOT ("quote" #> '{rideSubtotal}' IS NOT NULL AND "quote" #> '{rideSubtotal}' <> 'null'::jsonb) OR ("quote" #>> '{rideSubtotal}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_25" CHECK (((NOT ("quote" #> '{platformFeeRate}' IS NOT NULL AND "quote" #> '{platformFeeRate}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{platformFeeRate}') = 'number') AND (NOT ("quote" #> '{platformFeeRate}' IS NOT NULL AND "quote" #> '{platformFeeRate}' <> 'null'::jsonb) OR ("quote" #>> '{platformFeeRate}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_26" CHECK ((("quote" #> '{platformFee}' IS NOT NULL AND "quote" #> '{platformFee}' <> 'null'::jsonb) AND (NOT ("quote" #> '{platformFee}' IS NOT NULL AND "quote" #> '{platformFee}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{platformFee}') = 'number') AND (NOT ("quote" #> '{platformFee}' IS NOT NULL AND "quote" #> '{platformFee}' <> 'null'::jsonb) OR ("quote" #>> '{platformFee}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_27" CHECK ((("quote" #> '{tax}' IS NOT NULL AND "quote" #> '{tax}' <> 'null'::jsonb) AND (NOT ("quote" #> '{tax}' IS NOT NULL AND "quote" #> '{tax}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{tax}') = 'number') AND (NOT ("quote" #> '{tax}' IS NOT NULL AND "quote" #> '{tax}' <> 'null'::jsonb) OR ("quote" #>> '{tax}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_28" CHECK (((NOT ("quote" #> '{discount}' IS NOT NULL AND "quote" #> '{discount}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{discount}') = 'number') AND (NOT ("quote" #> '{discount}' IS NOT NULL AND "quote" #> '{discount}' <> 'null'::jsonb) OR ("quote" #>> '{discount}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_29" CHECK ((("quote" #> '{totalMonthly}' IS NOT NULL AND "quote" #> '{totalMonthly}' <> 'null'::jsonb) AND (NOT ("quote" #> '{totalMonthly}' IS NOT NULL AND "quote" #> '{totalMonthly}' <> 'null'::jsonb) OR jsonb_typeof("quote" #> '{totalMonthly}') = 'number') AND (NOT ("quote" #> '{totalMonthly}' IS NOT NULL AND "quote" #> '{totalMonthly}' <> 'null'::jsonb) OR ("quote" #>> '{totalMonthly}')::numeric >= 0)));
ALTER TABLE asan_app."bookings" ADD CONSTRAINT "extra_check_30" CHECK ((("quote" #> '{expiresAt}' IS NOT NULL AND "quote" #> '{expiresAt}' <> 'null'::jsonb)));
ALTER TABLE asan_app."children" ADD CONSTRAINT "extra_check_31" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("location" #> '{lat}' IS NOT NULL AND "location" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("location" #> '{lat}') = 'number') AND (NOT ("location" #> '{lat}' IS NOT NULL AND "location" #> '{lat}' <> 'null'::jsonb) OR ("location" #>> '{lat}')::numeric >= -90) AND (NOT ("location" #> '{lat}' IS NOT NULL AND "location" #> '{lat}' <> 'null'::jsonb) OR ("location" #>> '{lat}')::numeric <= 90)));
ALTER TABLE asan_app."children" ADD CONSTRAINT "extra_check_32" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("location" #> '{lng}' IS NOT NULL AND "location" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("location" #> '{lng}') = 'number') AND (NOT ("location" #> '{lng}' IS NOT NULL AND "location" #> '{lng}' <> 'null'::jsonb) OR ("location" #>> '{lng}')::numeric >= -180) AND (NOT ("location" #> '{lng}' IS NOT NULL AND "location" #> '{lng}' <> 'null'::jsonb) OR ("location" #>> '{lng}')::numeric <= 180)));
ALTER TABLE asan_app."children" ADD CONSTRAINT "extra_check_33" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("dropLocationCoords" #> '{lat}' IS NOT NULL AND "dropLocationCoords" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("dropLocationCoords" #> '{lat}') = 'number') AND (NOT ("dropLocationCoords" #> '{lat}' IS NOT NULL AND "dropLocationCoords" #> '{lat}' <> 'null'::jsonb) OR ("dropLocationCoords" #>> '{lat}')::numeric >= -90) AND (NOT ("dropLocationCoords" #> '{lat}' IS NOT NULL AND "dropLocationCoords" #> '{lat}' <> 'null'::jsonb) OR ("dropLocationCoords" #>> '{lat}')::numeric <= 90)));
ALTER TABLE asan_app."children" ADD CONSTRAINT "extra_check_34" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("dropLocationCoords" #> '{lng}' IS NOT NULL AND "dropLocationCoords" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("dropLocationCoords" #> '{lng}') = 'number') AND (NOT ("dropLocationCoords" #> '{lng}' IS NOT NULL AND "dropLocationCoords" #> '{lng}' <> 'null'::jsonb) OR ("dropLocationCoords" #>> '{lng}')::numeric >= -180) AND (NOT ("dropLocationCoords" #> '{lng}' IS NOT NULL AND "dropLocationCoords" #> '{lng}' <> 'null'::jsonb) OR ("dropLocationCoords" #>> '{lng}')::numeric <= 180)));
ALTER TABLE asan_app."childlocationchangerequests" ADD CONSTRAINT "extra_check_35" CHECK (((NOT ("proposedCoordinates" #> '{lat}' IS NOT NULL AND "proposedCoordinates" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("proposedCoordinates" #> '{lat}') = 'number')));
ALTER TABLE asan_app."childlocationchangerequests" ADD CONSTRAINT "extra_check_36" CHECK (((NOT ("proposedCoordinates" #> '{lng}' IS NOT NULL AND "proposedCoordinates" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("proposedCoordinates" #> '{lng}') = 'number')));
ALTER TABLE asan_app."childlocationchangerequests" ADD CONSTRAINT "extra_check_37" CHECK (((NOT ("proposedSchoolCoordinates" #> '{lat}' IS NOT NULL AND "proposedSchoolCoordinates" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("proposedSchoolCoordinates" #> '{lat}') = 'number')));
ALTER TABLE asan_app."childlocationchangerequests" ADD CONSTRAINT "extra_check_38" CHECK (((NOT ("proposedSchoolCoordinates" #> '{lng}' IS NOT NULL AND "proposedSchoolCoordinates" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("proposedSchoolCoordinates" #> '{lng}') = 'number')));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "extra_check_39" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("lastLocation" #> '{lat}' IS NOT NULL AND "lastLocation" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("lastLocation" #> '{lat}') = 'number') AND (NOT ("lastLocation" #> '{lat}' IS NOT NULL AND "lastLocation" #> '{lat}' <> 'null'::jsonb) OR ("lastLocation" #>> '{lat}')::numeric >= -90) AND (NOT ("lastLocation" #> '{lat}' IS NOT NULL AND "lastLocation" #> '{lat}' <> 'null'::jsonb) OR ("lastLocation" #>> '{lat}')::numeric <= 90)));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "extra_check_40" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("lastLocation" #> '{lng}' IS NOT NULL AND "lastLocation" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("lastLocation" #> '{lng}') = 'number') AND (NOT ("lastLocation" #> '{lng}' IS NOT NULL AND "lastLocation" #> '{lng}' <> 'null'::jsonb) OR ("lastLocation" #>> '{lng}')::numeric >= -180) AND (NOT ("lastLocation" #> '{lng}' IS NOT NULL AND "lastLocation" #> '{lng}' <> 'null'::jsonb) OR ("lastLocation" #>> '{lng}')::numeric <= 180)));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "extra_check_41" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("lastLocation" #> '{eta}' IS NOT NULL AND "lastLocation" #> '{eta}' <> 'null'::jsonb) OR jsonb_typeof("lastLocation" #> '{eta}') = 'string')));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "extra_check_42" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("lastLocation" #> '{speed}' IS NOT NULL AND "lastLocation" #> '{speed}' <> 'null'::jsonb) OR jsonb_typeof("lastLocation" #> '{speed}') = 'number') AND (NOT ("lastLocation" #> '{speed}' IS NOT NULL AND "lastLocation" #> '{speed}' <> 'null'::jsonb) OR ("lastLocation" #>> '{speed}')::numeric >= 0)));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "extra_check_43" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("lastLocation" #> '{heading}' IS NOT NULL AND "lastLocation" #> '{heading}' <> 'null'::jsonb) OR jsonb_typeof("lastLocation" #> '{heading}') = 'number') AND (NOT ("lastLocation" #> '{heading}' IS NOT NULL AND "lastLocation" #> '{heading}' <> 'null'::jsonb) OR ("lastLocation" #>> '{heading}')::numeric >= 0) AND (NOT ("lastLocation" #> '{heading}' IS NOT NULL AND "lastLocation" #> '{heading}' <> 'null'::jsonb) OR ("lastLocation" #>> '{heading}')::numeric <= 360)));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "extra_check_44" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("lastLocation" #> '{accuracy}' IS NOT NULL AND "lastLocation" #> '{accuracy}' <> 'null'::jsonb) OR jsonb_typeof("lastLocation" #> '{accuracy}') = 'number') AND (NOT ("lastLocation" #> '{accuracy}' IS NOT NULL AND "lastLocation" #> '{accuracy}' <> 'null'::jsonb) OR ("lastLocation" #>> '{accuracy}')::numeric >= 0)));
ALTER TABLE asan_app."locations" ADD CONSTRAINT "extra_check_45" CHECK ((("location" #> '{type}' IS NOT NULL AND "location" #> '{type}' <> 'null'::jsonb) AND (NOT ("location" #> '{type}' IS NOT NULL AND "location" #> '{type}' <> 'null'::jsonb) OR jsonb_typeof("location" #> '{type}') = 'string') AND length("location" #>> '{type}') > 0 AND (NOT ("location" #> '{type}' IS NOT NULL AND "location" #> '{type}' <> 'null'::jsonb) OR "location" #>> '{type}' IN ('Point'))));
ALTER TABLE asan_app."locations" ADD CONSTRAINT "extra_check_46" CHECK ((("location" #> '{coordinates}' IS NOT NULL AND "location" #> '{coordinates}' <> 'null'::jsonb)));
ALTER TABLE asan_app."parents" ADD CONSTRAINT "extra_check_47" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("homeLocation" #> '{type}' IS NOT NULL AND "homeLocation" #> '{type}' <> 'null'::jsonb) OR jsonb_typeof("homeLocation" #> '{type}') = 'string') AND (NOT ("homeLocation" #> '{type}' IS NOT NULL AND "homeLocation" #> '{type}' <> 'null'::jsonb) OR "homeLocation" #>> '{type}' IN ('Point'))));
ALTER TABLE asan_app."parents" ADD CONSTRAINT "extra_check_48" CHECK ("deletedAt" IS NOT NULL OR (("homeLocation" #> '{coordinates}' IS NOT NULL AND "homeLocation" #> '{coordinates}' <> 'null'::jsonb)));
ALTER TABLE asan_app."pushdeliveries" ADD CONSTRAINT "extra_check_49" CHECK (((NOT ("notification" #> '{title}' IS NOT NULL AND "notification" #> '{title}' <> 'null'::jsonb) OR jsonb_typeof("notification" #> '{title}') = 'string')));
ALTER TABLE asan_app."pushdeliveries" ADD CONSTRAINT "extra_check_50" CHECK (((NOT ("notification" #> '{body}' IS NOT NULL AND "notification" #> '{body}' <> 'null'::jsonb) OR jsonb_typeof("notification" #> '{body}') = 'string')));
ALTER TABLE asan_app."pushdeliveries" ADD CONSTRAINT "extra_check_51" CHECK (((NOT ("data" #> '{$*}' IS NOT NULL AND "data" #> '{$*}' <> 'null'::jsonb) OR jsonb_typeof("data" #> '{$*}') = 'string')));
ALTER TABLE asan_app."students" ADD CONSTRAINT "extra_check_52" CHECK ("deletedAt" IS NOT NULL OR (("pickupLocation" #> '{latitude}' IS NOT NULL AND "pickupLocation" #> '{latitude}' <> 'null'::jsonb) AND (NOT ("pickupLocation" #> '{latitude}' IS NOT NULL AND "pickupLocation" #> '{latitude}' <> 'null'::jsonb) OR jsonb_typeof("pickupLocation" #> '{latitude}') = 'number')));
ALTER TABLE asan_app."students" ADD CONSTRAINT "extra_check_53" CHECK ("deletedAt" IS NOT NULL OR (("pickupLocation" #> '{longitude}' IS NOT NULL AND "pickupLocation" #> '{longitude}' <> 'null'::jsonb) AND (NOT ("pickupLocation" #> '{longitude}' IS NOT NULL AND "pickupLocation" #> '{longitude}' <> 'null'::jsonb) OR jsonb_typeof("pickupLocation" #> '{longitude}') = 'number')));
ALTER TABLE asan_app."students" ADD CONSTRAINT "extra_check_54" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("pickupLocation" #> '{address}' IS NOT NULL AND "pickupLocation" #> '{address}' <> 'null'::jsonb) OR jsonb_typeof("pickupLocation" #> '{address}') = 'string')));
ALTER TABLE asan_app."students" ADD CONSTRAINT "extra_check_55" CHECK ("deletedAt" IS NOT NULL OR (("dropLocation" #> '{latitude}' IS NOT NULL AND "dropLocation" #> '{latitude}' <> 'null'::jsonb) AND (NOT ("dropLocation" #> '{latitude}' IS NOT NULL AND "dropLocation" #> '{latitude}' <> 'null'::jsonb) OR jsonb_typeof("dropLocation" #> '{latitude}') = 'number')));
ALTER TABLE asan_app."students" ADD CONSTRAINT "extra_check_56" CHECK ("deletedAt" IS NOT NULL OR (("dropLocation" #> '{longitude}' IS NOT NULL AND "dropLocation" #> '{longitude}' <> 'null'::jsonb) AND (NOT ("dropLocation" #> '{longitude}' IS NOT NULL AND "dropLocation" #> '{longitude}' <> 'null'::jsonb) OR jsonb_typeof("dropLocation" #> '{longitude}') = 'number')));
ALTER TABLE asan_app."students" ADD CONSTRAINT "extra_check_57" CHECK ("deletedAt" IS NOT NULL OR ((NOT ("dropLocation" #> '{address}' IS NOT NULL AND "dropLocation" #> '{address}' <> 'null'::jsonb) OR jsonb_typeof("dropLocation" #> '{address}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_58" CHECK (((NOT ("route" #> '{from}' IS NOT NULL AND "route" #> '{from}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{from}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_59" CHECK (((NOT ("route" #> '{to}' IS NOT NULL AND "route" #> '{to}' <> 'null'::jsonb) OR jsonb_typeof("route" #> '{to}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_60" CHECK (((NOT ("morningDrop" #> '{imageUrl}' IS NOT NULL AND "morningDrop" #> '{imageUrl}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{imageUrl}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_61" CHECK (((NOT ("morningDrop" #> '{publicId}' IS NOT NULL AND "morningDrop" #> '{publicId}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{publicId}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_62" CHECK (((NOT ("morningDrop" #> '{latitude}' IS NOT NULL AND "morningDrop" #> '{latitude}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{latitude}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_63" CHECK (((NOT ("morningDrop" #> '{longitude}' IS NOT NULL AND "morningDrop" #> '{longitude}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{longitude}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_64" CHECK (((NOT ("morningDrop" #> '{address}' IS NOT NULL AND "morningDrop" #> '{address}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{address}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_65" CHECK (((NOT ("morningDrop" #> '{uploadStatus}' IS NOT NULL AND "morningDrop" #> '{uploadStatus}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{uploadStatus}') = 'string') AND (NOT ("morningDrop" #> '{uploadStatus}' IS NOT NULL AND "morningDrop" #> '{uploadStatus}' <> 'null'::jsonb) OR "morningDrop" #>> '{uploadStatus}' IN ('pending','uploaded','failed'))));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_66" CHECK (((NOT ("morningDrop" #> '{distanceInMeters}' IS NOT NULL AND "morningDrop" #> '{distanceInMeters}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{distanceInMeters}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_67" CHECK (((NOT ("morningDrop" #> '{deviceInfo}' IS NOT NULL AND "morningDrop" #> '{deviceInfo}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{deviceInfo}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_68" CHECK (((NOT ("morningDrop" #> '{width}' IS NOT NULL AND "morningDrop" #> '{width}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{width}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_69" CHECK (((NOT ("morningDrop" #> '{height}' IS NOT NULL AND "morningDrop" #> '{height}' <> 'null'::jsonb) OR jsonb_typeof("morningDrop" #> '{height}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_70" CHECK (((NOT ("afternoonPickup" #> '{imageUrl}' IS NOT NULL AND "afternoonPickup" #> '{imageUrl}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{imageUrl}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_71" CHECK (((NOT ("afternoonPickup" #> '{publicId}' IS NOT NULL AND "afternoonPickup" #> '{publicId}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{publicId}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_72" CHECK (((NOT ("afternoonPickup" #> '{latitude}' IS NOT NULL AND "afternoonPickup" #> '{latitude}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{latitude}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_73" CHECK (((NOT ("afternoonPickup" #> '{longitude}' IS NOT NULL AND "afternoonPickup" #> '{longitude}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{longitude}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_74" CHECK (((NOT ("afternoonPickup" #> '{address}' IS NOT NULL AND "afternoonPickup" #> '{address}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{address}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_75" CHECK (((NOT ("afternoonPickup" #> '{uploadStatus}' IS NOT NULL AND "afternoonPickup" #> '{uploadStatus}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{uploadStatus}') = 'string') AND (NOT ("afternoonPickup" #> '{uploadStatus}' IS NOT NULL AND "afternoonPickup" #> '{uploadStatus}' <> 'null'::jsonb) OR "afternoonPickup" #>> '{uploadStatus}' IN ('pending','uploaded','failed'))));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_76" CHECK (((NOT ("afternoonPickup" #> '{distanceInMeters}' IS NOT NULL AND "afternoonPickup" #> '{distanceInMeters}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{distanceInMeters}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_77" CHECK (((NOT ("afternoonPickup" #> '{deviceInfo}' IS NOT NULL AND "afternoonPickup" #> '{deviceInfo}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{deviceInfo}') = 'string')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_78" CHECK (((NOT ("afternoonPickup" #> '{width}' IS NOT NULL AND "afternoonPickup" #> '{width}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{width}') = 'number')));
ALTER TABLE asan_app."trips" ADD CONSTRAINT "extra_check_79" CHECK (((NOT ("afternoonPickup" #> '{height}' IS NOT NULL AND "afternoonPickup" #> '{height}' <> 'null'::jsonb) OR jsonb_typeof("afternoonPickup" #> '{height}') = 'number')));
ALTER TABLE asan_app."institutes" ADD CONSTRAINT "extra_check_80" CHECK (((NOT ("location" #> '{lat}' IS NOT NULL AND "location" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("location" #> '{lat}') = 'number')));
ALTER TABLE asan_app."institutes" ADD CONSTRAINT "extra_check_81" CHECK (((NOT ("location" #> '{lng}' IS NOT NULL AND "location" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("location" #> '{lng}') = 'number')));
ALTER TABLE asan_app."institutes" ADD CONSTRAINT "extra_check_82" CHECK (((NOT ("location" #> '{address}' IS NOT NULL AND "location" #> '{address}' <> 'null'::jsonb) OR jsonb_typeof("location" #> '{address}') = 'string')));
ALTER TABLE asan_app."institute_users" ADD CONSTRAINT "extra_check_83" CHECK (((NOT ("instituteLocation" #> '{lat}' IS NOT NULL AND "instituteLocation" #> '{lat}' <> 'null'::jsonb) OR jsonb_typeof("instituteLocation" #> '{lat}') = 'number')));
ALTER TABLE asan_app."institute_users" ADD CONSTRAINT "extra_check_84" CHECK (((NOT ("instituteLocation" #> '{lng}' IS NOT NULL AND "instituteLocation" #> '{lng}' <> 'null'::jsonb) OR jsonb_typeof("instituteLocation" #> '{lng}') = 'number')));
ALTER TABLE asan_app."institute_users" ADD CONSTRAINT "extra_check_85" CHECK (((NOT ("instituteLocation" #> '{address}' IS NOT NULL AND "instituteLocation" #> '{address}' <> 'null'::jsonb) OR jsonb_typeof("instituteLocation" #> '{address}') = 'string')));
ALTER TABLE asan_app."bookingpayments" ADD CONSTRAINT "extra_check_86" CHECK (((provider <> 'coupon' AND amount >= 1) OR (provider = 'coupon' AND amount = 0 AND status = 'WAIVED' AND coalesce("paymentId",'') = '' AND "paidAt" IS NULL)));
ALTER TABLE asan_app."notifications" ADD CONSTRAINT "extra_check_87" CHECK ((("recipientType" <> 'parent' OR "parent" IS NOT NULL) AND ("recipientType" <> 'driver' OR coalesce("driver",'') <> '')));
ALTER TABLE asan_app."driverrequests" ADD CONSTRAINT "extra_check_88" CHECK ((status <> 'Assigned' OR coalesce("assignedDriverId",'') <> ''));
ALTER TABLE asan_app."children" ADD CONSTRAINT "extra_check_89" CHECK ("deletedAt" IS NOT NULL OR ((("location"->>'lat') IS NULL) = (("location"->>'lng') IS NULL)));
ALTER TABLE asan_app."children" ADD CONSTRAINT "extra_check_90" CHECK ("deletedAt" IS NOT NULL OR ((("dropLocationCoords"->>'lat') IS NULL) = (("dropLocationCoords"->>'lng') IS NULL)));

CREATE TABLE asan_app.admin_activity_events (
 "_id" text PRIMARY KEY, collection text NOT NULL, entity text NOT NULL, operation text NOT NULL CHECK(operation IN ('insert','update','replace','delete')),
 "recordId" text NOT NULL, details jsonb NOT NULL DEFAULT '{}', "changedFields" jsonb NOT NULL DEFAULT '[]', "occurredAt" timestamptz NOT NULL
);
CREATE INDEX activity_occurred_at ON asan_app.admin_activity_events("occurredAt");
CREATE TABLE asan_app.admin_email_outbox (
 "_id" text PRIMARY KEY, message jsonb NOT NULL, status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0 CHECK(attempts >= 0),
 "availableAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
 lease text, "leaseUntil" timestamptz, "sentAt" timestamptz, "lastError" text, "providerId" text
);
CREATE INDEX email_outbox_available ON asan_app.admin_email_outbox(status,"availableAt");
CREATE TABLE asan_app.admin_email_state (
 "_id" text PRIMARY KEY, "resumeToken" jsonb, "lastEventAt" timestamptz, "startAt" jsonb,
 "nextMonth" text, "coverageStartedAt" timestamptz
);
CREATE UNIQUE INDEX "review_1" ON asan_app."bookings" ("renewedFromBookingId") WHERE "renewedFromBookingId" ~ '^[0-9a-fA-F]{24}$';
CREATE UNIQUE INDEX "review_2" ON asan_app."children" ("instituteId", "instituteReference") WHERE "accountSource" = 'institute';
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "review_3" CHECK ("phone" ~ '^[6-9][0-9]{9}$');
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "review_4" CHECK ("email" ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$');
CREATE UNIQUE INDEX "review_5" ON asan_app."drivers" ("driverId") WHERE "driverId" IS NOT NULL;
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "review_6" CHECK ("location" IS NULL OR asan_app.geo_point("location") IS NOT NULL);
CREATE INDEX "geo_5" ON asan_app."drivers" USING gist (asan_app.geo_point("location"));
ALTER TABLE asan_app."drivers" ADD CONSTRAINT "review_7" CHECK ("homeLocation" IS NULL OR asan_app.geo_point("homeLocation") IS NOT NULL);
CREATE INDEX "geo_6" ON asan_app."drivers" USING gist (asan_app.geo_point("homeLocation"));
CREATE UNIQUE INDEX "review_8" ON asan_app."driverpayouts" ("invoiceId", "installment") WHERE "invoiceId" ~ '^[0-9a-fA-F]{24}$';
CREATE UNIQUE INDEX "review_9" ON asan_app."driverpayouts" ("bookingId", "installment") WHERE "bookingId" ~ '^[0-9a-fA-F]{24}$';
CREATE UNIQUE INDEX "review_10" ON asan_app."invoices" ("invoiceNumber") WHERE "invoiceNumber" IS NOT NULL;
ALTER TABLE asan_app."locations" ADD CONSTRAINT "review_11" CHECK ("location" IS NULL OR asan_app.geo_point("location") IS NOT NULL);
CREATE INDEX "geo_10" ON asan_app."locations" USING gist (asan_app.geo_point("location"));
CREATE INDEX "review_12" ON asan_app."loginbudgets" ("expiresAt");
CREATE INDEX "review_13" ON asan_app."notifications" ("createdAt");
CREATE INDEX "review_14" ON asan_app."otps" ("expiresAt");
CREATE UNIQUE INDEX "review_15" ON asan_app."parents" ("referralCode") WHERE "referralCode" IS NOT NULL;
ALTER TABLE asan_app."parents" ADD CONSTRAINT "review_16" CHECK ("homeLocation" IS NULL OR asan_app.geo_point("homeLocation") IS NOT NULL);
CREATE INDEX "geo_15" ON asan_app."parents" USING gist (asan_app.geo_point("homeLocation"));
CREATE INDEX "review_17" ON asan_app."pushdeliveries" ("expiresAt");
ALTER TABLE asan_app."rejecteddrivers" ADD CONSTRAINT "review_18" CHECK ("email" ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$');
CREATE INDEX "review_19" ON asan_app."securitychallenges" ("expiresAt");
ALTER TABLE asan_app."securitydeposits" ADD CONSTRAINT "review_20" FOREIGN KEY ("parentId") REFERENCES asan_app.parents("_id") DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX "review_21" ON asan_app."trips" (("morningDrop" #>> '{expiresAt}'));
CREATE INDEX "review_22" ON asan_app."trips" (("afternoonPickup" #>> '{expiresAt}'));
CREATE UNIQUE INDEX "review_23" ON asan_app."institutes" ("driverPrefix") WHERE "driverPrefix" IS NOT NULL;
CREATE UNIQUE INDEX "review_24" ON asan_app."institute_records" ("instituteName", "routeDriverId") WHERE "module" = 'Routes' AND "routeDriverId" IS NOT NULL;
CREATE FUNCTION asan_app.cleanup_expired(batch_size integer DEFAULT 500) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE removed bigint; total bigint := 0;
BEGIN
 IF batch_size < 1 OR batch_size > 10000 THEN RAISE EXCEPTION 'Invalid cleanup batch size'; END IF;
DELETE FROM asan_app."loginbudgets" WHERE "_id" IN (SELECT "_id" FROM asan_app."loginbudgets" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."notifications" WHERE "_id" IN (SELECT "_id" FROM asan_app."notifications" WHERE "createdAt" <= statement_timestamp() - interval '345600 seconds' ORDER BY "createdAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."otps" WHERE "_id" IN (SELECT "_id" FROM asan_app."otps" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."pushdeliveries" WHERE "_id" IN (SELECT "_id" FROM asan_app."pushdeliveries" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
DELETE FROM asan_app."securitychallenges" WHERE "_id" IN (SELECT "_id" FROM asan_app."securitychallenges" WHERE "expiresAt" <= statement_timestamp() - interval '0 seconds' ORDER BY "expiresAt" LIMIT batch_size FOR UPDATE SKIP LOCKED); GET DIAGNOSTICS removed = ROW_COUNT; total := total + removed;
RETURN total; END $$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA asan_app FROM PUBLIC;
ALTER TABLE asan_app."parents" ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE asan_app."parents" ADD CHECK ("deletedAt" IS NOT NULL OR phone IS NOT NULL);
ALTER TABLE asan_app."drivers" ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE asan_app."drivers" ADD CHECK ("deletedAt" IS NOT NULL OR phone IS NOT NULL);
CREATE VIEW asan_app."active_parents" AS SELECT * FROM asan_app."parents" WHERE "deletedAt" IS NULL;
CREATE VIEW asan_app."active_drivers" AS SELECT * FROM asan_app."drivers" WHERE "deletedAt" IS NULL;
CREATE VIEW asan_app."active_children" AS SELECT * FROM asan_app."children" WHERE "deletedAt" IS NULL;
CREATE VIEW asan_app."active_students" AS SELECT * FROM asan_app."students" WHERE "deletedAt" IS NULL;
COMMIT;
