/**
 * Shared Catalog & Roster Repository (Unit 3 Low-Coupling Refactor)
 * Centralizes course catalog, student roster, staff lookup, and activity audit
 * helpers previously duplicated across multiple Express route modules.
 */
const fs = require('fs');
const path = require('path');
const { readLocalJson, writeLocalJson } = require('./lms-store');

const USERS_FILE = path.join(__dirname, '../data/users.json');

function getLocalUsers() {
  try {
    const raw = fs.readFileSync(USERS_FILE, 'utf8');
    const parsed = raw && raw.trim() ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function getActiveCourses() {
  const data = readLocalJson('courses.json', { courses: [] });
  return Array.isArray(data.courses)
    ? data.courses.filter(c => c.status !== 'archived' && !c.archived)
    : [];
}

function getActiveStudents() {
  return getLocalUsers()
    .filter(u =>
      u &&
      (!u.role || u.role === 'student') &&
      u.status !== 'archived' &&
      u.status !== 'suspended' &&
      u.status !== 'rejected'
    )
    .sort((a, b) => String(a.full_name || a.username || '').localeCompare(String(b.full_name || b.username || '')));
}

function getAssignableStaff() {
  return getLocalUsers()
    .filter(u => u && ['teacher', 'admin', 'super_admin'].includes(u.role) && u.status !== 'archived' && u.status !== 'suspended')
    .map(u => ({
      username: u.username,
      full_name: (u.full_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username).trim(),
      role: u.role
    }))
    .sort((a, b) => {
      if (a.role === 'teacher' && b.role !== 'teacher') return -1;
      if (a.role !== 'teacher' && b.role === 'teacher') return 1;
      return a.full_name.localeCompare(b.full_name);
    });
}

function getCourseRoster(courseId, studentsInput) {
  const allStudents = Array.isArray(studentsInput) ? studentsInput : getActiveStudents();
  const enrolments = readLocalJson('enrolments.json', []);
  const courseEnrolments = Array.isArray(enrolments)
    ? enrolments.filter(e =>
        e &&
        Number(e.course_id) === Number(courseId) &&
        e.status !== 'removed' &&
        e.status !== 'dropped' &&
        e.status !== 'withdrawn'
      )
    : [];

  let students = [];
  if (courseEnrolments.length > 0) {
    students = courseEnrolments
      .map(enr => allStudents.find(s =>
        (s.student_id && enr.student_id && String(s.student_id).toLowerCase() === String(enr.student_id).toLowerCase()) ||
        (s.username && String(s.username).toLowerCase() === String(enr.student_username || enr.student_id || '').toLowerCase())
      ))
      .filter(Boolean);
  } else {
    students = allStudents;
  }

  return students.map(s => {
    const fullName = (s.full_name || [s.first_name, s.last_name].filter(Boolean).join(' ') || s.username || 'Pastor').trim();
    const uname = String(s.username || s.student_id || '').toLowerCase();
    return {
      username: uname,
      student_id: s.student_id || uname,
      full_name: fullName,
      email: s.email || '',
      phone: s.phone || '',
      church_name: s.church_name || ''
    };
  });
}

function logStaffActivity({ actor, action, targetId = null, targetType = 'system' }) {
  try {
    const logs = readLocalJson('activity-log.json', []);
    const arr = Array.isArray(logs) ? logs : [];
    const actorObj = typeof actor === 'string'
      ? { username: actor, full_name: actor }
      : (actor || {});
    arr.unshift({
      id: Date.now() + Math.random(),
      admin_username: actorObj.username || 'system',
      admin_name: actorObj.full_name || actorObj.username || 'Staff',
      action: String(action || '').trim(),
      target_type: targetType,
      target_id: targetId,
      created_at: new Date().toISOString()
    });
    writeLocalJson('activity-log.json', arr.slice(0, 500));
  } catch {
    // Non-blocking audit log
  }
}

module.exports = {
  getLocalUsers,
  getActiveCourses,
  getActiveStudents,
  getAssignableStaff,
  getCourseRoster,
  logStaffActivity
};
