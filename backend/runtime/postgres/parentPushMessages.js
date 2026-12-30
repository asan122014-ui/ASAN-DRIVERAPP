// Deliberately fixed, privacy-safe previews. No arbitrary row title, message, meta or token is copied to the lock screen.
const rows = [
  ["RIDE_ATTENDANCE_CONFIRM","Confirm Your Upcoming Ride","Please confirm whether you will need your next ride before 6 AM.","general"],
  ["CAPTAIN_AVAILABILITY_CONFIRMED","Captain Availability Confirmed","Your Captain has confirmed availability for your upcoming ride. Open the app for details.","general"],
  ["CAPTAIN_AVAILABILITY_UNAVAILABLE","Captain Availability Update","Your Captain has reported unavailability for your upcoming ride. Open the app for details and support.","general"],
  ["OFFICE_REQUEST_SUBMITTED","Office Ride Request Sent","Your office ride request has been received. View your request status.","driver_request_submitted"],
  ["TUITION_REQUEST_SUBMITTED","Tuition Ride Request Sent","Your tuition ride request has been received. View your request status.","driver_request_submitted"],
  [
    "BOOKING_REQUEST_SUBMITTED",
    "Ride Request Sent",
    "Your school ride request has been received. View your request status.",
    "driver_request_submitted"
  ],
  [
    "COMMUTE_REQUEST_SUBMITTED",
    "Ride Request Sent",
    "Your ride request has been received. We'll let you know when a driver is available.",
    "driver_request_submitted"
  ],
  [
    "DRIVER_ASSIGNED",
    "Driver Assigned",
    "A driver has been assigned. View your driver details.",
    "driver_assigned"
  ],
  [
    "BOOKING_DRIVER_ACCEPTED",
    "Driver Request Accepted",
    "Your driver has accepted your request. Complete payment to confirm your booking.",
    "driver_request_accepted"
  ],
  [
    "DIRECT_OFFER_DECLINED",
    "Driver Request Declined",
    "Your requested driver is unavailable. Review your booking options.",
    "driver_request_rejected"
  ],
  [
    "DIRECT_OFFER_EXPIRED",
    "Driver Request Expired",
    "Your driver request has expired. Review your booking options.",
    "driver_request_rejected"
  ],
  [
    "BOOKING_CONFIRMED",
    "Ride Booking Confirmed",
    "Your ride is confirmed. View the service start date.",
    "general"
  ],
  [
    "ROUTE_CREATED",
    "Route Created",
    "Your school ride route is ready. View your ride details.",
    "general"
  ],
  [
    "ROUTE_UPDATED",
    "Route Updated",
    "Your ride route or schedule has been updated. Review the changes.",
    "general"
  ],
  [
    "DRIVER_CHANGED",
    "Driver Changed",
    "Your ride's driver has changed. View the updated details.",
    "driver_changed"
  ],
  [
    "BOOKING_CANCELLED",
    "Booking Cancelled",
    "Your ride booking has been cancelled.",
    "general"
  ],
  [
    "COMMUTE_REQUEST_CANCELLED",
    "Booking Cancelled",
    "Your ride request has been cancelled.",
    "general"
  ],
  [
    "LOCATION_CHANGE_REQUESTED",
    "Location Change Requested",
    "Your location change request is awaiting review.",
    "general"
  ],
  [
    "LOCATION_CHANGE_APPROVED",
    "Location Change Approved",
    "Your location change has been approved. Review your updated route.",
    "general"
  ],
  [
    "LOCATION_CHANGE_DECLINED",
    "Location Change Declined",
    "Your location change could not be approved. View the details.",
    "general"
  ],
  [
    "TRIP_STARTED",
    "Driver On the Way",
    "Your driver has started the journey. View today's ride details.",
    "trip_started"
  ],
  [
    "DRIVER_APPROACHING",
    "Driver Approaching",
    "Your vehicle is approaching the pickup point. Please be ready.",
    "driver_arrived_pickup"
  ],
  [
    "DRIVER_ARRIVED_PICKUP",
    "Driver Has Arrived",
    "Your driver has reached the pickup point.",
    "driver_arrived_pickup"
  ],
  [
    "CHILD_PICKED_UP",
    "Pickup Confirmed",
    "Pickup has been recorded. Track the journey live.",
    "student_picked_up"
  ],
  [
    "APPROACHING_SCHOOL",
    "Approaching Destination",
    "Your ride is nearing its destination.",
    "approaching_school"
  ],
  [
    "DROPPED_AT_SCHOOL",
    "Arrival Confirmed",
    "Arrival has been recorded at the destination.",
    "student_dropped"
  ],
  [
    "RETURN_TRIP_STARTED",
    "Return Ride Started",
    "Your driver has started the return journey.",
    "return_trip_started"
  ],
  [
    "PICKED_UP_FROM_SCHOOL",
    "Return Pickup Confirmed",
    "Return pickup has been recorded. Track your ride live.",
    "student_picked_up"
  ],
  [
    "APPROACHING_HOME",
    "Approaching Drop-off",
    "Your vehicle is nearing the drop-off point.",
    "approaching_home"
  ],
  [
    "DROPPED_AT_HOME",
    "Drop-off Confirmed",
    "Your drop-off has been recorded.",
    "student_dropped"
  ],
  [
    "TRIP_COMPLETED",
    "Ride Completed",
    "Your scheduled ride has been completed.",
    "trip_completed"
  ],
  [
    "TRIP_DELAYED",
    "Ride Delayed",
    "Your driver is running late. Check the latest ride status.",
    "trip_delayed"
  ],
  [
    "TRIP_CANCELLED",
    "Today's Ride Cancelled",
    "Today's scheduled ride has been cancelled. View the details.",
    "trip_cancelled"
  ],
  [
    "ATTENDANCE_CONFIRM_TOMORROW",
    "Confirm Tomorrow's Ride",
    "Will your child be attending tomorrow? Confirm attendance in the app.",
    "general"
  ],
  [
    "ATTENDANCE_CONFIRMED",
    "Attendance Confirmed",
    "Attendance for tomorrow's ride has been updated.",
    "general"
  ],
  [
    "HOLIDAY_RECORDED",
    "Holiday Recorded",
    "A scheduled ride has been marked as not required. View the date.",
    "general"
  ],
  [
    "ATTENDANCE_REMINDER",
    "Attendance Reminder",
    "Please confirm tomorrow's ride before the cutoff.",
    "general"
  ],
  [
    "AFTERNOON_PICKUP_PHOTO_UPLOADED",
    "Pickup Verification Required",
    "A pickup confirmation is ready for your review.",
    "afternoon_pickup_photo_uploaded"
  ],
  [
    "MORNING_DROP_PHOTO_UPLOADED",
    "Arrival Verification Required",
    "An arrival confirmation is ready for your review.",
    "morning_drop_photo_uploaded"
  ],
  [
    "MORNING_DROP_VERIFIED",
    "Arrival Verified",
    "Your arrival confirmation has been verified.",
    "morning_drop_verified"
  ],
  [
    "AFTERNOON_PICKUP_VERIFIED",
    "Pickup Verified",
    "Your pickup confirmation has been verified.",
    "afternoon_pickup_verified"
  ],
  [
    "PAYMENT_REQUIRED",
    "Payment Required",
    "Complete your ride payment to activate your booking.",
    "general"
  ],
  [
    "PAYMENT_REMINDER",
    "Payment Reminder",
    "Your ride payment is due soon. Review the payment details.",
    "general"
  ],
  [
    "BOOKING_PAID",
    "Payment Successful",
    "Your payment has been received. Your receipt is ready.",
    "payment_received"
  ],
  [
    "PAYMENT_PENDING",
    "Payment Pending",
    "We're verifying your payment. Please do not pay again yet.",
    "general"
  ],
  [
    "PAYMENT_UNSUCCESSFUL",
    "Payment Unsuccessful",
    "Your payment could not be completed. Check its status before retrying.",
    "general"
  ],
  [
    "BOOKING_COUPON_APPLIED",
    "Coupon Applied",
    "Your coupon has been applied. View the booking confirmation.",
    "general"
  ],
  [
    "BOOKING_SERVICE_ENDING",
    "Service Renewal Reminder",
    "Your current ride service period ends soon. Review renewal options.",
    "general"
  ],
  [
    "REFUND_PROCESSED",
    "Refund Processed",
    "Your refund has been processed. View your payment details.",
    "general"
  ],
  [
    "EMERGENCY_ALERT",
    "Urgent Safety Alert",
    "An important safety update requires your immediate attention. Open the app.",
    "emergency"
  ],
  [
    "ADMIN_ANNOUNCEMENT",
    "Important Announcement",
    "A new announcement is available. Open the app to read it.",
    "general"
  ],
  [
    "ACCOUNT_SECURITY_ALERT",
    "Account Security Alert",
    "An important account activity requires your attention. Review it in the app.",
    "general"
  ],
  [
    "BOOKING_SERVICE_ENDED",
    "Ride Service Ended",
    "Your current service period has ended. Review your booking options.",
    "general"
  ],
  [
    "BOOKING_RENEWAL_CHOICE",
    "Ride Preference Saved",
    "Your renewal preference has been saved. Review your booking.",
    "general"
  ],
  [
    "INSTITUTE_ASSIGNMENT",
    "Transport Assignment Updated",
    "Your transport assignment has been updated. Review your ride details.",
    "general"
  ],
  [
    "INSTITUTE_INVOICE_PAID",
    "Payment Successful",
    "Your transport payment has been received. Your receipt is ready.",
    "payment_received"
  ],
  [
    "INSTITUTE_INVOICE_COUPON_APPLIED",
    "Coupon Applied",
    "Your transport invoice was waived. No payment was collected.",
    "general"
  ]
];
rows.push(
 ['BOOKING_RENEWAL_ACCEPTED','Captain Confirmed Renewal','Your Captain confirmed the next month. Review renewal payment when the current paid service ends.','general'],
 ['BOOKING_RENEWAL_DECLINED','Captain Not Continuing','Your Captain will not continue next month. Open your ride to find another Captain using the saved details.','general'],
 ['BOOKING_RENEWAL_EXPIRED','Captain Not Continuing','The seven-day renewal offer expired without confirmation. Open your ride to find another Captain using the saved details.','general']);
const previews = Object.freeze(Object.fromEntries(rows.map(([key,title,body,type])=>[key,Object.freeze({title,body,type})])));
const fallback = Object.freeze({title:'ASAN Rides',body:'You have a new ride or account update. Open ASAN Rides to view it.',type:'general'});
export function parentPushPreview(key){return typeof key==='string'&&Object.hasOwn(previews,key)?previews[key]:fallback;}
export const parentNotificationKeys=Object.freeze(Object.keys(previews));
