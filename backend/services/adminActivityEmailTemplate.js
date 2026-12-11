import { activityCollections } from './adminActivityPolicy.js';

const adminUrl = 'https://admin.asanrides.com';
const labels = new Map(Object.entries(activityCollections));
const profileLabels = new Map([
  ['children', 'Child profile'], ['students', 'Student profile'],
  ['parents', 'Parent profile'], ['drivers', 'Driver profile'], ['billingsettings', 'Billing configuration'],
]);
const driverFields = new Set(['driverId', 'assignedDriverId', 'requestedDriverId', 'routeDriverId', 'driver']);
const fieldLabels = new Map([
  ['name', 'Name'], ['email', 'Contact information'], ['phone', 'Contact information'],
  ['driverId', 'Driver assignment'], ['assignedDriverId', 'Driver assignment'], ['requestedDriverId', 'Driver request'],
  ['routeDriverId', 'Driver assignment'], ['driver', 'Driver assignment'],
  ['parentId', 'Parent association'], ['parent', 'Parent association'],
  ['childId', 'Rider association'], ['childIds', 'Rider association'],
  ['bookingId', 'Booking association'], ['instituteName', 'Institute'], ['instituteId', 'Institute'],
  ['module', 'Section'], ['status', 'Status'], ['paymentStatus', 'Payment status'],
  ['amount', 'Amount'], ['totalAmount', 'Amount'], ['paidAt', 'Payment date'], ['provider', 'Payment provider'],
  ['currency', 'Currency'], ['routeId', 'Route'], ['renewalDecision', 'Renewal preference'],
  ['serviceStartsAt', 'Service dates'], ['serviceEndsAt', 'Service dates'], ['startDate', 'Start date'],
  ['action', 'Admin action'], ['adminId', 'Admin assignment'], ['admin', 'Admin assignment'],
  ['title', 'Title'], ['vehicleNumber', 'Vehicle details'], ['vehicleType', 'Vehicle details'],
  ['isActive', 'Availability'], ['pickupStatus', 'Pickup status'], ['dropStatus', 'Drop-off status'],
  ['paymentReceived', 'Payment status'], ['paymentMethod', 'Payment method'], ['paymentReceivedAt', 'Payment date'],
  ['matchingStatus', 'Matching status'], ['rejectionReason', 'Review decision'], ['type', 'Type'],
  ['school', 'School'], ['schoolName', 'School'], ['area', 'Service area'],
  ['preferredTransport', 'Transport preference'], ['contactName', 'Contact information'],
  ['data', 'Record details'], ['stops', 'Stops'], ['homePickupOrder', 'Pickup order'],
  ['homeDropOrder', 'Drop-off order'], ['assignmentRevision', 'Assignment'],
]);
const verbs = new Map([['insert', 'created'], ['update', 'updated'], ['replace', 'updated'], ['delete', 'removed']]);
const date = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
});
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true,
});
const escape = value => String(value).replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);

function formatWhen(value) {
  if (value == null || value === '') return '';
  const when = new Date(value);
  if (Number.isNaN(when.valueOf())) return '';
  return date.format(when) + ', ' + clock.format(when) + ' IST';
}

export function adminActivityEmail(activity) {
  // Field names may identify what changed, but customer values and identifiers stay in Admin.
  const type = profileLabels.get(activity.collection) || labels.get(activity.collection) || 'Record';
  const verb = verbs.get(activity.operation) || 'updated';
  const fields = Array.isArray(activity.changedFields) ? activity.changedFields : [];
  const namedChanges = [...new Set(fields.map(field => fieldLabels.get(field)).filter(Boolean))];
  const driverAssignment = verb === 'updated' &&
    (activity.collection === 'children' || activity.collection === 'students') &&
    fields.length > 0 && fields.every(field => driverFields.has(field));
  const title = driverAssignment ? 'Driver assignment updated' : type + ' ' + verb;
  const summary = driverAssignment
    ? 'The driver assignment on a ' + type.toLowerCase() + ' changed.'
    : 'The ' + type.toLowerCase() + ' was ' + verb + ' in ASAN Rides.';
  const when = formatWhen(activity.occurredAt);
  const rows = [
    ['Activity', type],
    ...(namedChanges.length && !driverAssignment ? [['What changed', namedChanges.join(', ')]] : []),
    ...(when ? [['When', when]] : []),
  ];
  const text = [
    title, '', summary, '', ...rows.map(([label, value]) => label + ': ' + value), '',
    'Review in Admin Portal: ' + adminUrl, '',
    'Internal ASAN Rides activity alert. Record details are available in the Admin Portal.',
  ].join('\n');
  const bodyRows = rows.map(([label, value]) =>
    '<tr><th scope="row" style="text-align:left;vertical-align:top;padding:10px 12px 10px 0;border-bottom:1px solid #eee9df;color:#514a3f;font-size:13px;line-height:20px;width:34%">' + escape(label) +
    '</th><td style="padding:10px 0;border-bottom:1px solid #eee9df;color:#14213d;font-size:14px;line-height:20px">' + escape(value) + '</td></tr>'
  ).join('');
  const html = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escape(title) + '</title></head>',
    '<body style="margin:0;padding:0;background:#f8f7f3;color:#14213d;font-family:Arial,Helvetica,sans-serif">',
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">' + escape(summary) + '</div>',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#f8f7f3"><tr><td align="center" style="padding:24px 14px">',
    '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:584px;background:#ffffff;border:1px solid #e9e2d4;border-radius:14px">',
    '<tr><td style="padding:19px 24px;background:#14213d;border-radius:13px 13px 0 0;color:#ffffff">',
    '<div style="font-size:17px;font-weight:bold;line-height:23px">ASAN <span style="color:#ffd400">Rides</span></div>',
    '<div style="font-size:12px;line-height:18px;color:#e3e8f1">Internal activity alert</div></td></tr>',
    '<tr><td style="padding:24px">',
    '<h1 style="margin:0 0 10px;font-size:24px;line-height:30px;color:#14213d">' + escape(title) + '</h1>',
    '<p style="margin:0 0 14px;color:#444e60;font-size:15px;line-height:23px">' + escape(summary) + '</p>',
    '<table width="100%" cellspacing="0" cellpadding="0" border="0" aria-label="Activity details" style="border-collapse:collapse">' + bodyRows + '</table>',
    '<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin-top:22px"><tr><td bgcolor="#FFD400" style="border-radius:8px">',
    '<a href="' + adminUrl + '" style="display:inline-block;padding:13px 17px;color:#14213d;font-size:14px;font-weight:bold;line-height:20px;text-decoration:none">Review in Admin Portal</a>',
    '</td></tr></table>',
    '<p style="margin:18px 0 0;color:#546071;font-size:12px;line-height:18px">This alert is for internal use. Open the Admin Portal to view the record details.</p>',
    '</td></tr></table></td></tr></table></body></html>',
  ].join('');
  return { subject: title + ' | ASAN Rides', text, html };
}
