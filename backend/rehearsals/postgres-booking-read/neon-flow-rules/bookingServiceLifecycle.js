export function serviceHasEnded(booking, now = new Date()) {
  return booking.status === 'expired' || (booking.serviceEndsAt && new Date(booking.serviceEndsAt).getTime() <= now.getTime());
}
export function isPaidService(booking) {
  return Boolean(booking.paidAt || booking.couponAppliedAt);
}
