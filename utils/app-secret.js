/**
 * Application Secret Resolver
 * Single source of truth for session cookie & transcript HMAC signing keys.
 * Prevents the public legacy dev string from ever signing production tokens.
 */
const crypto = require('crypto');

const LEGACY_DEV_FALLBACK = 'pastors-lms-secure-key-nairobi-2026';
let cachedProdEphemeral = null;
let warnedWeakSecret = false;

function isProductionEnv() {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
}

function getAppSecret() {
  const envSecret = String(process.env.SESSION_SECRET || '').trim();
  const isStrongEnv = envSecret.length >= 24 && envSecret !== LEGACY_DEV_FALLBACK;

  if (isStrongEnv) {
    return envSecret;
  }

  if (isProductionEnv()) {
    if (!warnedWeakSecret) {
      warnedWeakSecret = true;
      console.error('[SECURITY CRITICAL] SESSION_SECRET is missing or uses the weak dev default in production. Set a strong 64-character SESSION_SECRET in Vercel Environment Variables.');
    }
    const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (serviceKey) {
      return crypto
        .createHmac('sha256', serviceKey)
        .update('pastors-lms-derived-session-secret-v1')
        .digest('hex');
    }
    if (!cachedProdEphemeral) {
      cachedProdEphemeral = crypto.randomBytes(32).toString('hex');
    }
    return cachedProdEphemeral;
  }

  return envSecret || LEGACY_DEV_FALLBACK;
}

module.exports = {
  LEGACY_DEV_FALLBACK,
  isProductionEnv,
  getAppSecret
};
