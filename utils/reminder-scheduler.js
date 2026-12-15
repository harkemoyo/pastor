/**
 * Automated Pastoral Reminder Scheduler
 * Checks active weekly deadlines (Tue/Wed EAT) and upcoming live cohort
 * sessions (today or tomorrow EAT), dispatches via configured providers,
 * deduplicates per student/template/day, and records outreach history.
 */
const {
  getActiveTerm,
  computeTermWeekInfo,
  getEastAfricaNow,
  addDaysIso
} = require('./lms-store');
const {
  getLiveSessions,
  getReminderPreferences,
  getReminderLogs,
  logReminderSent
} = require('./engagement-store');
const {
  getActiveCourses,
  getActiveStudents,
  getCourseRoster
} = require('./catalog-repo');
const { dispatchToStudent, getProviderStatus } = require('./notifications');

function toEatDateIso(isoTimestamp) {
  const ts = Date.parse(isoTimestamp);
  if (!Number.isFinite(ts)) return String(isoTimestamp || '').slice(0, 10);
  return new Date(ts + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

function wasAlreadySentToday(logs, { username, templateKey, courseId, todayEat }) {
  const uLower = String(username || '').toLowerCase();
  return (logs || []).some(log => {
    if (!log) return false;
    const sameUser = String(log.recipient_username || '').toLowerCase() === uLower;
    const sameTemplate = String(log.template_key || '') === templateKey;
    const sameCourse = Number(log.course_id || 0) === Number(courseId || 0);
    const sentEatDate = log.sent_eat_date || toEatDateIso(log.sent_at);
    const sameDay = sentEatDate === todayEat;
    return sameUser && sameTemplate && sameCourse && sameDay;
  });
}

async function runAutomatedReminders({
  dryRun = false,
  forceDeadline = false,
  actorName = 'Automated Scheduler'
} = {}) {
  const eatNow = getEastAfricaNow();
  const todayEat = eatNow.isoDate;
  const tomorrowEat = addDaysIso(todayEat, 1);
  const activeTerm = getActiveTerm();
  const termWeekInfo = computeTermWeekInfo(activeTerm);
  const courses = getActiveCourses();
  const allStudents = getActiveStudents();
  const recentLogs = getReminderLogs(300);

  // Determine Nairobi weekday (0 = Sun ... 2 = Tue, 3 = Wed)
  const nairobiDay = new Date(`${todayEat}T12:00:00+03:00`).getUTCDay();
  const isDeadlineDay = nairobiDay === 2 || nairobiDay === 3; // Tue or Wed EAT

  const tasks = [];

  // 1. Live session reminders (today or tomorrow EAT)
  const sessions = getLiveSessions();
  const imminentSessions = sessions.filter(s => s.session_date === todayEat || s.session_date === tomorrowEat);
  for (const sess of imminentSessions) {
    const roster = getCourseRoster(sess.course_id, allStudents);
    for (const student of roster) {
      const prefs = getReminderPreferences(student.username);
      if (!prefs.session_reminders) continue;
      if (wasAlreadySentToday(recentLogs, { username: student.username, templateKey: 'auto_live_session', courseId: sess.course_id, todayEat })) {
        continue;
      }
      const whenLabel = sess.session_date === todayEat ? 'today' : `tomorrow (${sess.session_date})`;
      const message = `Grace and peace ${student.full_name}! Reminder for ${sess.course_code}: our live seminar "${sess.title}" starts ${whenLabel} at ${sess.start_time} EAT (${sess.venue_or_link || sess.mode}).`;
      tasks.push({
        student,
        prefs,
        course_id: sess.course_id,
        course_code: sess.course_code,
        template_key: 'auto_live_session',
        subject: `${sess.course_code} Live Seminar Reminder — Pastors LMS`,
        message
      });
    }
  }

  // 2. Weekly Wednesday 11:55 PM EAT deadline reminders
  if ((isDeadlineDay || forceDeadline) && activeTerm && termWeekInfo && termWeekInfo.phase === 'active') {
    const primaryCourse = courses[0] || { id: 1, code: 'SEMESTER', title: 'Pastoral Studies' };
    const roster = getCourseRoster(primaryCourse.id, allStudents);
    for (const student of roster) {
      const prefs = getReminderPreferences(student.username);
      if (!prefs.deadline_reminders) continue;
      if (wasAlreadySentToday(recentLogs, { username: student.username, templateKey: 'auto_deadline', courseId: 0, todayEat })) {
        continue;
      }
      const message = `Grace and peace ${student.full_name}! Friendly reminder (${activeTerm.code}, ${termWeekInfo.statusLabel}): weekly coursework closes ${termWeekInfo.nextDeadlineLabel || 'Wednesday at 11:55 PM EAT'}. Sign in to Pastors LMS to complete your unit.`;
      tasks.push({
        student,
        prefs,
        course_id: null,
        course_code: activeTerm.code,
        template_key: 'auto_deadline',
        subject: `${activeTerm.code} Weekly Deadline Reminder — Pastors LMS`,
        message
      });
    }
  }

  let deliveredCount = 0;
  let queuedPreviewCount = 0;

  for (const t of tasks) {
    if (dryRun) {
      queuedPreviewCount += 1;
      continue;
    }
    const outcome = await dispatchToStudent({
      student: t.student,
      prefs: t.prefs,
      subject: t.subject,
      message: t.message
    });
    if (outcome.delivered) deliveredCount += 1;
    else queuedPreviewCount += 1;

    logReminderSent({
      sent_by: 'scheduler',
      sent_by_name: actorName,
      course_id: t.course_id,
      course_code: t.course_code,
      template_key: t.template_key,
      channel: outcome.delivered
        ? outcome.results.filter(r => r.sent).map(r => r.provider).join('+')
        : `${t.prefs.channel} (queued)`,
      recipient_username: t.student.username,
      recipient_name: t.student.full_name,
      message_preview: t.message
    });
  }

  return {
    todayEat,
    dryRun,
    providers: getProviderStatus(),
    totalMatched: tasks.length,
    deliveredCount,
    queuedPreviewCount
  };
}

module.exports = {
  runAutomatedReminders
};
