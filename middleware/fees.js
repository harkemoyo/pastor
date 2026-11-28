/**
 * Fee Access Guard
 * Pauses study materials (courses, lessons, quizzes, library, timetable, practicum, registration)
 * for students whose fees are not cleared. Students can still sign in, see the Dashboard,
 * read the friendly popup, open the Fees page, pay, and sign out.
 */
const { computeFeeLock } = require('../utils/registrar-store');

const LOCKED_PREFIXES = [
  '/courses',
  '/api/courses',
  '/library',
  '/timetable',
  '/attendance',
  '/practicum',
  '/academics',
  '/orientation'
];

const LOCKED_API_MESSAGE = 'Your study access is paused because your fees have not been confirmed yet. Please open the Fees page to pay or check your payment.';

function isLockedPath(pathname) {
  return LOCKED_PREFIXES.some(prefix => pathname === prefix || pathname.startsWith(prefix + '/'));
}

function feeAccessGuard(req, res, next) {
  const user = req.session && req.session.user;
  if (!user || (user.role && user.role !== 'student')) return next();

  let state;
  try {
    state = computeFeeLock(user);
  } catch (err) {
    // Never lock a pastor out because of a records read error
    return next();
  }
  res.locals.feeLock = state;

  if (!state.locked || !isLockedPath(req.path)) return next();

  const accept = String(req.get('accept') || '');
  const wantsJson = req.path.startsWith('/api/') || req.xhr || (accept.includes('application/json') && !accept.includes('text/html'));
  if (wantsJson) {
    return res.status(402).json({ error: LOCKED_API_MESSAGE, locked: true, redirect: '/fees' });
  }
  return res.redirect('/fees?locked=1');
}

module.exports = {
  feeAccessGuard,
  isLockedPath,
  LOCKED_PREFIXES
};
