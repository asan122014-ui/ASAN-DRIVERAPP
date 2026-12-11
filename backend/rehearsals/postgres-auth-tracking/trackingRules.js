// Pure tracking policy extracted verbatim from pinned ASAN backend 2fa5e44e58934af095cd539d52c8369b0255a503.

export function eligibleRegularChildren(children, bookings, invoices, trips, now = new Date()) {
  return children.filter(child => {
    const id = String(child._id);
    const started = trips.some(trip => String(trip.parent) === String(child.parentId) && String(trip.child) === id && trip.driverId === child.driverId && trip.status === 'in_transit' && trip.startTime && !trip.endTime);
    if (!started) return false;
    if (child.activeBookingId) return bookings.some(booking => String(booking._id) === String(child.activeBookingId) &&
      String(booking.parentId) === String(child.parentId) && booking.assignedDriverId === child.driverId &&
      booking.status === 'active' && (booking.paidAt || booking.couponAppliedAt) &&
      booking.serviceStartsAt && booking.serviceEndsAt && new Date(booking.serviceStartsAt) <= now && new Date(booking.serviceEndsAt) > now &&
      [...(booking.childIds || []), booking.childId].filter(Boolean).map(String).includes(id));
    // Legacy monthly invoice users still need their own confirmed payment and active trip.
    return invoices.some(invoice => String(invoice.childId) === id && String(invoice.parentId) === String(child.parentId) &&
      invoice.driverId === child.driverId && invoice.status === 'Paid' && invoice.paymentStatus === 'Success' && invoice.month === instituteBillingMonth(now));
  });
}

export function instituteBillingMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).formatToParts(now);
  return `${parts.find(part => part.type === 'year').value}-${parts.find(part => part.type === 'month').value}`;
}

export function childTrackingAccess(child, invoices, trips) {
  const id = String(child._id);
  const paymentConfirmed = invoices.some(invoice => String(invoice.childId) === id && invoice.status === 'Paid' && invoice.paymentStatus === 'Success');
  const trip = trips.find(item => String(item.child) === id && item.driverId === child.driverId && item.status === 'in_transit' && item.startTime && !item.endTime);
  const assigned = Boolean(child.driverId && child.assignedRouteName);
  return { paymentConfirmed, tripStarted: Boolean(trip), canTrack: assigned && paymentConfirmed && Boolean(trip), reason: !assigned ? 'assignment_pending' : !paymentConfirmed ? 'payment_required' : !trip ? 'trip_not_started' : 'live', tripId: trip?._id || null };
}
