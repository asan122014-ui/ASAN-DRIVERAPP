// Only allowlisted, privacy-safe templates are sent to lock screens. Details stay in the authenticated inbox.
const messages = [
  ["CAPTAIN_NEARBY_RIDE_REQUEST","New nearby ride request","A nearby school ride is available. Respond before another Captain accepts.","driver_request_submitted"],
  ["CAPTAIN_AVAILABILITY_CONFIRM","Confirm Your Availability","Confirm whether you are available for your next duty before 6 AM.","general"],
  ["CAPTAIN_CUSTOMER_COMING","Customer Attendance Confirmed","A customer has confirmed their upcoming ride. Review the attendance list before duty.","general"],
  ["CAPTAIN_CUSTOMER_NOT_COMING","Customer Attendance Update","A customer reported that they will not be coming. Review the attendance list before duty.","general"],
  [
    "CAPTAIN_APPLICATION_SUBMITTED",
    "Application Submitted",
    "Your Captain application has been submitted. We’ll notify you once the review is complete.",
    "general"
  ],
  [
    "CAPTAIN_ACCOUNT_APPROVED",
    "Account Approved",
    "Your Captain account is approved. You can now receive ride requests and manage your duties.",
    "general"
  ],
  [
    "CAPTAIN_APPLICATION_UPDATE_REQUIRED",
    "Application Update Required",
    "Your application requires additional information. Open the app to review the next steps.",
    "general"
  ],
  [
    "CAPTAIN_APPLICATION_NOT_APPROVED",
    "Application Not Approved",
    "Your application review is complete. Open the app to view the decision and next steps.",
    "general"
  ],
  [
    "CAPTAIN_DOCUMENT_RENEWAL",
    "Document Renewal Reminder",
    "One of your vehicle or driver documents needs renewal. Review your profile to keep your account up to date.",
    "general"
  ],
  [
    "CAPTAIN_NEW_RIDE_REQUEST",
    "New Ride Request",
    "You have a new ride request. Review the details and respond.",
    "driver_request_submitted"
  ],
  [
    "CAPTAIN_REQUEST_ACCEPTED",
    "Ride Request Accepted",
    "Your acceptance has been recorded. We’ll notify you when the booking is confirmed.",
    "driver_request_accepted"
  ],
  [
    "CAPTAIN_REQUEST_DECLINED",
    "Ride Request Declined",
    "Your decision has been recorded. The request is no longer assigned to you.",
    "driver_request_rejected"
  ],
  [
    "CAPTAIN_REQUEST_EXPIRED",
    "Ride Request Expired",
    "A ride request expired before you responded. Check available requests in the app.",
    "driver_request_rejected"
  ],
  [
    "CAPTAIN_REQUEST_CANCELLED",
    "Ride Request Cancelled",
    "A customer has cancelled a pending ride request. No action is needed.",
    "general"
  ],
  [
    "CAPTAIN_BOOKING_CONFIRMED",
    "Ride Booking Confirmed",
    "A new booking has been confirmed. Review the service details and pickup schedule.",
    "driver_assigned"
  ],
  [
    "CAPTAIN_ROUTE_ASSIGNED",
    "Route Assigned",
    "A new route has been assigned to you. Open My Trips to view your schedule.",
    "driver_assigned"
  ],
  [
    "CAPTAIN_ROUTE_UPDATED",
    "Route Updated",
    "Your assigned route has changed. Review the updated pickup and drop details.",
    "driver_changed"
  ],
  [
    "CAPTAIN_CUSTOMER_ADDED",
    "Customer Added",
    "A new customer has been added to your route. Check the updated customer list.",
    "general"
  ],
  [
    "CAPTAIN_CUSTOMER_REMOVED",
    "Customer Removed",
    "A customer is no longer assigned to your route. Review your updated schedule.",
    "general"
  ],
  [
    "CAPTAIN_UPCOMING_DUTY",
    "Upcoming Duty",
    "Your next duty is scheduled to begin soon. Get ready for your assigned trips.",
    "general"
  ],
  [
    "CAPTAIN_DUTY_SCHEDULE_UPDATED",
    "Duty Schedule Updated",
    "Your duty timings have changed. Open My Trips to review the new schedule.",
    "general"
  ],
  [
    "CAPTAIN_ATTENDANCE_UPDATED",
    "Attendance Updated",
    "A customer’s attendance status has changed. Review your customer list before starting duty.",
    "general"
  ],
  [
    "CAPTAIN_HOLIDAY_RECORDED",
    "Holiday Recorded",
    "A customer will not require transport on a scheduled day. Check your updated route.",
    "general"
  ],
  [
    "CAPTAIN_TODAY_RIDE_CANCELLED",
    "Today’s Ride Cancelled",
    "A scheduled ride has been cancelled for today. Review your remaining pickups.",
    "trip_cancelled"
  ],
  [
    "CAPTAIN_DUTY_STARTED",
    "Duty Started",
    "Your duty has started. Follow your assigned pickup sequence.",
    "trip_started"
  ],
  [
    "CAPTAIN_PICKUP_CONFIRMED",
    "Pickup Confirmed",
    "A pickup has been successfully recorded. Continue to your next assigned stop.",
    "pickup"
  ],
  [
    "CAPTAIN_DROPOFF_CONFIRMED",
    "Drop-off Confirmed",
    "A drop-off has been successfully recorded. Review your remaining stops.",
    "drop"
  ],
  [
    "CAPTAIN_VERIFICATION_REQUIRED",
    "Verification Required",
    "A pickup or drop-off requires additional verification. Open the app when safely parked.",
    "general"
  ],
  [
    "CAPTAIN_DUTY_COMPLETED",
    "Duty Completed",
    "Your duty has been completed. Check your trip summary.",
    "trip_completed"
  ],
  [
    "CAPTAIN_BOOKING_PAYMENT_RECEIVED",
    "Booking Payment Received",
    "A customer’s booking payment has been confirmed. View the associated service in Payments.",
    "payment_received"
  ],
  [
    "CAPTAIN_SERVICE_RENEWED",
    "Service Renewed",
    "A customer has renewed their transport service. Review the updated service period.",
    "payment_received"
  ],
  [
    "CAPTAIN_PAYOUT_SCHEDULED",
    "Payout Scheduled",
    "A new payout instalment is scheduled. View the amount and expected payout date in Payments.",
    "general"
  ],
  [
    "CAPTAIN_PAYOUT_PROCESSED",
    "Payout Processed",
    "Your payout has been marked paid. View the amount, date and receipt in Payments.",
    "general"
  ],
  [
    "CAPTAIN_PAYOUT_DELAYED",
    "Payout Delayed",
    "A scheduled payout has not completed on time. Check Payments for the latest status.",
    "general"
  ],
  [
    "CAPTAIN_PAYMENT_UPDATE",
    "Payment Update",
    "A booking or payout requires review. Open Payments for more information.",
    "general"
  ],
  [
    "CAPTAIN_RIDE_DELAY_REPORTED",
    "Ride Delay Reported",
    "A delay has been recorded for your duty. Review the trip status when safely parked.",
    "trip_delayed"
  ],
  [
    "CAPTAIN_URGENT_SAFETY_ALERT",
    "Urgent Safety Alert",
    "An urgent safety update requires your attention. Stop safely before checking the app.",
    "emergency"
  ],
  [
    "ADMIN_ANNOUNCEMENT",
    "Important Announcement",
    "A new announcement from the ASAN team is available. Open the app to read it.",
    "general"
  ],
  [
    "CAPTAIN_SUPPORT_UPDATE",
    "Support Update",
    "There is an update to your support request. Open Help & Support for details.",
    "general"
  ],
  [
    "CAPTAIN_ACCOUNT_SECURITY_ALERT",
    "Account Security Alert",
    "An important security change was detected on your account. Open the app to review it.",
    "general"
  ]
];
messages.push(['CAPTAIN_RENEWAL_OFFER','Monthly Renewal Offer','A current customer’s ride is due for renewal. Accept or decline before the service period ends.','general']);
const byKey = new Map(messages.map(([key,title,body,type])=>[key,Object.freeze({title,body,type})]));
export const captainNotificationKeys=Object.freeze([...byKey.keys()]);
const aliases=new Map([['BOOKING_PAID','CAPTAIN_BOOKING_PAYMENT_RECEIVED'],['BOOKING_COUPON_APPLIED','CAPTAIN_BOOKING_CONFIRMED']]);
const fallback=Object.freeze({title:'ASAN Rides Captain',body:'A new update is available. Open the app for details.',type:'general'});
export function captainPushPreview(key){return byKey.get(aliases.get(key)??key)??fallback;}
