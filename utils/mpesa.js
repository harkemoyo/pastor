/**
 * Safaricom M-Pesa Daraja STK Push & Verified Callback Handler
 * Supports instant Lipa Na M-Pesa Online payment prompts when Daraja env vars
 * are configured, while validating callbacks against pending CheckoutRequestIDs
 * and fee amounts before auto-unlocking student courses.
 */
const crypto = require('crypto');
const { readLocalJson, writeLocalJson } = require('./lms-store');
const { getFeeSettings, getFeeAccount, setFeeStatus } = require('./registrar-store');

const STK_STORE_FILE = 'mpesa-requests.json';
let fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;

function _setFetchForTests(mockFetch) {
  fetchImpl = mockFetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
}

function isDarajaConfigured() {
  return Boolean(
    process.env.MPESA_CONSUMER_KEY &&
    process.env.MPESA_CONSUMER_SECRET &&
    process.env.MPESA_SHORTCODE &&
    process.env.MPESA_PASSKEY
  );
}

function getDarajaBaseUrl() {
  return process.env.MPESA_ENV === 'production'
    ? 'https://api.safaricom.co.ke'
    : 'https://sandbox.safaricom.co.ke';
}

function parseFeeKesAmount(rawFee) {
  const cleaned = String(rawFee || '').replace(/,/g, '');
  const match = cleaned.match(/\d+/);
  const val = match ? parseInt(match[0], 10) : 0;
  return Number.isFinite(val) && val > 0 ? val : 0;
}

function normalizeSafaricomMsisdn(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length === 10) {
    digits = '254' + digits.slice(1);
  } else if (digits.length === 9 && (digits.startsWith('7') || digits.startsWith('1'))) {
    digits = '254' + digits;
  }
  if (!/^254[17]\d{8}$/.test(digits)) return '';
  return digits;
}

function getDarajaTimestamp() {
  // East Africa Time YYYYMMDDHHmmss
  const now = new Date(Date.now() + 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    now.getUTCFullYear() +
    pad(now.getUTCMonth() + 1) +
    pad(now.getUTCDate()) +
    pad(now.getUTCHours()) +
    pad(now.getUTCMinutes()) +
    pad(now.getUTCSeconds())
  );
}

function listStkRequests() {
  const rows = readLocalJson(STK_STORE_FILE, []);
  return Array.isArray(rows) ? rows : [];
}

function saveStkRequests(rows) {
  writeLocalJson(STK_STORE_FILE, (rows || []).slice(0, 300));
}

function getStkRequest(checkoutRequestId) {
  return listStkRequests().find(r => r && r.checkout_request_id === checkoutRequestId) || null;
}

async function fetchDarajaAccessToken() {
  const key = process.env.MPESA_CONSUMER_KEY;
  const secret = process.env.MPESA_CONSUMER_SECRET;
  const creds = Buffer.from(`${key}:${secret}`).toString('base64');
  const res = await fetchImpl(`${getDarajaBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`, {
    method: 'GET',
    headers: { Authorization: `Basic ${creds}` }
  });
  if (!res.ok) {
    throw new Error(`Daraja OAuth failed (HTTP ${res.status})`);
  }
  const data = await res.json();
  if (!data || !data.access_token) {
    throw new Error('Daraja OAuth did not return an access token.');
  }
  return data.access_token;
}

async function initiateStkPush({ user, phone, callbackBaseUrl }) {
  if (!isDarajaConfigured()) {
    return {
      error: 'Direct M-Pesa prompt (STK Push) is not configured yet. Please pay via Paybill and enter your SMS confirmation code below.'
    };
  }
  if (!fetchImpl) {
    return { error: 'Network HTTP client unavailable in this runtime.' };
  }

  const msisdn = normalizeSafaricomMsisdn(phone);
  if (!msisdn) {
    return { error: 'Enter a valid Safaricom phone number (for example: 0712 345 678 or 254712345678).' };
  }

  const username = String(user.username || user.email || '').trim().toLowerCase();
  const settings = getFeeSettings();
  const account = getFeeAccount(username);
  if (account.status === 'paid' || account.status === 'exempt') {
    return { error: 'Your term fees are already cleared. Thank you!' };
  }

  const amount = parseFeeKesAmount(account.amount_due || settings.term_fee_amount);
  if (amount <= 0) {
    return { error: 'Term fee amount could not be calculated. Please contact the Registrar.' };
  }

  const shortcode = String(process.env.MPESA_SHORTCODE).trim();
  const passkey = String(process.env.MPESA_PASSKEY).trim();
  const timestamp = getDarajaTimestamp();
  const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');
  const transactionType = process.env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline';

  const cbSecret = String(process.env.MPESA_CALLBACK_SECRET || '').trim();
  const base = String(process.env.MPESA_CALLBACK_URL || `${callbackBaseUrl}/api/mpesa/callback`).trim();
  const callbackUrl = cbSecret && !base.includes('token=')
    ? `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(cbSecret)}`
    : base;

  const accessToken = await fetchDarajaAccessToken();
  const accountRef = String(user.student_id || username).toUpperCase().slice(0, 12);

  const res = await fetchImpl(`${getDarajaBaseUrl()}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: transactionType,
      Amount: amount,
      PartyA: msisdn,
      PartyB: process.env.MPESA_TILL_NUMBER || shortcode,
      PhoneNumber: msisdn,
      CallBackURL: callbackUrl,
      AccountReference: accountRef,
      TransactionDesc: `Pastors LMS Fees (${account.term_code})`
    })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || String(data.ResponseCode) !== '0' || !data.CheckoutRequestID) {
    return {
      error: data.errorMessage || data.ResponseDescription || 'Could not send M-Pesa prompt to your phone. Please check your number or enter your Paybill code manually.'
    };
  }

  const all = listStkRequests();
  const record = {
    checkout_request_id: String(data.CheckoutRequestID),
    merchant_request_id: String(data.MerchantRequestID || ''),
    username,
    student_id: String(user.student_id || username),
    student_name: String(user.full_name || username),
    phone: msisdn,
    amount,
    status: 'pending',
    receipt_number: null,
    result_desc: data.CustomerMessage || 'M-Pesa prompt sent to phone',
    created_at: new Date().toISOString(),
    completed_at: null
  };
  all.unshift(record);
  saveStkRequests(all);

  return { success: true, request: record };
}

function verifyWebhookToken(providedToken) {
  const expected = String(process.env.MPESA_CALLBACK_SECRET || '').trim();
  if (!expected) return true;
  const incoming = String(providedToken || '').trim();
  if (!incoming) return false;
  const a = Buffer.from(incoming, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function handleDarajaCallback(body, { token = '' } = {}) {
  if (!verifyWebhookToken(token)) {
    return { statusCode: 403, error: 'Unauthorized M-Pesa callback token.' };
  }

  const stk = body && body.Body && body.Body.stkCallback;
  if (!stk || !stk.CheckoutRequestID) {
    return { statusCode: 400, error: 'Invalid Daraja stkCallback payload.' };
  }

  const checkoutId = String(stk.CheckoutRequestID);
  const all = listStkRequests();
  const idx = all.findIndex(r => r && r.checkout_request_id === checkoutId);
  if (idx < 0) {
    return { statusCode: 404, error: 'CheckoutRequestID not found.' };
  }

  const reqRec = all[idx];
  if (reqRec.status === 'completed') {
    return { statusCode: 200, ok: true, alreadyProcessed: true, request: reqRec };
  }

  const resultCode = Number(stk.ResultCode);
  const resultDesc = String(stk.ResultDesc || '').trim();

  if (resultCode !== 0) {
    all[idx] = {
      ...reqRec,
      status: 'failed',
      result_desc: resultDesc || `Cancelled or failed (code ${resultCode})`,
      completed_at: new Date().toISOString()
    };
    saveStkRequests(all);
    return { statusCode: 200, ok: true, paid: false, request: all[idx] };
  }

  const items = (stk.CallbackMetadata && Array.isArray(stk.CallbackMetadata.Item)) ? stk.CallbackMetadata.Item : [];
  const getItem = (name) => {
    const found = items.find(i => i && i.Name === name);
    return found ? found.Value : undefined;
  };

  const receipt = String(getItem('MpesaReceiptNumber') || '').trim().toUpperCase();
  const paidAmount = Number(getItem('Amount') || 0);

  if (!receipt || paidAmount < reqRec.amount) {
    all[idx] = {
      ...reqRec,
      status: 'failed',
      result_desc: `Callback amount (${paidAmount}) or receipt invalid`,
      completed_at: new Date().toISOString()
    };
    saveStkRequests(all);
    return { statusCode: 200, ok: true, paid: false, request: all[idx] };
  }

  all[idx] = {
    ...reqRec,
    status: 'completed',
    receipt_number: receipt,
    paid_amount: paidAmount,
    result_desc: resultDesc || 'Confirmed via M-Pesa',
    completed_at: new Date().toISOString()
  };
  saveStkRequests(all);

  setFeeStatus(reqRec.username, {
    status: 'paid',
    payment_method: 'M-Pesa STK Push',
    payment_reference: receipt,
    admin_note: `Auto-verified via M-Pesa STK Push (${receipt})`,
    verified_by: 'M-Pesa Daraja Auto',
    student_id: reqRec.student_id,
    student_name: reqRec.student_name
  });

  return { statusCode: 200, ok: true, paid: true, receipt_number: receipt, request: all[idx] };
}

module.exports = {
  isDarajaConfigured,
  parseFeeKesAmount,
  normalizeSafaricomMsisdn,
  initiateStkPush,
  handleDarajaCallback,
  getStkRequest,
  listStkRequests,
  _setFetchForTests
};
