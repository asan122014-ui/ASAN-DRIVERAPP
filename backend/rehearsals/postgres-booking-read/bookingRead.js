// Read-only PostgreSQL prototype. No production server imports this module.
const parentIdFormat = /^[a-f0-9]{24}$/;
// Preserve the legacy serialized id alias on children and driver requests.
const listSql = [
  "SELECT (b.body - ARRAY['_id','parentId','createdAt','status','childId','driverRequestId','paymentId']) ||",
  "jsonb_build_object('_id',b.id,'parentId',b.parent_id,'status',b.status,",
  "'createdAt',to_char(b.created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),",
  "'childId',CASE WHEN c.id IS NULL THEN NULL ELSE c.visible_projection || jsonb_build_object('_id',c.id,'id',c.id) END,",
  "'driverRequestId',CASE WHEN r.id IS NULL THEN NULL ELSE r.visible_projection || jsonb_build_object('_id',r.id,'id',r.id) END,",
  "'paymentId',CASE WHEN p.id IS NULL THEN NULL ELSE p.visible_projection || jsonb_build_object('_id',p.id,'amount',p.amount) END) AS booking",
  "FROM booking_probe.bookings b",
  "LEFT JOIN booking_probe.children c ON c.id=b.child_id AND c.parent_id=b.parent_id",
  "LEFT JOIN booking_probe.driver_requests r ON r.id=b.request_id AND r.parent_id=b.parent_id",
  "  AND (r.booking_id IS NULL OR r.booking_id=b.id)",
  "LEFT JOIN booking_probe.payments p ON p.id=b.payment_id AND p.parent_id=b.parent_id AND p.booking_id=b.id",
  "WHERE b.parent_id=$1",
  "ORDER BY b.created_at DESC, b.id DESC",
].join('\n');

export function createPostgresBookingReader(client) {
  if (typeof client?.query !== 'function') throw new TypeError('A PostgreSQL query client is required');
  return async function listParentBookings(parentId) {
    if (typeof parentId !== 'string' || !parentIdFormat.test(parentId)) throw new TypeError('Invalid parent account identifier');
    const { rows } = await client.query(listSql, [parentId]);
    return rows.map(row => row.booking);
  };
}

// In this prototype, the caller supplies an already authenticated Parent.
// There is no alternate sign-in path or environment-based production switch.
export function createBookingReadHandler(listParentBookings) {
  return async (req, res) => {
    const id = String(req.parent?._id ?? '');
    if (!parentIdFormat.test(id)) return res.status(401).json({ success:false, message:'Sign-in required' });
    try {
      return res.json({ success:true, data:await listParentBookings(id) });
    } catch {
      return res.status(500).json({ success:false, message:'Unable to load bookings' });
    }
  };
}
