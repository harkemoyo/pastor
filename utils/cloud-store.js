/**
 * Cloud State Store (Supabase Postgres Hydration + Write-Through Sync)
 *
 * Keeps all JSON-backed LMS stores (fees, cohorts, teaching-assignments,
 * student-records, attendance, timetable, reminders, practicums, terms,
 * orientation, extensions, extension-requests, registration-requests,
 * withdrawals, course-evaluations, enrolments, courses, activity-log,
 * student-progress, course-messages, etc.) permanently persisted in
 * `public.lms_state_stores` across Vercel serverless cold starts, while
 * falling back cleanly to local JSON files when offline or unconfigured.
 */
const { supabaseAdmin } = require('../config/supabase');

const TABLE_NAME = 'lms_state_stores';
const HYDRATE_TTL_MS = 2 * 60 * 1000;
const WRITE_REHYDRATE_TTL_MS = 30 * 1000;
const UNAVAILABLE_BACKOFF_MS = 60 * 1000;
const MISSING_TABLE_BACKOFF_MS = 10 * 60 * 1000;

const STATIC_SKIP_REGEX = /\.(css|js|map|webp|png|jpe?g|gif|svg|ico|woff2?|ttf|eot|webmanifest)$/i;
const LIGHTWEIGHT_SKIP_PATHS = new Set(['/login', '/forgot-password', '/logout', '/offline', '/manifest.webmanifest']);

// Never mirror credential/session files into the shared JSONB state store
const EXCLUDED_KEYS = new Set(['users', '.sessions']);

let activeClient = supabaseAdmin || null;
const cache = new Map(); // store_key -> serialized JSON string
const pendingWrites = new Set();
const postHydrateHooks = [];
const statusAugmenters = [];

let hydratedOnce = false;
let lastHydratedAt = 0;
let cloudAvailable = null; // null = unknown, true = connected, false = missing table / error
let unavailableSince = 0;
let missingTable = false;
let lastCloudError = null;
let inFlightHydration = null;

function normalizeKey(filename) {
  return String(filename || '')
    .trim()
    .replace(/^.*[\\/]/, '')
    .replace(/\.json$/i, '')
    .toLowerCase();
}

function isStoreSynced(filename) {
  const key = normalizeKey(filename);
  return Boolean(key) && !EXCLUDED_KEYS.has(key);
}

function getCachedJson(filename) {
  if (!activeClient || !hydratedOnce) return undefined;
  const key = normalizeKey(filename);
  if (!key || EXCLUDED_KEYS.has(key) || !cache.has(key)) return undefined;
  try {
    return JSON.parse(cache.get(key));
  } catch {
    return undefined;
  }
}

function setCachedJson(filename, value) {
  if (!isStoreSynced(filename)) return false;
  const key = normalizeKey(filename);
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return false;
  }

  // Only populate in-memory cloud cache when Supabase client is configured
  if (activeClient) {
    cache.set(key, serialized);
  } else {
    return false;
  }

  if (cloudAvailable === false && (Date.now() - unavailableSince) < UNAVAILABLE_BACKOFF_MS) {
    return false;
  }

  const client = activeClient;
  const writePromise = Promise.resolve()
    .then(async () => {
      const { error } = await client
        .from(TABLE_NAME)
        .upsert(
          {
            store_key: key,
            payload: JSON.parse(serialized),
            updated_at: new Date().toISOString()
          },
          { onConflict: 'store_key' }
        );

      if (error) {
        handleCloudError(error, `upsert(${key})`);
      } else {
        cloudAvailable = true;
        lastCloudError = null;
      }
    })
    .catch(err => {
      handleCloudError(err, `upsert(${key})`);
    })
    .finally(() => {
      pendingWrites.delete(writePromise);
    });

  pendingWrites.add(writePromise);
  return true;
}

function handleCloudError(err, context) {
  const msg = (err && err.message) ? String(err.message) : String(err || 'Unknown Supabase error');
  const code = (err && err.code) ? String(err.code) : '';
  const isMissingTable = code === '42P01' || code === 'PGRST205' || /lms_state_stores|does not exist|schema cache/i.test(msg);

  cloudAvailable = false;
  missingTable = isMissingTable;
  unavailableSince = Date.now();
  lastCloudError = isMissingTable
    ? 'Table public.lms_state_stores not found yet. Run supabase/lms-cloud-persistence.sql in Supabase SQL Editor.'
    : `${context}: ${msg}`;

  if (!isMissingTable) {
    console.warn(`[cloud-store] ${lastCloudError}`);
  }
}

async function hydrateFromCloud({ force = false, maxAgeMs = HYDRATE_TTL_MS } = {}) {
  if (!activeClient) {
    return { ok: false, mode: 'local' };
  }

  const now = Date.now();
  const activeBackoffMs = missingTable ? MISSING_TABLE_BACKOFF_MS : UNAVAILABLE_BACKOFF_MS;
  if (cloudAvailable === false && (!force || missingTable) && (now - unavailableSince) < activeBackoffMs) {
    return { ok: false, mode: 'fallback', error: lastCloudError };
  }
  if (!force && hydratedOnce && (now - lastHydratedAt) < maxAgeMs) {
    return { ok: true, mode: 'cache', count: cache.size };
  }
  if (inFlightHydration) {
    return inFlightHydration;
  }

  const client = activeClient;
  inFlightHydration = (async () => {
    try {
      // Run primary KV snapshot fetch and relational table fetches in parallel (1 RTT on cold start)
      const [kvRes, hookResults] = await Promise.all([
        client.from(TABLE_NAME).select('store_key, payload'),
        Promise.all(postHydrateHooks.map(hook =>
          Promise.resolve()
            .then(() => hook({ force, deferApply: true }))
            .catch(() => null)
        ))
      ]);

      const { data, error } = kvRes || {};
      if (error) {
        handleCloudError(error, 'hydrate');
        return { ok: false, mode: 'fallback', error: lastCloudError };
      }

      const rows = Array.isArray(data) ? data : [];
      // Clear stale keys removed remotely, then repopulate
      cache.clear();
      for (const row of rows) {
        if (!row || !row.store_key || EXCLUDED_KEYS.has(String(row.store_key).toLowerCase())) continue;
        try {
          cache.set(String(row.store_key).toLowerCase(), JSON.stringify(row.payload));
        } catch {
          // Skip unserializable row
        }
      }

      hydratedOnce = true;
      lastHydratedAt = Date.now();
      cloudAvailable = true;
      missingTable = false;
      lastCloudError = null;

      // Apply deferred relational rows AFTER KV snapshot so atomic rows always override stale JSONB blobs
      for (const res of hookResults) {
        if (typeof res === 'function') {
          try {
            res();
          } catch {
            // Non-blocking relational hydration fallback
          }
        }
      }
      return { ok: true, mode: 'cloud', count: cache.size };
    } catch (err) {
      handleCloudError(err, 'hydrate');
      return { ok: false, mode: 'fallback', error: lastCloudError };
    } finally {
      inFlightHydration = null;
    }
  })();

  return inFlightHydration;
}

async function flushPendingWrites() {
  if (pendingWrites.size === 0) return;
  const batch = Array.from(pendingWrites);
  await Promise.allSettled(batch);
}

/**
 * Express middleware:
 *  1) Hydrates the in-memory store cache from Supabase on cold starts, after TTL,
 *     or before any write request (POST/PUT/PATCH/DELETE).
 *  2) Wraps res.end so all queued Supabase writes flush before Vercel freezes
 *     the serverless function after the HTTP response completes.
 */
async function cloudSyncMiddleware(req, res, next) {
  if (!activeClient) return next();
  const pathname = req.path || '';
  const method = String(req.method || 'GET').toUpperCase();
  if (
    pathname === '/sw.js' ||
    STATIC_SKIP_REGEX.test(pathname) ||
    (method === 'GET' && LIGHTWEIGHT_SKIP_PATHS.has(pathname)) ||
    (method === 'GET' && pathname === '/' && !(req.session && req.session.user)) ||
    (method === 'GET' && pathname === '/reset-password')
  ) {
    return next();
  }

  const isWriteMethod = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  await hydrateFromCloud({
    force: false,
    maxAgeMs: isWriteMethod ? WRITE_REHYDRATE_TTL_MS : HYDRATE_TTL_MS
  });

  const origEnd = res.end.bind(res);
  let endCalled = false;
  res.end = function (...args) {
    if (endCalled) return origEnd(...args);
    endCalled = true;
    if (pendingWrites.size === 0) {
      return origEnd(...args);
    }
    flushPendingWrites()
      .catch(() => {})
      .finally(() => {
        origEnd(...args);
      });
    return res;
  };

  return next();
}

function getActiveClient() {
  return activeClient;
}

function trackPendingWrite(promise) {
  if (!promise || typeof promise.finally !== 'function') return;
  pendingWrites.add(promise);
  promise.finally(() => pendingWrites.delete(promise));
}

function seedCacheEntry(storeKey, value) {
  const key = normalizeKey(storeKey);
  if (!key || EXCLUDED_KEYS.has(key)) return;
  try {
    cache.set(key, JSON.stringify(value));
  } catch {
    // ignore unserializable
  }
}

function registerPostHydrateHook(fn) {
  if (typeof fn === 'function' && !postHydrateHooks.includes(fn)) {
    postHydrateHooks.push(fn);
  }
}

function registerStatusAugmenter(fn) {
  if (typeof fn === 'function' && !statusAugmenters.includes(fn)) {
    statusAugmenters.push(fn);
  }
}

function getCloudStatus() {
  let extra = {};
  for (const fn of statusAugmenters) {
    try {
      extra = { ...extra, ...(fn() || {}) };
    } catch {
      // ignore
    }
  }
  return {
    configured: Boolean(activeClient),
    available: cloudAvailable === true,
    hydrated: hydratedOnce,
    cachedStoresCount: cache.size,
    lastHydratedAt: lastHydratedAt ? new Date(lastHydratedAt).toISOString() : null,
    lastError: lastCloudError,
    ...extra
  };
}

// Test-only helpers (for cold-start & failover simulation without live network)
function _setClientForTests(mockClient) {
  activeClient = mockClient || null;
  cache.clear();
  pendingWrites.clear();
  hydratedOnce = false;
  lastHydratedAt = 0;
  cloudAvailable = null;
  unavailableSince = 0;
  missingTable = false;
  lastCloudError = null;
  inFlightHydration = null;
}

function _simulateColdStartForTests() {
  cache.clear();
  hydratedOnce = false;
  lastHydratedAt = 0;
  inFlightHydration = null;
}

module.exports = {
  TABLE_NAME,
  normalizeKey,
  isStoreSynced,
  getActiveClient,
  trackPendingWrite,
  seedCacheEntry,
  registerPostHydrateHook,
  registerStatusAugmenter,
  getCachedJson,
  setCachedJson,
  hydrateFromCloud,
  flushPendingWrites,
  cloudSyncMiddleware,
  getCloudStatus,
  _setClientForTests,
  _simulateColdStartForTests
};
