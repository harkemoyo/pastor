const express = require('express');
const router = express.Router();
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/security');
const { formatWhatsAppDigits, findTeacherByUsername } = require('../utils/instructors');
const {
  getActiveTerm,
  getEastAfricaNow
} = require('../utils/lms-store');
const { getCloudStatus } = require('../utils/cloud-store');
const {
  isDarajaConfigured,
  initiateStkPush,
  handleDarajaCallback,
  getStkRequest
} = require('../utils/mpesa');

const stkPushLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyPrefix: 'mpesa-stk',
  message: 'Too many M-Pesa phone prompt requests. Please wait a few minutes or enter your SMS code manually.'
});
const {
  getLocalUsers,
  getActiveCourses,
  getActiveStudents,
  getAssignableStaff,
  logStaffActivity
} = require('../utils/catalog-repo');
const {
  FEE_STATUSES,
  FEE_STATUS_LABELS,
  getFeeSettings,
  saveFeeSettings,
  getFeeAccount,
  submitFeePayment,
  setFeeStatus,
  computeFeeLock,
  getCohorts,
  getCohortById,
  saveCohort,
  getStudentCohortId,
  getTeachingAssignments,
  isAssignmentActiveOn,
  saveTeachingAssignment,
  deleteTeachingAssignment
} = require('../utils/registrar-store');

function getCoursesList() {
  return getActiveCourses();
}

function getUsersList() {
  return getLocalUsers();
}

function getStudentsList() {
  return getActiveStudents();
}

function getAssignableTeachers() {
  return getAssignableStaff();
}

function logRegistrarActivity(actor, action, targetId, targetType = 'registrar') {
  logStaffActivity({ actor, action, targetId, targetType });
}

// ============================================================================
// 1. Student Fees & Payment Portal
// ============================================================================

router.get('/fees', requireAuth, (req, res) => {
  const user = req.session.user;
  const username = user.username || user.email;
  const settings = getFeeSettings();
  const isStudent = !user.role || user.role === 'student';
  const activeTerm = getActiveTerm();

  const feeState = isStudent
    ? computeFeeLock(user)
    : {
        locked: false,
        reason: null,
        reminder: false,
        settings,
        account: getFeeAccount(username),
        statusLabel: FEE_STATUS_LABELS[getFeeAccount(username).status] || 'Not Paid',
        termCode: (activeTerm && activeTerm.code) || 'AY2027-T1',
        graceEndsOn: null,
        todayEat: getEastAfricaNow().isoDate
      };

  const waDigits = formatWhatsAppDigits(settings.registrar_whatsapp || '254707821269');
  const waMsg = encodeURIComponent(
    `Greetings Pastors LMS Registrar, I am ${user.full_name || username} (${user.student_id || username}). I need help with my term fees (${feeState.termCode}).`
  );
  const registrarWaUrl = waDigits ? `https://wa.me/${waDigits}?text=${waMsg}` : '';

  const stkCheckoutId = String(req.query.stk_checkout || '').trim();
  const stkRequest = stkCheckoutId ? getStkRequest(stkCheckoutId) : null;
  const ownStkRequest = (stkRequest && stkRequest.username === String(username || '').toLowerCase()) ? stkRequest : null;

  res.render('fees', {
    title: 'Fees & Payments | Pastors LMS',
    user,
    isStudent,
    feeState,
    registrarWaUrl,
    darajaEnabled: isDarajaConfigured(),
    stkRequest: ownStkRequest,
    wasRedirectedLocked: req.query.locked === '1',
    success: req.query.success || null,
    error: req.query.error || null
  });
});

router.post('/fees/stk-push', requireAuth, stkPushLimiter, async (req, res) => {
  const user = req.session.user;
  const proto = String(req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http')).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
  const callbackBaseUrl = `${proto}://${host}`;

  try {
    const result = await initiateStkPush({
      user,
      phone: req.body.stk_phone || user.phone || '',
      callbackBaseUrl
    });

    if (result.error) {
      return res.redirect('/fees?error=' + encodeURIComponent(result.error));
    }

    return res.redirect(
      `/fees?stk_checkout=${encodeURIComponent(result.request.checkout_request_id)}&success=${encodeURIComponent(
        'M-Pesa payment prompt sent to your phone! Enter your M-Pesa PIN to complete payment, then click Refresh Status.'
      )}`
    );
  } catch (err) {
    return res.redirect('/fees?error=' + encodeURIComponent('Unable to reach M-Pesa right now. Please pay via Paybill and enter your SMS confirmation code below.'));
  }
});

router.get('/fees/stk-status/:checkoutId', requireAuth, (req, res) => {
  const user = req.session.user;
  const uname = String(user.username || user.email || '').toLowerCase();
  const isStaffAdmin = ['admin', 'super_admin'].includes(user.role);
  const rec = getStkRequest(String(req.params.checkoutId || '').trim());
  if (!rec || (!isStaffAdmin && rec.username !== uname)) {
    return res.status(404).json({ error: 'STK payment request not found.' });
  }
  return res.json({
    checkout_request_id: rec.checkout_request_id,
    status: rec.status,
    paid: rec.status === 'completed',
    receipt_number: rec.receipt_number || null,
    result_desc: rec.result_desc || ''
  });
});

// Safaricom Daraja M-Pesa Webhook Callback (token + pending CheckoutRequestID + amount verified)
router.post('/api/mpesa/callback', (req, res) => {
  const token = String(req.query.token || req.headers['x-mpesa-token'] || '').trim();
  const outcome = handleDarajaCallback(req.body, { token });
  if (outcome.error) {
    return res.status(outcome.statusCode || 400).json({ error: outcome.error });
  }
  return res.status(200).json({ ResultCode: 0, ResultDesc: 'Accepted', paid: Boolean(outcome.paid) });
});

router.post('/fees/submit', requireAuth, (req, res) => {
  const user = req.session.user;
  const username = user.username || user.email;
  const result = submitFeePayment(username, {
    student_id: user.student_id || username,
    student_name: user.full_name || username,
    method: req.body.payment_method,
    reference: req.body.payment_reference
  });

  if (result.error) {
    return res.redirect('/fees?error=' + encodeURIComponent(result.error));
  }

  res.redirect('/fees?success=' + encodeURIComponent(
    `Thank you! Your receipt code (${result.account.payment_reference}) has been received. The Registrar will confirm it and unlock your courses shortly.`
  ));
});

// ============================================================================
// 2. Admin Fees & Access Lock Management
// ============================================================================

router.get('/admin/fees', requireAdmin, (req, res) => {
  const settings = getFeeSettings();
  const statusFilter = String(req.query.status || '').trim().toLowerCase();
  const q = String(req.query.q || '').trim().toLowerCase();

  const allStudents = getStudentsList().map(s => {
    const uname = String(s.username || s.student_id || '').toLowerCase();
    const account = getFeeAccount(uname);
    const cohort = getCohortById(getStudentCohortId(uname));
    return {
      username: uname,
      student_id: s.student_id || uname,
      full_name: (s.full_name || [s.first_name, s.last_name].filter(Boolean).join(' ') || uname).trim(),
      email: s.email || '',
      phone: s.phone || '',
      cohort_label: cohort ? `${cohort.code} — ${cohort.name}` : 'No cohort yet',
      account,
      statusLabel: FEE_STATUS_LABELS[account.status] || account.status
    };
  });

  const counts = {
    total: allStudents.length,
    paid: allStudents.filter(s => s.account.status === 'paid').length,
    pending: allStudents.filter(s => s.account.status === 'pending').length,
    unpaid: allStudents.filter(s => s.account.status === 'unpaid').length,
    blocked: allStudents.filter(s => s.account.status === 'blocked').length,
    exempt: allStudents.filter(s => s.account.status === 'exempt').length
  };

  let filtered = allStudents;
  if (FEE_STATUSES.includes(statusFilter)) {
    filtered = filtered.filter(s => s.account.status === statusFilter);
  }
  if (q) {
    filtered = filtered.filter(s =>
      s.full_name.toLowerCase().includes(q) ||
      s.username.includes(q) ||
      String(s.student_id).toLowerCase().includes(q) ||
      String(s.account.payment_reference || '').toLowerCase().includes(q)
    );
  }

  res.render('admin/fees', {
    title: 'Fees & Student Access Lock | Pastors LMS Admin',
    user: req.session.user,
    settings,
    darajaEnabled: isDarajaConfigured(),
    students: filtered,
    counts,
    feeStatuses: FEE_STATUSES,
    feeStatusLabels: FEE_STATUS_LABELS,
    statusFilter,
    q,
    activeTerm: getActiveTerm(),
    success: req.query.success || null,
    error: req.query.error || null
  });
});

router.post('/admin/fees/settings', requireAdmin, (req, res) => {
  const saved = saveFeeSettings(req.body || {});
  logRegistrarActivity(
    req.session.user,
    'UPDATE_FEE_SETTINGS',
    `enforce=${saved.enforce_fee_lock}, fee=${saved.term_fee_amount}, grace=${saved.grace_days}d`,
    'fees'
  );
  res.redirect('/admin/fees?success=' + encodeURIComponent(
    saved.enforce_fee_lock
      ? `Fee lock settings saved. Unpaid students are paused after ${saved.grace_days} grace day(s).`
      : 'Fee settings saved. Automatic fee lock is currently OFF (manual blocks still apply).'
  ));
});

router.post('/admin/fees/:username/status', requireAdmin, (req, res) => {
  const targetUsername = String(req.params.username || '').trim().toLowerCase();
  const matched = getUsersList().find(u =>
    u && (String(u.username || '').toLowerCase() === targetUsername || String(u.student_id || '').toLowerCase() === targetUsername)
  );
  const result = setFeeStatus(targetUsername, {
    status: req.body.status,
    amount_due: req.body.amount_due,
    admin_note: req.body.admin_note,
    verified_by: req.session.user.full_name || req.session.user.username,
    student_id: matched ? (matched.student_id || targetUsername) : targetUsername,
    student_name: matched ? (matched.full_name || targetUsername) : targetUsername
  });

  if (result.error) {
    return res.redirect('/admin/fees?error=' + encodeURIComponent(result.error));
  }

  logRegistrarActivity(
    req.session.user,
    'UPDATE_STUDENT_FEE_STATUS',
    `${targetUsername} -> ${result.account.status}`,
    'fees'
  );
  res.redirect('/admin/fees?success=' + encodeURIComponent(
    `Updated ${result.account.student_name} fee status to "${FEE_STATUS_LABELS[result.account.status] || result.account.status}".`
  ));
});

// ============================================================================
// 3. Admin Cohorts & Teacher-to-Subject-per-Cohort Assignments
// ============================================================================

router.get('/admin/assignments', requireAdmin, (req, res) => {
  const cohorts = getCohorts();
  const courses = getCoursesList();
  const teachers = getAssignableTeachers();
  const activeTerm = getActiveTerm();
  const todayEat = getEastAfricaNow().isoDate;

  const cohortStudentCounts = {};
  for (const s of getStudentsList()) {
    const cid = getStudentCohortId(s.username || s.student_id);
    if (cid) {
      cohortStudentCounts[cid] = (cohortStudentCounts[cid] || 0) + 1;
    }
  }

  const assignments = getTeachingAssignments().map(a => {
    const course = courses.find(c => Number(c.id) === Number(a.course_id));
    const cohort = getCohortById(a.cohort_id);
    const activeToday = isAssignmentActiveOn(a, todayEat);
    let scheduleState = 'active';
    if (!activeToday) {
      scheduleState = a.start_date && todayEat < a.start_date ? 'upcoming' : 'ended';
    }
    return {
      ...a,
      course_code: (course && course.code) || a.course_code || `Course #${a.course_id}`,
      course_title: (course && course.title) || '',
      cohort_code: cohort ? cohort.code : String(a.cohort_id || '').toUpperCase(),
      cohort_name: cohort ? cohort.name : a.cohort_id,
      is_active_today: activeToday,
      scheduleState
    };
  });

  res.render('admin/assignments', {
    title: 'Cohorts & Teacher Assignments | Pastors LMS Admin',
    user: req.session.user,
    cohorts,
    cohortStudentCounts,
    courses,
    teachers,
    activeTerm,
    todayEat,
    assignments,
    success: req.query.success || null,
    error: req.query.error || null
  });
});

router.post('/admin/cohorts/save', requireAdmin, (req, res) => {
  const result = saveCohort(req.body || {});
  if (result.error) {
    return res.redirect('/admin/assignments?error=' + encodeURIComponent(result.error));
  }
  logRegistrarActivity(req.session.user, 'SAVE_COHORT', `${result.cohort.code}: ${result.cohort.name}`, 'cohort');
  res.redirect('/admin/assignments?success=' + encodeURIComponent(`Cohort "${result.cohort.code} — ${result.cohort.name}" saved.`));
});

router.post('/admin/assignments/save', requireAdmin, (req, res) => {
  const courses = getCoursesList();
  const course = courses.find(c => Number(c.id) === Number(req.body.course_id));
  if (!course) {
    return res.redirect('/admin/assignments?error=' + encodeURIComponent('Choose a valid subject (course).'));
  }

  const teacherUsername = String(req.body.teacher_username || '').trim();
  const teacherObj = findTeacherByUsername(teacherUsername, getUsersList());
  const teacherName = teacherObj ? teacherObj.full_name : teacherUsername;

  const result = saveTeachingAssignment({
    course_id: course.id,
    course_code: course.code,
    cohort_id: req.body.cohort_id,
    term_code: req.body.term_code,
    teacher_username: teacherUsername,
    teacher_name: teacherName,
    role: req.body.role,
    start_date: req.body.start_date,
    end_date: req.body.end_date,
    assigned_by: req.session.user.full_name || req.session.user.username
  });

  if (result.error) {
    return res.redirect('/admin/assignments?error=' + encodeURIComponent(result.error));
  }

  logRegistrarActivity(
    req.session.user,
    'ASSIGN_COHORT_TEACHER',
    `${course.code} (${result.assignment.cohort_id}) -> @${result.assignment.teacher_username} [${result.assignment.role}]`,
    'assignment'
  );
  res.redirect('/admin/assignments?success=' + encodeURIComponent(
    `Connected ${teacherName} to ${course.code} for cohort ${result.assignment.cohort_id.toUpperCase()}.`
  ));
});

router.post('/admin/assignments/:id/delete', requireAdmin, (req, res) => {
  const removed = deleteTeachingAssignment(req.params.id);
  if (!removed) {
    return res.redirect('/admin/assignments?error=' + encodeURIComponent('Assignment was not found.'));
  }
  logRegistrarActivity(
    req.session.user,
    'REMOVE_COHORT_TEACHER',
    `${removed.course_code || removed.course_id} (${removed.cohort_id}) -> @${removed.teacher_username}`,
    'assignment'
  );
  res.redirect('/admin/assignments?success=' + encodeURIComponent('Teacher cohort assignment removed.'));
});

router.get('/admin/cloud-status', requireAdmin, (req, res) => {
  res.json(getCloudStatus());
});

module.exports = router;
