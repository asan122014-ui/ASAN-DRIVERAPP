import mongoose from 'mongoose';
import { requireIndividualParent } from '../institute/workflowPolicy.js';

// The normal backend and isolated staging mount the same HTTP handlers.
// Only their storage dependencies differ.
export function registerParentBookingRoutes(router, { verifyParent, listParentBookings, renewBooking }) {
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

  router.get("/mine", verifyParent, requireIndividualParent, async (req, res) => {
    try { const bookings = await listParentBookings(req.parent._id); return res.json({ success: true, data: bookings }); }
    catch (error) { return res.status(500).json({ success: false, message: "Unable to load bookings" }); }
  });
}
