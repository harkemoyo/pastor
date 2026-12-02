/**
 * Baseline Web Security Middleware (Zero External Dependencies)
 *  1) Security HTTP headers (CSP, X-Frame-Options, nosniff, HSTS, Referrer-Policy)
 *  2) Same-Origin CSRF defense on state-changing requests (Origin / Referer / Sec-Fetch-Site)
 *  3) Bounded sliding-window Rate Limiter for auth & verification routes
 */

const CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' https: blob:",
  "connect-src 'self' https://*.supabase.co",
  "frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com https://player.vimeo.com https://drive.google.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Content-Security-Policy', CSP_DIRECTIVES);

  const isHttps = req.secure || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

function normalizeHost(raw) {
  return String(raw || '').trim().toLowerCase();
}

function extractUrlHost(urlStr) {
  try {
    return new URL(urlStr).host.toLowerCase();
  } catch {
    return '';
  }
}

function wantsJson(req) {
  const accept = String((req && req.get && req.get('accept')) || '');
  return (req && typeof req.path === 'string' && req.path.startsWith('/api/')) ||
    Boolean(req && req.xhr) ||
    (accept.includes('application/json') && !accept.includes('text/html'));
}

/**
 * Blocks cross-site state-changing requests (CSRF) using Fetch Metadata + Origin/Referer checks.
 */
function sameOriginGuard(req, res, next) {
  const method = String(req.method || 'GET').toUpperCase();
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    return next();
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return rejectCsrf(req, res);
  }

  const expectedHost = normalizeHost(
    String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0]
  );
  if (!expectedHost) return next();

  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    if (origin === 'null' || extractUrlHost(origin) !== expectedHost) {
      return rejectCsrf(req, res);
    }
    return next();
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer && extractUrlHost(referer) !== expectedHost) {
    return rejectCsrf(req, res);
  }

  return next();
}

function rejectCsrf(req, res) {
  const msg = 'Security check failed: cross-site request blocked. Please reload the page and try again.';
  if (wantsJson(req)) {
    return res.status(403).json({ error: msg });
  }
  return res.status(403).send(msg);
}

// In-memory rate limit buckets (bounded size)
const rateBuckets = new Map();
const MAX_BUCKET_KEYS = 5000;

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, keyPrefix = 'global', message = 'Too many attempts. Please wait a few minutes and try again.' } = {}) {
  return function rateLimitMiddleware(req, res, next) {
    const now = Date.now();
    const key = `${keyPrefix}:${getClientIp(req)}`;

    if (rateBuckets.size > MAX_BUCKET_KEYS) {
      for (const [k, entry] of rateBuckets.entries()) {
        if (entry.resetAt <= now) rateBuckets.delete(k);
      }
    }

    let entry = rateBuckets.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      rateBuckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, max - entry.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > max) {
      const retrySec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      if (wantsJson(req)) {
        return res.status(429).json({ error: message, retryAfterSeconds: retrySec });
      }
      return res.status(429).send(message);
    }

    return next();
  };
}

function _resetRateLimitsForTests() {
  rateBuckets.clear();
}

module.exports = {
  securityHeadersMiddleware,
  sameOriginGuard,
  createRateLimiter,
  _resetRateLimitsForTests
};
