const fs = require('fs');
const path = require('path');
const http = require('http');
const { Duplex } = require('stream');
const assert = require('assert');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const app = require(path.join(ROOT, 'server.js'));
const mpesa = require(path.join(ROOT, 'utils/mpesa.js'));
const notifications = require(path.join(ROOT, 'utils/notifications.js'));
const { _resetRateLimitsForTests } = require(path.join(ROOT, 'middleware/security.js'));
const { getAppSecret } = require(path.join(ROOT, 'utils/app-secret.js'));
const { getEastAfricaNow, addDaysIso } = require(path.join(ROOT, 'utils/lms-store.js'));

const BACKUP_FILES = [
  'fees.json',
  'mpesa-requests.json',
  'reminders.json',
  'timetable.json',
  'terms.json',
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
  const savedEnv = {
    MPESA_CONSUMER_KEY: process.env.MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET: process.env.MPESA_CONSUMER_SECRET,
    MPESA_SHORTCODE: process.env.MPESA_SHORTCODE,
    MPESA_PASSKEY: process.env.MPESA_PASSKEY,
    MPESA_CALLBACK_SECRET: process.env.MPESA_CALLBACK_SECRET,
    CRON_SECRET: process.env.CRON_SECRET,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    AFRICASTALKING_API_KEY: process.env.AFRICASTALKING_API_KEY,
    AFRICASTALKING_USERNAME: process.env.AFRICASTALKING_USERNAME
  };

  try {
    _resetRateLimitsForTests();
    ['fees.json', 'mpesa-requests.json', 'reminders.json', 'timetable.json', 'terms.json'].forEach(f => {
      const p = path.join(ROOT, 'data', f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });

    const adminCookie = signAuthCookie({ username: 'a1000001', full_name: 'Admin User', role: 'super_admin' });
    const studentCookie = signAuthCookie({
      username: 'p1001234',
      full_name: 'Pastor James Okonkwo',
      role: 'student',
      student_id: 'IDA-DEMO-2',
      email: 'oko@example.com',
      phone: '0712345678'
    });

    // =========================================================================
    // TEST 1: M-Pesa Daraja STK Push Initiation & Verified Auto-Unlock Callback
    // =========================================================================
    process.env.MPESA_CONSUMER_KEY = 'test-key';
    process.env.MPESA_CONSUMER_SECRET = 'test-secret';
    process.env.MPESA_SHORTCODE = '174379';
    process.env.MPESA_PASSKEY = 'test-passkey';
    process.env.MPESA_CALLBACK_SECRET = 'daraja-webhook-secret-2027';

    // Enable fee lock cleanly
    await dispatch('POST', '/admin/fees/settings', {
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        enforce_fee_lock: 'on',
        term_fee_amount: 'KES 2,500',
        grace_days: '0',
        paybill_number: '174379'
      }).toString()
    });

    const lockedBefore = await dispatch('GET', '/courses', { headers: { cookie: studentCookie } });
    assert.strictEqual(lockedBefore.status, 302);
    assert.strictEqual(lockedBefore.headers.location, '/fees?locked=1');

    const stkCaptured = [];
    mpesa._setFetchForTests(async (url, opts) => {
      stkCaptured.push({ url, opts });
      if (url.includes('/oauth/')) {
        return { ok: true, status: 200, async json() { return { access_token: 'mock-daraja-token' }; } };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            ResponseCode: '0',
            MerchantRequestID: 'merch-1',
            CheckoutRequestID: 'ws_CO_TEST123',
            CustomerMessage: 'Success. Request accepted for processing'
          };
        }
      };
    });

    const feesGet = await dispatch('GET', '/fees', { headers: { cookie: studentCookie } });
    assert.strictEqual(feesGet.status, 200);
    assert.ok(feesGet.body.includes('feeStkPushForm'), '/fees must show STK push form when Daraja is configured');

    const stkPushRes = await dispatch('POST', '/fees/stk-push', {
      headers: { cookie: studentCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ stk_phone: '0712345678' }).toString()
    });
    assert.strictEqual(stkPushRes.status, 302);
    assert.ok(String(stkPushRes.headers.location || '').includes('stk_checkout=ws_CO_TEST123'));
    const pushReqBody = JSON.parse(stkCaptured.find(c => c.url.includes('processrequest')).opts.body);
    assert.strictEqual(pushReqBody.Amount, 2500);
    assert.strictEqual(pushReqBody.PhoneNumber, '254712345678');

    const statusPending = await dispatch('GET', '/fees/stk-status/ws_CO_TEST123', { headers: { cookie: studentCookie } });
    assert.strictEqual(JSON.parse(statusPending.body).paid, false);

    // Wrong webhook token rejected (403)
    const badTokenCb = await dispatch('POST', '/api/mpesa/callback?token=wrong-secret', {
      body: { Body: { stkCallback: { CheckoutRequestID: 'ws_CO_TEST123', ResultCode: 0 } } }
    });
    assert.strictEqual(badTokenCb.status, 403);

    // Valid Daraja callback unlocks fees & /courses immediately!
    const validCb = await dispatch('POST', `/api/mpesa/callback?token=${process.env.MPESA_CALLBACK_SECRET}`, {
      body: {
        Body: {
          stkCallback: {
            MerchantRequestID: 'merch-1',
            CheckoutRequestID: 'ws_CO_TEST123',
            ResultCode: 0,
            ResultDesc: 'The service request is processed successfully.',
            CallbackMetadata: {
              Item: [
                { Name: 'Amount', Value: 2500 },
                { Name: 'MpesaReceiptNumber', Value: 'SKT9XYZ123' },
                { Name: 'PhoneNumber', Value: 254712345678 }
              ]
            }
          }
        }
      }
    });
    assert.strictEqual(validCb.status, 200);
    assert.strictEqual(JSON.parse(validCb.body).paid, true);

    const statusPaid = await dispatch('GET', '/fees/stk-status/ws_CO_TEST123', { headers: { cookie: studentCookie } });
    const paidJson = JSON.parse(statusPaid.body);
    assert.strictEqual(paidJson.paid, true);
    assert.strictEqual(paidJson.receipt_number, 'SKT9XYZ123');

    const unlockedAfterCb = await dispatch('GET', '/courses', { headers: { cookie: studentCookie } });
    assert.strictEqual(unlockedAfterCb.status, 200, 'Verified Daraja STK callback must unlock courses immediately');
    console.log('✓ Test 1 passed: M-Pesa Daraja STK Push, webhook secret verification & automatic course unlock');

    // =========================================================================
    // TEST 2: Automated Daily Reminder Cron, Provider Dispatch & Deduplication
    // =========================================================================
    delete process.env.CRON_SECRET;
    const noCronSecret = await dispatch('GET', '/api/cron/reminders');
    assert.strictEqual(noCronSecret.status, 503, 'Cron endpoint without CRON_SECRET must return 503');

    process.env.CRON_SECRET = 'cron-secret-token-2027';
    const badCronAuth = await dispatch('GET', '/api/cron/reminders', {
      headers: { authorization: 'Bearer wrong-token' }
    });
    assert.strictEqual(badCronAuth.status, 401, 'Wrong Bearer token must return 401');

    // Schedule a live seminar for tomorrow EAT so auto-live-session picks it up
    const tomorrowEat = addDaysIso(getEastAfricaNow().isoDate, 1);
    await dispatch('POST', '/admin/timetable/save', {
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        course_id: '1',
        title: 'Automated Cron Reminder Seminar',
        session_date: tomorrowEat,
        start_time: '19:00',
        end_time: '20:30',
        mode: 'Zoom / Online',
        venue_or_link: 'https://zoom.us/j/auto-cron-test'
      }).toString()
    });

    // Set student preference to 'both' and configure Resend + Africa's Talking mocks
    await dispatch('POST', '/academics/reminder-prefs', {
      headers: { cookie: studentCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        phone: '+254712345678',
        channel: 'both',
        deadline_reminders: 'on',
        session_reminders: 'on'
      }).toString()
    });

    process.env.RESEND_API_KEY = 're_test_key';
    process.env.AFRICASTALKING_API_KEY = 'at_test_key';
    process.env.AFRICASTALKING_USERNAME = 'sandbox';
    const outboundCalls = [];
    notifications._setFetchForTests(async (url, opts) => {
      outboundCalls.push({ url, opts });
      return { ok: true, status: 200, async json() { return { id: 'ok' }; } };
    });

    const cronRun1 = await dispatch('GET', '/api/cron/reminders?force=1', {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }
    });
    assert.strictEqual(cronRun1.status, 200);
    const run1Json = JSON.parse(cronRun1.body);
    assert.ok(run1Json.totalMatched >= 1 && run1Json.deliveredCount >= 1, 'Cron run must deliver reminders');
    assert.ok(outboundCalls.some(c => c.url.includes('resend.com/emails')), 'Must call Resend Email API');
    assert.ok(outboundCalls.some(c => c.url.includes('africastalking.com')), 'Must call Africa\'s Talking SMS API');

    // Running cron a second time same day must deduplicate!
    const countBeforeRun2 = outboundCalls.length;
    const cronRun2 = await dispatch('GET', '/api/cron/reminders?force=1', {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }
    });
    assert.strictEqual(cronRun2.status, 200);
    assert.strictEqual(JSON.parse(cronRun2.body).totalMatched, 0, 'Same-day reminders must be deduplicated');
    assert.strictEqual(outboundCalls.length, countBeforeRun2);

    // Staff manual trigger & provider status badge on /teacher/reminders
    const remPage = await dispatch('GET', '/teacher/reminders', { headers: { cookie: adminCookie } });
    assert.strictEqual(remPage.status, 200);
    assert.ok(remPage.body.includes('autoRemindersCard') && remPage.body.includes('btnRunAutoReminders'));

    const manualTrigger = await dispatch('POST', '/teacher/reminders/auto-run', {
      headers: { cookie: adminCookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: 'dry_run=1'
    });
    assert.strictEqual(manualTrigger.status, 302);
    assert.ok(String(manualTrigger.headers.location || '').includes('success='));

    console.log('✓ Test 2 passed: Automated reminder cron, Resend/Africa\'s Talking dispatch & same-day deduplication');
    console.log('✓ Tier 3 Automation & M-Pesa suite passed (2/2 checks)');
  } finally {
    mpesa._setFetchForTests(null);
    notifications._setFetchForTests(null);
    _resetRateLimitsForTests();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearInterval(keepAlive);
    restoreFiles(snaps);
  }
}

run().catch(err => {
  console.error('TIER 3 TEST FAILED:', err);
  process.exit(1);
});
