const fs = require('fs');
const path = require('path');
const http = require('http');
const { Duplex } = require('stream');
const assert = require('assert');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const app = require(path.join(ROOT, 'server.js'));
const { sanitizeRichHtml } = require(path.join(ROOT, 'utils/sanitize-html.js'));
const { _resetRateLimitsForTests } = require(path.join(ROOT, 'middleware/security.js'));
const { getAppSecret, LEGACY_DEV_FALLBACK } = require(path.join(ROOT, 'utils/app-secret.js'));
const notifications = require(path.join(ROOT, 'utils/notifications.js'));

const BACKUP_FILES = [
  'users.json',
  'reset-codes.json',
  'library.json',
  'custom-lessons.json',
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
    req.headers = { host: 'localhost:3000', ...headers };

    let bodyBuf = null;
    if (body !== null && body !== undefined) {
      bodyBuf = typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
      if (!req.headers['content-type']) {
        req.headers['content-type'] = 'application/json';
      }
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
      if (chunk) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
      }
      return origWrite(chunk, encoding, cb);
    };

    const origEnd = res.end.bind(res);
    res.end = function (chunk, encoding, cb) {
      if (typeof chunk === 'function') {
        cb = chunk; chunk = undefined; encoding = undefined;
      } else if (typeof encoding === 'function') {
        cb = encoding; encoding = undefined;
      }
      if (chunk) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
      }
      const ret = origEnd(chunk, encoding, cb);
      setImmediate(finish);
      return ret;
    };
    res.on('error', reject);

    if (bodyBuf) req.push(bodyBuf);
    req.push(null);
    app(req, res);
  });
}

function signAuthCookie(user) {
  const secret = getAppSecret();
  const payload = Buffer.from(JSON.stringify({ user, exp: Date.now() + 3600000 }), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `pastors_auth=${encodeURIComponent(`${payload}.${sig}`)}`;
}

async function run() {
  const keepAlive = setInterval(() => {}, 5000);
  const snaps = snapshotFiles();
  const origNodeEnv = process.env.NODE_ENV;
  const origSecret = process.env.SESSION_SECRET;

  try {
    _resetRateLimitsForTests();
    const rcPath = path.join(ROOT, 'data/reset-codes.json');
    if (fs.existsSync(rcPath)) fs.unlinkSync(rcPath);

    const adminCookie = signAuthCookie({ username: 'a1000001', full_name: 'Admin User', role: 'super_admin' });
    const studentCookie = signAuthCookie({ username: 'p1001234', full_name: 'Pastor James Okonkwo', role: 'student', student_id: 'IDA-DEMO-2' });

    // TEST 1: Security headers & production secret guard
    const loginGet = await dispatch('GET', '/login', { headers: { 'x-forwarded-proto': 'https' } });
    assert.strictEqual(loginGet.status, 200);
    assert.strictEqual(loginGet.headers['x-powered-by'], undefined);
    assert.strictEqual(loginGet.headers['x-content-type-options'], 'nosniff');
    assert.strictEqual(loginGet.headers['x-frame-options'], 'DENY');
    assert.ok(String(loginGet.headers['content-security-policy'] || '').includes("object-src 'none'"));

    process.env.NODE_ENV = 'production';
    delete process.env.SESSION_SECRET;
    assert.notStrictEqual(getAppSecret(), LEGACY_DEV_FALLBACK);
    process.env.NODE_ENV = origNodeEnv || '';
    if (origSecret !== undefined) process.env.SESSION_SECRET = origSecret;

    // TEST 2: CSRF Same-Origin Guard
    const crossOrigin = await dispatch('POST', '/admin/fees/settings', {
      headers: { cookie: adminCookie, origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'term_fee_amount=KES+0'
    });
    assert.strictEqual(crossOrigin.status, 403);

    const sameOriginResetIssue = await dispatch('POST', '/admin/students/p1001234/reset-code', {
      headers: { cookie: adminCookie, origin: 'http://localhost:3000', 'content-type': 'application/x-www-form-urlencoded' },
      body: ''
    });
    assert.strictEqual(sameOriginResetIssue.status, 302);

    // TEST 3: XSS Sanitizer
    const clean = sanitizeRichHtml('<p onclick="x()">Safe</p><script>bad()</script><a href="javascript:alert(1)">no</a>');
    assert.ok(!/<script|onclick|javascript:/i.test(clean) && clean.includes('<p>Safe</p>'));

    // TEST 4: Phone-only takeover blocked + single-use Registrar OTP
    const phoneOnly = await dispatch('POST', '/forgot-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ identifier: 'p1001234', phone: '0712345678', new_password: 'hackedpassword', confirm_password: 'hackedpassword' }).toString()
    });
    assert.ok(phoneOnly.body.includes('Registrar One-Time Reset Code is required'));

    const issuedCode = decodeURIComponent(String(sameOriginResetIssue.headers.location || '').match(/reset_code=([^&]+)/)[1]);
    assert.ok(!fs.readFileSync(rcPath, 'utf8').includes(issuedCode), 'Reset code must be hashed at rest');

    const okReset = await dispatch('POST', '/forgot-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reset_mode: 'code', identifier: 'p1001234', reset_code: issuedCode, new_password: 'SafeNewPass2027', confirm_password: 'SafeNewPass2027' }).toString()
    });
    assert.ok(okReset.body.includes('Password Updated!'));

    const replay = await dispatch('POST', '/forgot-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reset_mode: 'code', identifier: 'p1001234', reset_code: issuedCode, new_password: 'ReplayPass2027', confirm_password: 'ReplayPass2027' }).toString()
    });
    assert.ok(replay.body.includes('No active reset code') || replay.body.includes('expired'));

    // TEST 5: Rate limiter enforces 429
    _resetRateLimitsForTests();
    for (let i = 0; i < 8; i++) {
      await dispatch('POST', '/forgot-password', {
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ reset_mode: 'email', identifier: 'a@b.test' }).toString()
      });
    }
    const limited = await dispatch('POST', '/forgot-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reset_mode: 'email', identifier: 'a@b.test' }).toString()
    });
    assert.strictEqual(limited.status, 429);

    // TEST 6: Signed Email Reset Link delivery (Resend) + single-use /reset-password completion
    _resetRateLimitsForTests();
    const origResend = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    const unconfiguredEmailRes = await dispatch('POST', '/forgot-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reset_mode: 'email', identifier: 'p1001234' }).toString()
    });
    assert.ok(unconfiguredEmailRes.body.includes('not configured'), 'Unconfigured email reset must surface clear guidance instead of false success');

    let capturedResetLink = '';
    process.env.RESEND_API_KEY = 're_test_key';
    notifications._setFetchForTests(async (url, opts) => {
      if (String(url).includes('api.resend.com/emails')) {
        const parsed = JSON.parse(opts.body);
        const match = String(parsed.text || '').match(/https?:\/\/[^\s]+\/reset-password\?token=[^\s]+/);
        if (match) capturedResetLink = match[0];
        return { ok: true, status: 200, text: async () => '{"id":"msg_1"}' };
      }
      return { ok: false, status: 500, text: async () => '' };
    });

    const emailSentRes = await dispatch('POST', '/forgot-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reset_mode: 'email', identifier: 'p1001234' }).toString()
    });
    assert.ok(emailSentRes.body.includes('Check Your Email Inbox'), 'Configured email reset must render confirmation');
    assert.ok(capturedResetLink.includes('/reset-password?token='), 'Resend payload must include signed /reset-password token link');

    const tokenVal = decodeURIComponent(capturedResetLink.split('token=')[1]);
    const resetGet = await dispatch('GET', `/reset-password?token=${encodeURIComponent(tokenVal)}`);
    assert.strictEqual(resetGet.status, 200);
    assert.ok(resetGet.body.includes('completeResetPasswordForm'));

    const resetPost = await dispatch('POST', '/reset-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        reset_token: tokenVal,
        new_password: 'EmailResetPass2027',
        confirm_password: 'EmailResetPass2027'
      }).toString()
    });
    assert.ok(resetPost.body.includes('Password Updated!'), 'Valid email token must reset password');

    const tokenReplay = await dispatch('POST', '/reset-password', {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        reset_token: tokenVal,
        new_password: 'ReplayPass2027',
        confirm_password: 'ReplayPass2027'
      }).toString()
    });
    assert.ok(tokenReplay.body.includes('invalid or has already expired'), 'Email token must burn after single use');

    if (origResend !== undefined) process.env.RESEND_API_KEY = origResend;
    else delete process.env.RESEND_API_KEY;
    notifications._setFetchForTests(null);

    console.log('✓ Tier 1 Security suite passed (6/6 checks)');
  } finally {
    notifications._setFetchForTests(null);
    _resetRateLimitsForTests();
    process.env.NODE_ENV = origNodeEnv || '';
    if (origSecret !== undefined) process.env.SESSION_SECRET = origSecret;
    clearInterval(keepAlive);
    restoreFiles(snaps);
  }
}

run().catch(err => {
  console.error('TIER 1 TEST FAILED:', err);
  process.exit(1);
});
