/**
 * Registrar One-Time Password Reset Codes
 * Replaces insecure phone-only password resets with short-lived, single-use,
 * SHA-256-hashed codes issued by an Admin/Registrar for pastors who need help.
 */
const crypto = require('crypto');
const { readLocalJson, writeLocalJson } = require('./lms-store');

const STORE_FILE = 'reset-codes.json';
const CODE_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_ATTEMPTS = 5;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function hashCode(rawCode) {
  const normalized = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function generateHumanCode() {
  const bytes = crypto.randomBytes(6);
  let body = '';
  for (let i = 0; i < 6; i++) {
    body += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return `IDA-${body}`;
}

function loadStore() {
  const raw = readLocalJson(STORE_FILE, {});
  return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...raw } : {};
}

function pruneExpired(store) {
  const now = Date.now();
  const next = {};
  for (const [k, v] of Object.entries(store)) {
    if (v && v.expires_at && new Date(v.expires_at).getTime() > now) {
      next[k] = v;
    }
  }
  return next;
}

function createResetCode(username, { issuedBy = 'Registrar', studentName = '' } = {}) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return null;

  const store = pruneExpired(loadStore());
  const rawCode = generateHumanCode();
  const now = Date.now();
  const expiresAt = new Date(now + CODE_TTL_MS).toISOString();

  store[key] = {
    code_hash: hashCode(rawCode),
    issued_by: String(issuedBy || 'Registrar').trim(),
    student_name: String(studentName || key).trim(),
    issued_at: new Date(now).toISOString(),
    expires_at: expiresAt,
    attempts: 0
  };
  writeLocalJson(STORE_FILE, store);

  return {
    code: rawCode,
    expires_at: expiresAt,
    ttlMinutes: 30
  };
}

function getActiveResetCodeMeta(username) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return null;
  const store = pruneExpired(loadStore());
  const entry = store[key];
  if (!entry) return null;
  return {
    issued_by: entry.issued_by,
    issued_at: entry.issued_at,
    expires_at: entry.expires_at,
    attempts_remaining: Math.max(0, MAX_ATTEMPTS - (Number(entry.attempts) || 0))
  };
}

function verifyAndConsumeResetCode(username, rawCode) {
  const key = String(username || '').trim().toLowerCase();
  if (!key || !rawCode) {
    return { valid: false, reason: 'Enter both your username/email and the Registrar one-time reset code.' };
  }

  const store = pruneExpired(loadStore());
  const entry = store[key];
  if (!entry || !entry.code_hash) {
    return { valid: false, reason: 'No active reset code was found for this account, or the code has expired (valid 30 minutes). Please ask the Registrar for a fresh code.' };
  }

  const incomingHash = hashCode(rawCode);
  const a = Buffer.from(incomingHash, 'hex');
  const b = Buffer.from(String(entry.code_hash), 'hex');
  const matches = a.length === b.length && crypto.timingSafeEqual(a, b);

  if (!matches) {
    const nextAttempts = (Number(entry.attempts) || 0) + 1;
    if (nextAttempts >= MAX_ATTEMPTS) {
      delete store[key];
      writeLocalJson(STORE_FILE, store);
      return { valid: false, reason: 'Too many wrong code attempts. That reset code has been cancelled—please request a new one from the Registrar.' };
    }
    store[key] = { ...entry, attempts: nextAttempts };
    writeLocalJson(STORE_FILE, store);
    return { valid: false, reason: `Invalid reset code. ${MAX_ATTEMPTS - nextAttempts} attempt(s) left.` };
  }

// Burn immediately on single use
  delete store[key];
  writeLocalJson(STORE_FILE, store);
  return { valid: true };
}

function createEmailResetToken(username, { email = '', studentName = '' } = {}) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return null;

  const store = pruneExpired(loadStore());
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const now = Date.now();
  const expiresAt = new Date(now + CODE_TTL_MS).toISOString();

  store[`email:${tokenHash}`] = {
    type: 'email_token',
    username: key,
    email: String(email || '').trim().toLowerCase(),
    student_name: String(studentName || key).trim(),
    issued_at: new Date(now).toISOString(),
    expires_at: expiresAt
  };
  writeLocalJson(STORE_FILE, store);

  return { token: rawToken, expires_at: expiresAt, ttlMinutes: 30 };
}

function peekEmailResetToken(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const store = pruneExpired(loadStore());
  const entry = store[`email:${tokenHash}`];
  if (!entry || entry.type !== 'email_token') return null;
  return {
    username: entry.username,
    email: entry.email,
    student_name: entry.student_name,
    expires_at: entry.expires_at
  };
}

function verifyAndConsumeEmailResetToken(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { valid: false, reason: 'Password reset link is missing or invalid.' };
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const store = pruneExpired(loadStore());
  const entry = store[`email:${tokenHash}`];
  if (!entry || entry.type !== 'email_token') {
    return { valid: false, reason: 'This password reset link is invalid or has already expired (links are valid for 30 minutes). Please request a new reset email.' };
  }

  delete store[`email:${tokenHash}`];
  writeLocalJson(STORE_FILE, store);
  return {
    valid: true,
    username: entry.username,
    email: entry.email,
    student_name: entry.student_name
  };
}

module.exports = {
  createResetCode,
  getActiveResetCodeMeta,
  verifyAndConsumeResetCode,
  createEmailResetToken,
  peekEmailResetToken,
  verifyAndConsumeEmailResetToken
};
