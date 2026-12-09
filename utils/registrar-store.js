/**
 * Registrar Store — Student Fees & Access Lock, Cohorts, and Teacher-to-Cohort Assignments
 *
 * Data files (local JSON, same pattern as the rest of the LMS):
 *   data/fees.json                 { settings: {...}, accounts: { [usernameLower]: {...} } }
 *   data/cohorts.json              [ { id, code, name, location, created_at } ]
 *   data/teaching-assignments.json [ { id, course_id, cohort_id, term_code, teacher_username, role, start_date, end_date, ... } ]
 */
const crypto = require('crypto');
const {
  readLocalJson,
  writeLocalJson,
  getActiveTerm,
  getEastAfricaNow,
  addDaysIso,
  getStudentAcademicProfile
} = require('./lms-store');
const { queueRowUpsert, queueRowDelete } = require('./relational-sync');

// ==========================================================================
// 1. STUDENT FEES & ACCESS LOCK
// ==========================================================================

const FEE_STATUSES = ['unpaid', 'pending', 'paid', 'exempt', 'blocked'];

const FEE_STATUS_LABELS = {
  unpaid: 'Not Paid',
  pending: 'Payment Being Checked',
  paid: 'Paid',
  exempt: 'Scholarship / Exempt',
  blocked: 'Access Paused by Registrar'
};

const DEFAULT_FEE_SETTINGS = {
  enforce_fee_lock: false,
  term_fee_amount: 'KES 2,000',
  grace_days: 14,
  paybill_number: '',
  account_instructions: 'Use your Student ID as the M-Pesa account number.',
  registrar_whatsapp: ''
};

function readFeesData() {
  const raw = readLocalJson('fees.json', null);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return {
      settings: raw.settings && typeof raw.settings === 'object' ? raw.settings : {},
      accounts: raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {}
    };
  }
  return { settings: {}, accounts: {} };
}

function getFeeSettings() {
  const data = readFeesData();
  const merged = { ...DEFAULT_FEE_SETTINGS, ...data.settings };
  merged.enforce_fee_lock = Boolean(merged.enforce_fee_lock);
  merged.grace_days = Math.max(0, Math.min(90, parseInt(merged.grace_days, 10) || 0));
  return merged;
}

function saveFeeSettings(payload) {
  const data = readFeesData();
  const isOn = payload.enforce_fee_lock === 'on' || payload.enforce_fee_lock === true || payload.enforce_fee_lock === '1';
  const graceRaw = parseInt(payload.grace_days, 10);
  const next = {
    enforce_fee_lock: isOn,
    term_fee_amount: String(payload.term_fee_amount || DEFAULT_FEE_SETTINGS.term_fee_amount).trim().slice(0, 40),
    grace_days: Number.isNaN(graceRaw) ? DEFAULT_FEE_SETTINGS.grace_days : Math.max(0, Math.min(90, graceRaw)),
    paybill_number: String(payload.paybill_number || '').trim().slice(0, 40),
    account_instructions: String(payload.account_instructions || DEFAULT_FEE_SETTINGS.account_instructions).trim().slice(0, 240),
    registrar_whatsapp: String(payload.registrar_whatsapp || '').trim().slice(0, 40),
    updated_at: new Date().toISOString()
  };
  data.settings = next;
  writeLocalJson('fees.json', data);
  return getFeeSettings();
}

function getFeeAccount(username) {
  const key = String(username || '').trim().toLowerCase();
  const settings = getFeeSettings();
  const activeTerm = getActiveTerm();
  const defaults = {
    username: key,
    status: 'unpaid',
    amount_due: settings.term_fee_amount,
    term_code: activeTerm && activeTerm.code ? activeTerm.code : 'AY2027-T1',
    payment_method: '',
    payment_reference: '',
    submitted_at: null,
    verified_at: null,
    verified_by: null,
    admin_note: '',
    history: []
  };
  if (!key) return defaults;
  const data = readFeesData();
  const row = data.accounts[key];
  if (!row || typeof row !== 'object') return defaults;
  const merged = { ...defaults, ...row };
  if (!FEE_STATUSES.includes(merged.status)) merged.status = 'unpaid';
  if (!Array.isArray(merged.history)) merged.history = [];
  return merged;
}

function listFeeAccounts() {
  const data = readFeesData();
  return Object.keys(data.accounts).map(k => getFeeAccount(k));
}

function writeFeeAccount(account) {
  const data = readFeesData();
  const stamped = { ...account, updated_at: new Date().toISOString() };
  data.accounts[account.username] = stamped;
  writeLocalJson('fees.json', data);
  queueRowUpsert('fee_accounts', [stamped], 'username');
}

function pushHistory(account, entry) {
  const history = Array.isArray(account.history) ? account.history.slice(0, 29) : [];
  history.unshift({ ...entry, at: new Date().toISOString() });
  return history;
}

function submitFeePayment(username, { student_id, student_name, method, reference }) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return { error: 'Your account could not be found. Please sign in again.' };

  const cleanRef = String(reference || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!/^[A-Z0-9-]{6,30}$/.test(cleanRef)) {
    return { error: 'Please enter the M-Pesa code from your SMS (for example: SKL4H7XQ2P). It has letters and numbers only.' };
  }

  const account = getFeeAccount(key);
  if (account.status === 'paid' || account.status === 'exempt') {
    return { error: 'Your fees are already cleared. Thank you! No further payment is needed.' };
  }

  const all = listFeeAccounts();
  const reused = all.find(a => a.username !== key && String(a.payment_reference || '').toUpperCase() === cleanRef);
  if (reused) {
    return { error: 'This M-Pesa code has already been used by another account. Please check the code in your SMS or contact the Registrar.' };
  }

  const cleanMethod = ['M-Pesa', 'Airtel Money', 'Bank Deposit', 'Cash at IDA Office'].includes(method) ? method : 'M-Pesa';
  const next = {
    ...account,
    student_id: String(student_id || account.student_id || key).trim(),
    student_name: String(student_name || account.student_name || key).trim(),
    status: account.status === 'blocked' ? 'blocked' : 'pending',
    payment_method: cleanMethod,
    payment_reference: cleanRef,
    submitted_at: new Date().toISOString()
  };
  next.history = pushHistory(account, { action: 'submitted', status: next.status, reference: cleanRef, by: next.student_name });
  writeFeeAccount(next);
  return { success: true, account: next };
}

function setFeeStatus(username, { status, amount_due, admin_note, verified_by, student_id, student_name, payment_method, payment_reference }) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return { error: 'Student not found.' };
  if (!FEE_STATUSES.includes(status)) return { error: 'Choose a valid fee status.' };

  const account = getFeeAccount(key);
  const nowIso = new Date().toISOString();
  const next = {
    ...account,
    student_id: String(student_id || account.student_id || key).trim(),
    student_name: String(student_name || account.student_name || key).trim(),
    status,
    amount_due: String(amount_due || account.amount_due || getFeeSettings().term_fee_amount).trim().slice(0, 40),
    payment_method: payment_method !== undefined ? String(payment_method).trim() : account.payment_method,
    payment_reference: payment_reference !== undefined ? String(payment_reference).trim().toUpperCase() : account.payment_reference,
    admin_note: admin_note !== undefined ? String(admin_note || '').trim().slice(0, 240) : account.admin_note,
    verified_at: (status === 'paid' || status === 'exempt') ? nowIso : null,
    verified_by: (status === 'paid' || status === 'exempt') ? String(verified_by || 'Registrar').trim() : null
  };
  if (status === 'unpaid') {
    // Rejected / reset payment: clear the submitted code so the student can re-enter a correct one
    next.payment_reference = '';
    next.submitted_at = null;
  }
  next.history = pushHistory(account, { action: 'status_changed', status, by: String(verified_by || 'Registrar').trim(), note: next.admin_note || '' });
  writeFeeAccount(next);
  return { success: true, account: next };
}

/**
 * Decide whether a signed-in user's study access is paused for fees.
 * - Staff (teacher/admin/super_admin) are never locked.
 * - "blocked" is always locked (manual Registrar pause), even when automatic enforcement is off.
 * - "paid" / "exempt" are never locked.
 * - Otherwise, locked only when enforcement is ON and the grace period after term start has ended.
 */
function computeFeeLock(user) {
  const unlocked = { locked: false, reason: null, reminder: false };
  if (!user || (user.role && user.role !== 'student')) return unlocked;

  const username = user.username || user.email;
  const settings = getFeeSettings();
  const account = getFeeAccount(username);
  const activeTerm = getActiveTerm();
  const todayEat = getEastAfricaNow().isoDate;
  const termStart = activeTerm && activeTerm.start_date ? activeTerm.start_date : todayEat;
  const graceEndsOn = addDaysIso(termStart, settings.grace_days);

  const base = {
    settings,
    account,
    statusLabel: FEE_STATUS_LABELS[account.status] || account.status,
    termCode: activeTerm && activeTerm.code ? activeTerm.code : account.term_code,
    graceEndsOn,
    todayEat
  };

  if (account.status === 'paid' || account.status === 'exempt') {
    return { ...base, locked: false, reason: null, reminder: false };
  }
  if (account.status === 'blocked') {
    return { ...base, locked: true, reason: 'blocked', reminder: false };
  }
  if (!settings.enforce_fee_lock) {
    return { ...base, locked: false, reason: null, reminder: false };
  }
  if (todayEat > graceEndsOn) {
    return { ...base, locked: true, reason: account.status === 'pending' ? 'pending' : 'unpaid', reminder: false };
  }
  return { ...base, locked: false, reason: null, reminder: account.status !== 'pending' };
}

// ==========================================================================
// 2. COHORTS
// ==========================================================================

const DEFAULT_COHORTS = [
  { id: 'nbo-2027', code: 'NBO-2027', name: 'Nairobi Pastoral Cohort', location: 'Nairobi, Kenya' },
  { id: 'kla-2027', code: 'KLA-2027', name: 'Kampala Pastoral Cohort', location: 'Kampala, Uganda' },
  { id: 'onl-2027', code: 'ONL-2027', name: 'Online East Africa Cohort', location: 'Online (Zoom)' }
];

function getCohorts() {
  const saved = readLocalJson('cohorts.json', null);
  if (Array.isArray(saved) && saved.length > 0) return saved;
  return DEFAULT_COHORTS.map(c => ({ ...c }));
}

function getCohortById(cohortId) {
  if (!cohortId) return null;
  const target = String(cohortId).trim().toLowerCase();
  return getCohorts().find(c => String(c.id).toLowerCase() === target) || null;
}

function saveCohort(payload) {
  const code = String(payload.code || '').trim().toUpperCase().replace(/\s+/g, '-').slice(0, 24);
  const name = String(payload.name || '').trim().slice(0, 80);
  const location = String(payload.location || '').trim().slice(0, 80);
  if (code.length < 2 || name.length < 3) {
    return { error: 'Enter a cohort code (e.g. MSA-2027) and a cohort name of at least 3 letters.' };
  }
  const all = getCohorts();
  const id = String(payload.id || '').trim().toLowerCase() || code.toLowerCase();
  const clash = all.find(c => String(c.code).toUpperCase() === code && String(c.id).toLowerCase() !== id);
  if (clash) {
    return { error: `A cohort with code ${code} already exists.` };
  }
  const idx = all.findIndex(c => String(c.id).toLowerCase() === id);
  const record = {
    id,
    code,
    name,
    location: location || 'East Africa',
    created_at: idx >= 0 ? (all[idx].created_at || new Date().toISOString()) : new Date().toISOString()
  };
  if (idx >= 0) all[idx] = record; else all.push(record);
  writeLocalJson('cohorts.json', all);
  queueRowUpsert('cohorts', [record], 'id');
  return { success: true, cohort: record };
}

function getStudentCohortId(username) {
  if (!username) return null;
  const profile = getStudentAcademicProfile(username);
  return profile && profile.cohort_id ? String(profile.cohort_id).toLowerCase() : null;
}

// ==========================================================================
// 3. TEACHER-TO-COHORT ASSIGNMENTS (per course, per term, with start/end dates)
// ==========================================================================

function readAssignments() {
  const rows = readLocalJson('teaching-assignments.json', []);
  return Array.isArray(rows) ? rows : [];
}

function isAssignmentActiveOn(assignment, isoDate) {
  if (!assignment) return false;
  const d = isoDate || getEastAfricaNow().isoDate;
  if (assignment.start_date && d < assignment.start_date) return false;
  if (assignment.end_date && d > assignment.end_date) return false;
  return true;
}

function getTeachingAssignments(filter = {}) {
  let rows = readAssignments();
  if (filter.course_id) rows = rows.filter(a => Number(a.course_id) === Number(filter.course_id));
  if (filter.cohort_id) {
    const cid = String(filter.cohort_id).toLowerCase();
    rows = rows.filter(a => String(a.cohort_id).toLowerCase() === cid);
  }
  if (filter.teacher_username) {
    const t = String(filter.teacher_username).toLowerCase();
    rows = rows.filter(a => String(a.teacher_username).toLowerCase() === t);
  }
  if (filter.term_code) {
    const tc = String(filter.term_code).toUpperCase();
    rows = rows.filter(a => String(a.term_code || '').toUpperCase() === tc);
  }
  if (filter.activeOnly) {
    const d = filter.onDate || getEastAfricaNow().isoDate;
    rows = rows.filter(a => isAssignmentActiveOn(a, d));
  }
  return rows.sort((a, b) =>
    `${a.course_id}-${a.cohort_id}-${a.start_date || ''}`.localeCompare(`${b.course_id}-${b.cohort_id}-${b.start_date || ''}`)
  );
}

function rangesOverlap(aStart, aEnd, bStart, bEnd) {
  const s1 = aStart || '0000-01-01';
  const e1 = aEnd || '9999-12-31';
  const s2 = bStart || '0000-01-01';
  const e2 = bEnd || '9999-12-31';
  return s1 <= e2 && s2 <= e1;
}

function saveTeachingAssignment(payload) {
  const courseId = Number(payload.course_id);
  const cohortId = String(payload.cohort_id || '').trim().toLowerCase();
  const teacher = String(payload.teacher_username || '').trim().toLowerCase();
  const role = payload.role === 'assistant' ? 'assistant' : 'lead';
  const startDate = String(payload.start_date || '').trim();
  const endDate = String(payload.end_date || '').trim();
  const activeTerm = getActiveTerm();
  const termCode = String(payload.term_code || (activeTerm && activeTerm.code) || 'AY2027-T1').trim().toUpperCase();

  if (!courseId) return { error: 'Choose the subject (course) to assign.' };
  if (!getCohortById(cohortId)) return { error: 'Choose a valid cohort.' };
  if (!teacher) return { error: 'Choose the teacher to assign.' };
  if (startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return { error: 'Enter a valid start date.' };
  if (endDate && !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) return { error: 'Enter a valid end date.' };
  if (startDate && endDate && endDate < startDate) return { error: 'The end date must be on or after the start date.' };

  const all = readAssignments();
  const sameSlot = all.filter(a =>
    Number(a.course_id) === courseId &&
    String(a.cohort_id).toLowerCase() === cohortId &&
    String(a.term_code || '').toUpperCase() === termCode &&
    rangesOverlap(a.start_date, a.end_date, startDate, endDate)
  );

  if (sameSlot.some(a => String(a.teacher_username).toLowerCase() === teacher)) {
    return { error: 'This teacher is already assigned to this subject and cohort for these dates.' };
  }
  if (role === 'lead') {
    const existingLead = sameSlot.find(a => a.role !== 'assistant');
    if (existingLead) {
      return {
        error: `This cohort already has a lead teacher (@${existingLead.teacher_username}) for this subject on these dates. Remove that assignment first, or add this teacher as an Assistant.`
      };
    }
  }

  const record = {
    id: `ta-${crypto.randomUUID()}`,
    course_id: courseId,
    course_code: String(payload.course_code || '').trim(),
    cohort_id: cohortId,
    term_code: termCode,
    teacher_username: teacher,
    teacher_name: String(payload.teacher_name || teacher).trim(),
    role,
    start_date: startDate || null,
    end_date: endDate || null,
    assigned_by: String(payload.assigned_by || 'Admin').trim(),
    created_at: new Date().toISOString()
  };
  all.push(record);
  writeLocalJson('teaching-assignments.json', all);
  queueRowUpsert('teaching_assignments', [record], 'id');
  return { success: true, assignment: record };
}

function deleteTeachingAssignment(assignmentId) {
  const all = readAssignments();
  const next = all.filter(a => a.id !== assignmentId);
  if (next.length === all.length) return null;
  writeLocalJson('teaching-assignments.json', next);
  queueRowDelete('teaching_assignments', assignmentId, 'id');
  return all.find(a => a.id === assignmentId);
}

/** Lead teacher for a cohort's course today (or null to fall back to the course lecturer). */
function resolveCohortTeacherUsername(courseId, cohortId, onDate) {
  if (!courseId || !cohortId) return null;
  const rows = getTeachingAssignments({ course_id: courseId, cohort_id: cohortId, activeOnly: true, onDate });
  const lead = rows.find(a => a.role !== 'assistant') || rows[0];
  return lead ? lead.teacher_username : null;
}

/** Active cohort assignments for one teacher, grouped by course: Map(courseId -> Set(cohortIds)). */
function getTeacherCohortScopes(teacherUsername, onDate) {
  const map = new Map();
  if (!teacherUsername) return map;
  getTeachingAssignments({ teacher_username: teacherUsername, activeOnly: true, onDate }).forEach(a => {
    const cid = Number(a.course_id);
    if (!map.has(cid)) map.set(cid, new Set());
    map.get(cid).add(String(a.cohort_id).toLowerCase());
  });
  return map;
}

/** True when a student belongs to one of the cohorts in scope (null scope = all cohorts). */
function studentInCohortScope(studentUsername, cohortScope) {
  if (!cohortScope) return true;
  const scopeArr = Array.isArray(cohortScope) ? cohortScope : Array.from(cohortScope);
  if (scopeArr.length === 0) return true;
  const cid = getStudentCohortId(studentUsername);
  return Boolean(cid && scopeArr.includes(cid));
}

module.exports = {
  FEE_STATUSES,
  FEE_STATUS_LABELS,
  DEFAULT_FEE_SETTINGS,
  getFeeSettings,
  saveFeeSettings,
  getFeeAccount,
  listFeeAccounts,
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
  deleteTeachingAssignment,
  resolveCohortTeacherUsername,
  getTeacherCohortScopes,
  studentInCohortScope
};
