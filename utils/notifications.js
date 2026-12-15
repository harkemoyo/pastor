/**
 * Multi-Channel Notification Dispatcher (Zero External Dependencies)
 * Sends automated Email (Resend API), SMS (Africa's Talking), and WhatsApp
 * Cloud API messages when configured in environment variables, and falls back
 * gracefully to logged manual/preview mode when provider keys are not set.
 */

let fetchImpl = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;

function _setFetchForTests(mockFetch) {
  fetchImpl = mockFetch || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
}

function getProviderStatus() {
  return {
    email: Boolean(process.env.RESEND_API_KEY),
    sms: Boolean(process.env.AFRICASTALKING_API_KEY && process.env.AFRICASTALKING_USERNAME),
    whatsapp: Boolean(process.env.WHATSAPP_CLOUD_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID)
  };
}

function normalizeE164Phone(phone) {
  if (!phone) return '';
  let digits = String(phone).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length === 10) {
    digits = '254' + digits.slice(1);
  }
  if (digits.length < 9) return '';
  return '+' + digits;
}

async function sendEmail({ to, subject, text, html }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { sent: false, status: 'skipped_unconfigured', provider: 'resend' };
  if (!to || !String(to).includes('@')) return { sent: false, status: 'skipped_no_email', provider: 'resend' };
  if (!fetchImpl) return { sent: false, status: 'skipped_no_fetch', provider: 'resend' };

  const from = process.env.EMAIL_FROM || 'Pastors LMS <no-reply@ida-africa.org>';
  const payload = { from, to: [String(to).trim()], subject, text };
  if (html) payload.html = html;

  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      let detail = '';
      try { detail = await res.text(); } catch {}
      console.warn(`[notifications] Resend HTTP ${res.status}:`, detail.slice(0, 200));
      return { sent: false, status: `http_${res.status}`, error: detail, provider: 'resend' };
    }
    return { sent: true, status: 'sent', provider: 'resend' };
  } catch (err) {
    console.warn('[notifications] Resend network error:', err.message);
    return { sent: false, status: 'network_error', error: err.message, provider: 'resend' };
  }
}

async function sendSms({ toPhone, message }) {
  const apiKey = process.env.AFRICASTALKING_API_KEY;
  const username = process.env.AFRICASTALKING_USERNAME;
  if (!apiKey || !username) return { sent: false, status: 'skipped_unconfigured', provider: 'africastalking' };
  const e164 = normalizeE164Phone(toPhone);
  if (!e164) return { sent: false, status: 'skipped_no_phone', provider: 'africastalking' };
  if (!fetchImpl) return { sent: false, status: 'skipped_no_fetch', provider: 'africastalking' };

  const endpoint = username === 'sandbox'
    ? 'https://api.sandbox.africastalking.com/version1/messaging'
    : 'https://api.africastalking.com/version1/messaging';

  const body = new URLSearchParams({
    username,
    to: e164,
    message: String(message || '').slice(0, 480)
  });
  if (process.env.AFRICASTALKING_SENDER_ID) {
    body.set('from', process.env.AFRICASTALKING_SENDER_ID);
  }

  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        apiKey,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString()
    });
    if (!res.ok) {
      return { sent: false, status: `http_${res.status}`, provider: 'africastalking' };
    }
    return { sent: true, status: 'sent', provider: 'africastalking' };
  } catch (err) {
    return { sent: false, status: 'network_error', error: err.message, provider: 'africastalking' };
  }
}

async function sendWhatsAppCloud({ toPhone, message }) {
  const token = process.env.WHATSAPP_CLOUD_TOKEN;
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneNumberId) return { sent: false, status: 'skipped_unconfigured', provider: 'whatsapp_cloud' };
  const e164 = normalizeE164Phone(toPhone);
  if (!e164) return { sent: false, status: 'skipped_no_phone', provider: 'whatsapp_cloud' };
  if (!fetchImpl) return { sent: false, status: 'skipped_no_fetch', provider: 'whatsapp_cloud' };

  const waDigits = e164.replace(/^\+/, '');
  try {
    const res = await fetchImpl(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: waDigits,
        type: 'text',
        text: { body: String(message || '').slice(0, 1024) }
      })
    });
    if (!res.ok) {
      return { sent: false, status: `http_${res.status}`, provider: 'whatsapp_cloud' };
    }
    return { sent: true, status: 'sent', provider: 'whatsapp_cloud' };
  } catch (err) {
    return { sent: false, status: 'network_error', error: err.message, provider: 'whatsapp_cloud' };
  }
}

async function dispatchToStudent({ student, prefs, subject, message }) {
  const channel = (prefs && prefs.channel) || 'whatsapp';
  const targetPhone = (prefs && prefs.phone) || (student && student.phone) || '';
  const targetEmail = (student && student.email) || '';
  const results = [];

  if (channel === 'whatsapp' || channel === 'both') {
    const waRes = await sendWhatsAppCloud({ toPhone: targetPhone, message });
    results.push(waRes);
    // Fall back to SMS if WhatsApp Cloud API is unconfigured but SMS is configured
    if (!waRes.sent && waRes.status === 'skipped_unconfigured') {
      const smsRes = await sendSms({ toPhone: targetPhone, message });
      results.push(smsRes);
    }
  }
  if (channel === 'email' || channel === 'both') {
    results.push(await sendEmail({ to: targetEmail, subject, text: message }));
  }

  const anySent = results.some(r => r.sent);
  return {
    delivered: anySent,
    results
  };
}

module.exports = {
  getProviderStatus,
  normalizeE164Phone,
  sendEmail,
  sendSms,
  sendWhatsAppCloud,
  dispatchToStudent,
  _setFetchForTests
};
