import {createHash, randomBytes} from 'node:crypto';
import express from 'express';
import bcrypt from 'bcryptjs';
import {createPostgresInstituteInvitations} from './instituteInvitations.js';
import {createInstituteSelfSignup} from './instituteSelfSignup.js';
import {createInstituteRegistrationReview} from './instituteRegistrationReview.js';

const roles = new Set(['Institute Admin', 'Transport Manager', 'Accounts/Admin Staff', 'Viewer']);
const adminRoles = new Set(['superadmin', 'reviewer']);
const problem = (message, status = 400) => Object.assign(new Error(message), {status});
const hold = (message, code) => Object.assign(problem(message,503), {code, publicMessage:true});
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const normalizeEmail = input => typeof input === 'string' && input.length <= 254 ? input.trim().toLowerCase() : '';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const validPassword = (value, minimum = 8) => typeof value === 'string' && value.length >= minimum && Buffer.byteLength(value, 'utf8') <= 72;
const validLoginPassword = value => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const invalidLogin = () => problem('Invalid email or password.', 401);
const dummyPasswordHash = '$2b$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';
async function comparePassword(value, hash) {
  const recognized = typeof hash === 'string' && /^\$2[aby]\$(10|11|12|13|14)\$[./A-Za-z0-9]{53}$/.test(hash);
  const matched = await bcrypt.compare(value, recognized ? hash : dummyPasswordHash).catch(() => false);
  return recognized && matched;
}
const genericReset = 'If an account exists for this email, a reset link has been sent.';
const bearer = req => {
  const header = req.get('authorization') ?? '';
  const match = /^Bearer\s+([^\s]+)$/i.exec(header);
  if (!match || match[1].length > 8192) throw problem('Sign in again.', 401);
  return match[1];
};
const safeAdmin = row => ({_id: row._id, id: row._id, email: row.email, role: row.role, isActive: row.isActive, sessionVersion: Number(row.sessionVersion), lastLoginAt: row.lastLoginAt ?? null, createdAt: row.createdAt ?? null, updatedAt: row.updatedAt ?? null});
const safeInstitute = row => ({id: row._id, _id: row._id, name: row.name, email: row.email, role: row.role, instituteName: row.instituteName, instituteId: row.currentInstituteId, instituteCode: row.role === 'Institute Admin' ? row.instituteCode : '', instituteLocation: row.currentLocation ?? row.instituteLocation ?? null, sessionVersion: Number(row.sessionVersion)});

/** SQL-only, opt-in authentication. No timers, default providers or env loading. */
export function createPostgresStaffAuth(database, {sessions, otp, deliverReset, resetOrigin, invitations:invitationConfig, selfSignup:selfSignupConfig, registrationReview:reviewConfig, now = () => Date.now(), providerTimeoutMs = 10000} = {}) {
  if (!database?.query || !database?.connect) throw new TypeError('A PostgreSQL pool is required');
  if (!sessions) throw new TypeError('PostgreSQL sessions are required');
  if (!Number.isInteger(providerTimeoutMs) || providerTimeoutMs < 1 || providerTimeoutMs > 30000) throw new TypeError('Invalid provider timeout');
  const adminRouter = express.Router(), instituteRouter = express.Router();
  const invitations=invitationConfig?createPostgresInstituteInvitations(database,{...invitationConfig,sessions,otp,now}):null;
  if(reviewConfig!==undefined&&reviewConfig!==true)throw new TypeError('School registration review requires an explicit enabled gate');
  if(reviewConfig&&selfSignupConfig)throw new TypeError('Conflicting school authority providers');
  const review=reviewConfig?createInstituteRegistrationReview(database,{otp,now}):null;
  if(review)selfSignupConfig={resolveVerifiedOwner:review.resolveVerifiedOwner};
  const selfSignup=selfSignupConfig?createInstituteSelfSignup(database,{...selfSignupConfig,sessions,otp,now}):null;
  const invitationService=()=>{if(!invitations)throw hold('Verified institute invitations are not configured.','POSTGRES_INSTITUTE_REGISTRATION_HOLD');return invitations;};
  let origin;
  if (resetOrigin !== undefined) {
    const url = new URL(resetOrigin);
    if (url.protocol !== 'https:' || url.username || url.password || url.origin !== resetOrigin) throw new TypeError('An explicit HTTPS reset origin is required');
    origin = url.origin;
  }
  async function transaction(work) {
    const client = await database.connect();
    try { await client.query('BEGIN'); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async function reserveBudget(scope, key, limit, client = database) {
    const window = 900000, slot = Math.floor(now() / window);
    const row = (await client.query('INSERT INTO asan_app.loginbudgets ("_id",count,"expiresAt") VALUES ($1,1,$2) ON CONFLICT ("_id") DO UPDATE SET count=asan_app.loginbudgets.count+1 RETURNING count', [digest('staff:' + scope + ':' + key + ':' + slot), new Date((slot + 2) * window)])).rows[0];
    return Number(row.count) <= limit;
  }
  async function rate(req, scope, account, accountLimit = 10) {
    // Use trusted Express client identity, never request-supplied forwarded headers.
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const clientOK = await reserveBudget(scope + ':client', ip, 40);
    const accountOK = await reserveBudget(scope + ':account', account, accountLimit);
    if (!clientOK || !accountOK) throw problem('Too many attempts. Please wait 15 minutes.', 429);
  }
  async function audit(client, adminId, action, message, metadata = {}) {
    await client.query('INSERT INTO asan_app.adminlogs ("_id","adminId",action,message,metadata,"createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6,$6)', [randomBytes(12).toString('hex'), adminId, action, message, JSON.stringify(metadata), new Date(now())]);
  }
  async function currentAdmin(id, client = database, lock = false) {
    const row = (await client.query('SELECT * FROM asan_app.admins WHERE "_id"=$1' + (lock ? ' FOR UPDATE' : ''), [String(id)])).rows[0];
    if (!row || (row.sessionVersion === null || row.sessionVersion === undefined || !Number.isSafeInteger(Number(row.sessionVersion)) || Number(row.sessionVersion) < 0)) throw problem('Sign in again.', 401);
    if (row.isActive !== true || !adminRoles.has(row.role)) throw problem('Admin access is restricted.', 403);
    return row;
  }
  async function currentInstitute(id, client = database, lock = false) {
    const row = (await client.query('SELECT u.*,i."_id" AS "currentInstituteId",i.location AS "currentLocation" FROM asan_app.institute_users u JOIN asan_app.institutes i ON i.name=u."instituteName" AND i.code=u."instituteCode" WHERE u."_id"=$1' + (lock ? ' FOR UPDATE OF u,i' : ''), [String(id)])).rows[0];
    if (!row || (row.sessionVersion === null || row.sessionVersion === undefined || !Number.isSafeInteger(Number(row.sessionVersion)) || Number(row.sessionVersion) < 0)) throw problem('Institute membership is unavailable.', 403);
    if (row.isActive !== true || row.deletedAt || !roles.has(row.role)) throw problem('Institute access is restricted.', 403);
    return row;
  }
  // These delegates use the shared session implementation; no second signer or legacy fallback.
  async function issue(kind, accountId, client) { return sessions.issueAccess({kind, accountId}, client); }
  async function authenticateAdmin(token) {
    const actor = await sessions.verifyAccess(token, {kind: 'admin'});
    const row = await currentAdmin(actor.id ?? actor._id);
    if (Number(actor.sessionVersion) !== Number(row.sessionVersion) || actor.role !== row.role) throw problem('Sign in again.', 401);
    return safeAdmin(row);
  }
  async function authenticateInstitute(token) {
    const actor = await sessions.verifyAccess(token, {kind: 'institute'});
    const row = await currentInstitute(actor.id ?? actor._id);
    if (Number(actor.sessionVersion) !== Number(row.sessionVersion) || actor.instituteId !== row.currentInstituteId || actor.instituteName !== row.instituteName || actor.role !== row.role) throw problem('Sign in again.', 401);
    return safeInstitute(row);
  }
  const handle = fn => async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (error) {
      const status = error.code === '23505' ? 409 : Number.isInteger(error.status) ? error.status : Number.isInteger(error.statusCode) ? error.statusCode : 503;
      if (status === 429) res.set('Retry-After', '900');
      res.status(status).json({success: false, ...(error.publicMessage ? {code:error.code} : {}), message: error.publicMessage ? error.message : status === 409 && error.code === '23505' ? 'This account already exists.' : status === 503 ? 'Authentication is temporarily unavailable.' : error.message});
    }
  };
  const requireAdmin = handle(async (req, _res, next) => { req.admin = await authenticateAdmin(bearer(req)); next(); });
  const requireInstitute = handle(async (req, _res, next) => { req.user = await authenticateInstitute(bearer(req)); next(); });

  adminRouter.post('/login', handle(async (req, res) => {
    const email = normalizeEmail(req.body?.email), password = req.body?.password;
    if (!emailPattern.test(email) || !validLoginPassword(password)) throw problem('Enter valid login details.');
    await rate(req, 'admin-login', email);
    if (!otp?.startChallenge || !otp?.consumeChallenge) throw problem('Admin verification is not configured.', 503);
    const candidate = (await database.query('SELECT * FROM asan_app.admins WHERE email=$1', [email])).rows[0];
    if (!await comparePassword(password, candidate?.password)) throw invalidLogin();
    await currentAdmin(candidate._id);
    const binding = digest(candidate.password + ':' + Number(candidate.sessionVersion));
    if (!req.body.challengeId) {
      const {challengeId} = await otp.startChallenge({purpose: 'admin-login', subject: candidate._id, binding, email});
      return res.json({success: true, mfaRequired: true, challengeId, message: 'Enter the code sent to your admin email.'});
    }
    const result = await otp.consumeChallenge({email, id: req.body.challengeId, purpose: 'admin-login', subject: candidate._id, binding, otp: req.body.otp}, async client => {
      const row = await currentAdmin(candidate._id, client, true);
      if (row.password !== candidate.password || Number(row.sessionVersion) !== Number(candidate.sessionVersion)) throw problem('Account changed. Sign in again.', 401);
      const updated = (await client.query('UPDATE asan_app.admins SET "lastLoginAt"=$2,"updatedAt"=$2 WHERE "_id"=$1 RETURNING *', [row._id, new Date(now())])).rows[0];
      const session = await issue('admin', row._id, client);
      await audit(client, row._id, 'ADMIN_LOGIN', 'Admin signed in', {role: row.role});
      return {session, row: updated};
    });
    if (!result) throw problem('Invalid or expired verification code.', 401);
    res.json({success: true, message: 'Admin logged in successfully', token: typeof result.session === 'string' ? result.session : result.session.token, data: safeAdmin(result.row)});
  }));
  adminRouter.get('/me', requireAdmin, handle(async (req, res) => res.json({success: true, data: req.admin})));
  adminRouter.post(['/logout', '/revoke-all-sessions'], requireAdmin, handle(async (req, res) => {
    await rate(req, 'admin-logout', req.admin.id, 30);
    await transaction(async client => {
      const row = await currentAdmin(req.admin.id, client, true);
      if (Number(row.sessionVersion) !== req.admin.sessionVersion) throw problem('Sign in again.', 401);
      await client.query('UPDATE asan_app.admins SET "sessionVersion"="sessionVersion"+1,"updatedAt"=$2 WHERE "_id"=$1', [row._id, new Date(now())]);
      await audit(client, row._id, 'ADMIN_LOGOUT', 'Admin signed out');
    });
    res.json({success: true, message: 'Admin logged out successfully'});
  }));
  adminRouter.post('/create', requireAdmin, handle(async (req, res) => {
    if (req.admin.role !== 'superadmin') throw problem('Super Admin access required.', 403);
    const email = normalizeEmail(req.body?.email), password = req.body?.password, role = req.body?.role ?? 'reviewer';
    if (!emailPattern.test(email) || !validPassword(password) || !adminRoles.has(role)) throw problem('Use a valid email, role, and password of at least 8 characters (at most 72 UTF-8 bytes).');
    await rate(req, 'admin-create', req.admin.id);
    const hashed = await bcrypt.hash(password, 12);
    const result = await transaction(async client => {
      const actor = await currentAdmin(req.admin.id, client, true);
      if (actor.role !== 'superadmin' || Number(actor.sessionVersion) !== req.admin.sessionVersion) throw problem('Super Admin access required.', 403);
      const row = (await client.query('INSERT INTO asan_app.admins ("_id",email,password,role,"isActive","sessionVersion","createdAt","updatedAt") VALUES ($1,$2,$3,$4,true,1,$5,$5) RETURNING *', [randomBytes(12).toString('hex'), email, hashed, role, new Date(now())])).rows[0];
      await audit(client, actor._id, 'ADMIN_CREATED', 'Admin account created', {createdAdminId: row._id, createdAdminRole: row.role});
      return safeAdmin(row);
    });
    res.status(201).json({success: true, message: 'Admin created successfully', data: result});
  }));
  // No new public admin reset/registration endpoint is invented.
  adminRouter.post('/institute-invitations',requireAdmin,handle(async(req,res)=>{
    await rate(req,'institute-owner-invite',req.admin.id,10);
    res.status(201).json(await invitationService().createOwner(req.admin,req.body));
  }));
  adminRouter.get('/institute-invitations',requireAdmin,handle(async(req,res)=>res.json(await invitationService().listOwner(req.admin))));
  adminRouter.post('/institute-invitations/:id/revoke',requireAdmin,handle(async(req,res)=>res.json(await invitationService().revokeOwner(req.admin,req.params.id))));

  if(review){
    instituteRouter.post('/auth/school-requests/send-otp',handle(async(req,res)=>{
      await rate(req,'school-review-otp',normalizeEmail(req.body?.email),5);
      res.json(await review.sendOtp(req.body));
    }));
    instituteRouter.post('/auth/school-requests',handle(async(req,res)=>{
      await rate(req,'school-review-submit',normalizeEmail(req.body?.email),8);
      res.status(201).json(await review.submit(req.body));
    }));
    adminRouter.get('/school-requests',requireAdmin,handle(async(req,res)=>res.json(await review.list(req.admin,req.query.status))));
    adminRouter.post('/school-requests/:id/decision',requireAdmin,handle(async(req,res)=>res.json(await review.decide(req.admin,req.params.id,req.body))));
  }
  adminRouter.use((_req, res) => res.status(404).json({success: false, message: 'Unknown admin account endpoint.'}));
  instituteRouter.get('/auth/status', (_req, res) => res.json({configured: true, roles: [...roles], registrationAvailable:Boolean(invitations||selfSignup),selfRegistrationAvailable:Boolean(selfSignup),schoolReviewAvailable:Boolean(review),invitationRequired:!selfSignup}));
  instituteRouter.get('/institutes', handle(async (_req, res) => {
    const rows = (await database.query('SELECT DISTINCT i.name,i.location FROM asan_app.institutes i JOIN asan_app.institute_users u ON u."instituteName"=i.name AND u."instituteCode"=i.code WHERE u."isActive"=true AND u."deletedAt" IS NULL ORDER BY i.name LIMIT 200')).rows;
    res.json({institutes: rows.map(row => row.name), instituteDetails: rows});
  }));
  instituteRouter.get('/institutes/verify/:code', handle(async (req, res) => {
    await rate(req, 'institute-verify', '', 30);
    throw hold('Institute code verification is held until the approved invitation flow is available.', 'POSTGRES_INSTITUTE_INVITATION_HOLD');
  }));
  instituteRouter.post('/auth/signup', handle(async (req, res) => {
    await rate(req, 'institute-signup', normalizeEmail(req.body?.email));
    if(selfSignup&&req.body?.invitationToken===undefined){res.status(201).json(await selfSignup.signup(req.body));return;}
    if(!invitations)throw hold('Institute registration requires verified ownership or an approved invitation. Registration is held until that flow is available.', 'POSTGRES_INSTITUTE_REGISTRATION_HOLD');
    res.status(201).json(await invitations.signup(req.body));
  }));
  instituteRouter.post('/auth/send-signup-otp',handle(async(req,res)=>{
    await rate(req,'institute-signup-otp',normalizeEmail(req.body?.email),5);
    if(selfSignup&&req.body?.invitationToken===undefined){res.json(await selfSignup.sendOtp(req.body));return;}
    res.json(await invitationService().sendOtp(req.body));
  }));
  instituteRouter.post('/auth/invitations/inspect',handle(async(req,res)=>{
    await rate(req,'institute-invitation-inspect','',30);
    res.json(await invitationService().inspect(req.body));
  }));
  instituteRouter.post('/auth/invitations',requireInstitute,handle(async(req,res)=>{
    await rate(req,'institute-staff-invite',req.user.id,10);
    res.status(201).json(await invitationService().inviteStaff(req.user,req.body));
  }));
  instituteRouter.get('/auth/invitations',requireInstitute,handle(async(req,res)=>res.json(await invitationService().listStaff(req.user))));
  instituteRouter.post('/auth/invitations/:id/revoke',requireInstitute,handle(async(req,res)=>res.json(await invitationService().revokeStaff(req.user,req.params.id))));
  instituteRouter.post('/auth/sign-in', handle(async (req, res) => {
    const email = normalizeEmail(req.body?.email), password = req.body?.password;
    if (!emailPattern.test(email) || !validLoginPassword(password)) throw problem('Enter valid login details.');
    await rate(req, 'institute-login', email);
    const candidate = (await database.query('SELECT * FROM asan_app.institute_users WHERE email=$1', [email])).rows[0];
    if (!await comparePassword(password, candidate?.password)) throw invalidLogin();
    const result = await transaction(async client => {
      const row = await currentInstitute(candidate._id, client, true);
      if (row.password !== candidate.password) throw problem('Account changed. Sign in again.', 401);
      await client.query('UPDATE asan_app.institute_users SET "lastLogin"=$2,"updatedAt"=$2 WHERE "_id"=$1', [row._id, new Date(now())]);
      return {session: await issue('institute', row._id, client), user: safeInstitute(row)};
    });
    res.json({token: typeof result.session === 'string' ? result.session : result.session.token, user: result.user});
  }));
  instituteRouter.post('/auth/forgot-password', handle(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    if (!emailPattern.test(email)) throw problem('Enter a valid email address.');
    await rate(req, 'institute-forgot', email, 5);
    if (!origin || typeof deliverReset !== 'function') throw problem('Password recovery is not configured.', 503);
    const row = (await database.query('SELECT * FROM asan_app.institute_users WHERE email=$1 AND "isActive"=true AND "deletedAt" IS NULL', [email])).rows[0];
    if (!row) return res.json({message: genericReset});
    try { await currentInstitute(row._id); } catch { return res.json({message: genericReset}); }
    const token = randomBytes(32).toString('hex'), hash = digest(token);
    const staged = await database.query('UPDATE asan_app.institute_users SET "passwordResetTokenHash"=$2,"passwordResetExpiresAt"=NULL,"updatedAt"=$3 WHERE "_id"=$1 AND password=$4 AND "sessionVersion"=$5 AND "isActive"=true AND "deletedAt" IS NULL', [row._id, hash, new Date(now()), row.password, row.sessionVersion]);
    if (staged.rowCount !== 1) return res.json({message: genericReset});
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(problem('Delivery timed out.', 503)); }, providerTimeoutMs); });
      const receipt = await Promise.race([deliverReset({email, name: row.name, resetUrl: origin + '/?reset=' + token, idempotencyKey: 'institute-password-reset:' + hash, signal: controller.signal}), timeout]);
      if (receipt?.accepted !== true || typeof receipt.id !== 'string' || !receipt.id.trim()) throw problem('Delivery unconfirmed.', 503);
      // Only the exact attempt may activate its link; delayed completions cannot replace a newer request.
      await database.query('UPDATE asan_app.institute_users SET "passwordResetExpiresAt"=$3 WHERE "_id"=$1 AND "passwordResetTokenHash"=$2 AND password=$4 AND "sessionVersion"=$5 AND "isActive"=true AND "deletedAt" IS NULL', [row._id, hash, new Date(now() + 900000), row.password, row.sessionVersion]);
    } catch {
      await database.query('UPDATE asan_app.institute_users SET "passwordResetTokenHash"=\'\',"passwordResetExpiresAt"=NULL WHERE "_id"=$1 AND "passwordResetTokenHash"=$2', [row._id, hash]);
    } finally { clearTimeout(timer); }
    res.json({message: genericReset});
  }));
  instituteRouter.post('/auth/reset-password', handle(async (req, res) => {
    const token = req.body?.token, password = req.body?.password;
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) || !validPassword(password)) throw problem('Use a valid reset link and password of at least 8 characters (at most 72 UTF-8 bytes).');
    await rate(req, 'institute-reset', digest(token));
    const hashed = await bcrypt.hash(password, 12);
    await transaction(async client => {
      const candidate = (await client.query('SELECT "_id" FROM asan_app.institute_users WHERE "passwordResetTokenHash"=$1 AND "passwordResetExpiresAt">$2', [digest(token), new Date(now())])).rows[0];
      if (!candidate) throw problem('This reset link is invalid or has expired.');
      const row = await currentInstitute(candidate._id, client, true);
      if (row.passwordResetTokenHash !== digest(token) || +new Date(row.passwordResetExpiresAt) <= now()) throw problem('This reset link is invalid or has expired.');
      await client.query('UPDATE asan_app.institute_users SET password=$2,"passwordResetTokenHash"=\'\',"passwordResetExpiresAt"=NULL,"sessionVersion"="sessionVersion"+1,"updatedAt"=$3 WHERE "_id"=$1', [row._id, hashed, new Date(now())]);
    });
    res.json({message: 'Password changed successfully. You can now sign in.'});
  }));
  instituteRouter.post('/auth/change-password', requireInstitute, handle(async (req, res) => {
    const current = req.body?.currentPassword, next = req.body?.newPassword;
    if (!validLoginPassword(current) || !validPassword(next)) throw problem('Use your current password and a new password of at least 8 characters (at most 72 UTF-8 bytes).');
    await rate(req, 'institute-change', req.user.id);
    const hashed = await bcrypt.hash(next, 12);
    await transaction(async client => {
      const row = await currentInstitute(req.user.id, client, true);
      if (Number(row.sessionVersion) !== req.user.sessionVersion) throw problem('Sign in again.', 401);
      if (!await comparePassword(current, row.password)) throw problem('Current password is incorrect.', 401);
      await client.query('UPDATE asan_app.institute_users SET password=$2,"passwordResetTokenHash"=\'\',"passwordResetExpiresAt"=NULL,"sessionVersion"="sessionVersion"+1,"updatedAt"=$3 WHERE "_id"=$1', [row._id, hashed, new Date(now())]);
    });
    res.json({message: 'Password changed successfully.'});
  }));
  instituteRouter.get('/auth/me', requireInstitute, (req, res) => res.json({user: req.user}));
  instituteRouter.post('/auth/switch-role', requireInstitute, handle(async (req, res) => {
    await rate(req, 'institute-switch', req.user.id, 30);
    if (req.body?.role !== req.user.role) throw problem('Role changes require administrator authorization.', 403);
    res.json({user: req.user});
  }));
  instituteRouter.post(['/auth/sign-out', '/auth/revoke-all-sessions'], requireInstitute, handle(async (req, res) => {
    await rate(req, 'institute-logout', req.user.id, 30);
    await transaction(async client => {
      const row = await currentInstitute(req.user.id, client, true);
      if (Number(row.sessionVersion) !== req.user.sessionVersion) throw problem('Sign in again.', 401);
      await client.query('UPDATE asan_app.institute_users SET "sessionVersion"="sessionVersion"+1,"updatedAt"=$2 WHERE "_id"=$1', [row._id, new Date(now())]);
    });
    res.status(204).end();
  }));
  instituteRouter.use('/auth', (_req, res) => res.status(404).json({message: 'Unknown institute account endpoint.'}));
  return Object.freeze({adminRouter, instituteRouter, authenticateAdmin, authenticateInstitute, requireAdmin, requireInstitute,invitations});
}
