import express from 'express';
import {registerParentBookingRoutes} from '../../../routes/parentBookingRoutes.js';

// Mount the exact application routes, not a mock HTTP response.
export function createQaBookingRouter(adapter,verifyParent){
  const router=express.Router();
  registerParentBookingRoutes(router,{verifyParent,listParentBookings:adapter.listParentBookings,renewBooking:adapter.renewBooking});
  return router;
}
