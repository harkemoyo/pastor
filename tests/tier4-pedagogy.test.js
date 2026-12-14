const fs = require('fs');
const path = require('path');
const http = require('http');
const { Duplex } = require('stream');
const assert = require('assert');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const app = require(path.join(ROOT, 'server.js'));
const cloudStore = require(path.join(ROOT, 'utils/cloud-store.js'));
const { getAppSecret } = require(path.join(ROOT, 'utils/app-secret.js'));
const { selectQuizQuestions, buildQuizAttemptSeed } = require(path.join(ROOT, 'utils/quiz-bank.js'));

const BACKUP_FILES = [
  'courses.json',
  'custom-lessons.json',
  'submissions.json',
  'activity-log.json'
];

function snapshotFiles() {
  const snaps = {};
  for (const name of BACKUP_FILES) {
    const p = path.join(ROOT, 'data', name);
    snaps[p] = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  }
  return snaps;
}

function restoreFiles(snaps) {
  for (const [p, content] of Object.entries(snaps)) {
    if (content === null) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } else {
      fs.writeFileSync(p, content, 'utf8');
    }
  }
}

function makeSignedCookie(user) {
  const payload = Buffer.from(JSON.stringify({ user, exp: Date.now() + 3600000 }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getAppSecret()).update(payload).digest('base64url');
  return `pastors_auth=${payload}.${sig}`;
}

function dispatch(method, url, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const bodyChunks = [];
    const sock = new Duplex({
      autoDestroy: false,
      emitClose: false,
      read() {},
      write(_chunk, _enc, cb) { cb(); }
    });
    sock.remoteAddress = '127.0.0.1';

    const req = new http.IncomingMessage(sock);
    req.method = method;
    req.url = url;
    req.originalUrl = url;
    req.headers = { host: 'localhost:3000', origin: 'http://localhost:3000', ...headers };

    let bodyBuf = null;
    if (body !== null && body !== undefined) {
      bodyBuf = typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
      if (!req.headers['content-type']) req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(bodyBuf.length);
    }

    const res = new http.ServerResponse(req);
    res.assignSocket(sock);

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve({
        status: res.statusCode,
        headers: { ...res.getHeaders() },
        body: Buffer.concat(bodyChunks).toString('utf8')
      });
    };

    const origWrite = res.write.bind(res);
    res.write = function (chunk, encoding, cb) {
      if (chunk) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
      return origWrite(chunk, encoding, cb);
    };
    const origEnd = res.end.bind(res);
    res.end = function (chunk, encoding, cb) {
      if (typeof chunk === 'function') { cb = chunk; chunk = undefined; encoding = undefined; }
      else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
      if (chunk) bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
      const ret = origEnd(chunk, encoding, cb);
      setImmediate(finish);
      return ret;
    };

    res.on('error', reject);
    app.handle(req, res, (err) => {
      if (err) return reject(err);
      if (!done) {
        res.statusCode = 404;
        finish();
      }
    });

    if (bodyBuf) req.push(bodyBuf);
    req.push(null);
  });
}

async function run() {
  const snaps = snapshotFiles();
  const createdUploads = [];
  const keepAlive = setInterval(() => {}, 1000);
  cloudStore._setClientForTests(null);

  try {
    const users = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/users.json'), 'utf8'));
    const admin = users.find(u => u.role === 'super_admin') || users.find(u => u.role === 'admin');
    const student = users.find(u => u.role === 'student' && u.username === 'p1001234') || users.find(u => u.role === 'student');
    const adminCookie = makeSignedCookie(admin);
    const studentCookie = makeSignedCookie(student);

    // ------------------------------------------------------------------------
    // TEST 1: Assignment Handwritten Photo Upload (Sharp -> WebP) + Reject Unsafe Exts
    // ------------------------------------------------------------------------
    const sharp = require('sharp');
    const pngBuffer = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 25, g: 47, b: 71 } }
    }).png().toBuffer();
    const pngDataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`;

    const badExtRes = await dispatch('POST', '/api/courses/1/submissions', {
      headers: { cookie: studentCookie },
      body: {
        module_id: 2,
        topic_id: '2-3',
        submission_type: 'assignment',
        content_text: 'Trying disallowed exe upload',
        attachment_name: 'notes.exe',
        attachment_data_url: pngDataUrl,
        integrity_pledge: true
      }
    });
    assert.strictEqual(badExtRes.status, 400, 'Unsafe attachment extensions (.exe) must be rejected with 400');

    const uploadRes = await dispatch('POST', '/api/courses/1/submissions', {
      headers: { cookie: studentCookie },
      body: {
        module_id: 2,
        topic_id: '2-3',
        submission_type: 'assignment',
        content_text: '',
        attachment_name: 'handwritten-sermon.png',
        attachment_data_url: pngDataUrl,
        integrity_pledge: true
      }
    });
    assert.strictEqual(uploadRes.status, 200, 'Handwritten photo upload without long text must succeed');
    const uploadJson = JSON.parse(uploadRes.body);
    assert.ok(uploadJson.success && uploadJson.submission.attachment_url, 'Submission must include attachment_url');
    assert.ok(uploadJson.submission.attachment_url.endsWith('.webp'), 'Uploaded photo must auto-convert to .webp');
    const uploadedDiskPath = path.join(ROOT, 'public', uploadJson.submission.attachment_url);
    assert.ok(fs.existsSync(uploadedDiskPath), 'Converted WebP file must exist on disk in local mode');
    createdUploads.push(uploadedDiskPath);

    const gradingPage = await dispatch('GET', '/teacher/grading', { headers: { cookie: adminCookie } });
    assert.strictEqual(gradingPage.status, 200);
    assert.ok(gradingPage.body.includes(uploadJson.submission.attachment_url), 'Grading queue must display uploaded photo preview/link');
    console.log('✓ Test 1 passed: Handwritten assignment photo converts to WebP, rejects unsafe exts & renders in grading queue');

    // ------------------------------------------------------------------------
    // TEST 2: Randomized Question Bank + Audio Lesson Metadata
    // ------------------------------------------------------------------------
    const bankPool = Array.from({ length: 6 }, (_, i) => ({
      prompt: `Question Bank Item ${i + 1}`,
      options: { a: `Alpha ${i + 1}`, b: `Beta ${i + 1}`, c: `Gamma ${i + 1}`, d: `Delta ${i + 1}` },
      correct: ['a', 'b', 'c', 'd'][i % 4]
    }));

    const seed1 = buildQuizAttemptSeed({ username: student.username, courseId: 1, moduleId: 2, topicId: 'bank-q', attemptNumber: 1 });
    const seed2 = buildQuizAttemptSeed({ username: student.username, courseId: 1, moduleId: 2, topicId: 'bank-q', attemptNumber: 2 });
    const draw1a = selectQuizQuestions(bankPool, 3, seed1);
    const draw1b = selectQuizQuestions(bankPool, 3, seed1);
    const draw2 = selectQuizQuestions(bankPool, 3, seed2);
    assert.strictEqual(draw1a.length, 3);
    assert.deepStrictEqual(draw1a.map(q => q.prompt), draw1b.map(q => q.prompt), 'Same attempt seed must return deterministic subset across page reloads');
    assert.notDeepStrictEqual(draw1a.map(q => q.prompt), draw2.map(q => q.prompt), 'Attempt #2 must draw a fresh question mix');

    const createBankRes = await dispatch('POST', '/admin/courses/1/modules/2/lessons/new', {
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        topic_type: 'quiz',
        title: 'Doctrine Question Bank Quiz',
        scripture_ref: '2 Timothy 2:15',
        audio_url: 'https://example.org/lessons/theo101-u1.mp3',
        question_draw_count: '3',
        max_score: '100',
        pass_score: '60',
        max_attempts: '3',
        content_html: 'Answer 3 randomized questions from the 6-question bank.',
        quiz_questions_json: JSON.stringify(bankPool)
      }).toString()
    });
    assert.strictEqual(createBankRes.status, 302);

    const customLessons = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/custom-lessons.json'), 'utf8'));
    const createdQuiz = customLessons.find(l => l.title === 'Doctrine Question Bank Quiz');
    assert.ok(createdQuiz, 'Custom question-bank quiz must be persisted');
    assert.strictEqual(createdQuiz.question_draw_count, 3);
    assert.strictEqual(createdQuiz.audio_url, 'https://example.org/lessons/theo101-u1.mp3');

    const coursePageRes = await dispatch('GET', '/courses/1', { headers: { cookie: studentCookie } });
    assert.strictEqual(coursePageRes.status, 200);
    assert.ok(coursePageRes.body.includes('https://example.org/lessons/theo101-u1.mp3'), 'Audio MP3 URL must be exposed in course data');
    assert.ok(coursePageRes.body.includes('scripture-popovers.js'), 'Scripture popovers script must load in course viewer');
    assert.ok(coursePageRes.body.includes('btnLowDataMode') && coursePageRes.body.includes('bpAudioBar'), 'Audio bar & Low-Data toggle must render');
    assert.ok(!coursePageRes.body.includes('data-correct='), 'Quiz answer keys must stay stripped from browser HTML');

    // Grade Attempt #1 using exact drawn subset answers (must score 100%!)
    const serverAttemptSeed = buildQuizAttemptSeed({
      username: student.username,
      courseId: 1,
      moduleId: 2,
      topicId: createdQuiz.topic_key,
      attemptNumber: 1
    });
    const drawnForAttempt1 = selectQuizQuestions(bankPool, 3, serverAttemptSeed);
    const perfectAnswers = {};
    drawnForAttempt1.forEach(q => { perfectAnswers[`q${q.qNum}`] = q.correct; });

    const submitQuizRes = await dispatch('POST', '/api/courses/1/submissions', {
      headers: { cookie: studentCookie },
      body: {
        module_id: 2,
        topic_id: createdQuiz.topic_key,
        submission_type: 'quiz',
        quiz_answers: perfectAnswers
      }
    });
    assert.strictEqual(submitQuizRes.status, 200);
    const quizGrade = JSON.parse(submitQuizRes.body);
    assert.strictEqual(quizGrade.totalQuestions, 3, 'Server must grade the 3 drawn questions, not all 6');
    assert.strictEqual(quizGrade.percent, 100, 'Correct answers for drawn subset must score 100%');
    console.log('✓ Test 2 passed: Randomized Question Bank (3 of 6), server grading, audio URL & key stripping verified');

    // ------------------------------------------------------------------------
    // TEST 3: 1-Click Term Rollover / Course Cloning + Offline Pack API
    // ------------------------------------------------------------------------
    const offlinePackRes = await dispatch('GET', '/api/courses/1/offline-pack', { headers: { cookie: studentCookie } });
    assert.strictEqual(offlinePackRes.status, 200);
    const offlineJson = JSON.parse(offlinePackRes.body);
    assert.ok(offlineJson.success && offlineJson.course && Array.isArray(offlineJson.course.modules));
    assert.ok(!offlinePackRes.body.includes('data-correct='), 'Offline pack must strip quiz answer keys');

    const cloneRes = await dispatch('POST', '/admin/courses/1/clone', {
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ target_term: 'AY2027-T3' }).toString()
    });
    assert.strictEqual(cloneRes.status, 302);
    assert.ok(String(cloneRes.headers.location || '').includes('Cloned'), 'Clone redirect must show confirmation message');

    const updatedCourses = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/courses.json'), 'utf8')).courses;
    const cloned = updatedCourses.find(c => Number(c.cloned_from_id) === 1);
    assert.ok(cloned, 'Cloned course must exist in courses.json');
    assert.strictEqual(cloned.term, 'AY2027-T3');
    assert.ok(cloned.modules.length >= 4, 'Cloned course must carry over source modules');

    const updatedCustomLessons = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/custom-lessons.json'), 'utf8'));
    const clonedQuizLesson = updatedCustomLessons.find(l => Number(l.course_id) === Number(cloned.id) && l.title === 'Doctrine Question Bank Quiz');
    assert.ok(clonedQuizLesson, 'Cloned course must duplicate all custom lessons & question banks cleanly');
    console.log('✓ Test 3 passed: 1-click Term Rollover cloning & Offline Study Pack API verified');

    console.log('✓ Tier 4 Pedagogy suite passed (3/3 checks)');
  } finally {
    cloudStore._setClientForTests(null);
    clearInterval(keepAlive);
    restoreFiles(snaps);
    for (const f of createdUploads) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

run().catch(err => {
  console.error('TIER 4 TEST FAILED:', err);
  process.exit(1);
});
