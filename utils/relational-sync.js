/**
 * Atomic Row-Level Relational Sync (Tier 2 Concurrency Layer)
 *
 * Writes individual rows to dedicated Postgres tables (`attendance_records`,
 * `fee_accounts`, `cohorts`, `teaching_assignments`, `live_sessions`,
 * `practicum_submissions`) so concurrent teachers or students never overwrite
 * each other's data across Vercel serverless instances.
 *
 * Gracefully degrades to `lms_state_stores` + local JSON if a table has not
 * yet been created in Supabase.
 */
const cloudStore = require('./cloud-store');

const RELATIONAL_TABLES = [
  'cohorts',
  'teaching_assignments',
  'fee_accounts',
  'attendance_records',
  'live_sessions',
  'practicum_submissions'
];

const tableStatus = new Map(); // table -> { available: boolean|null, missingTable: boolean, unavailableSince: number, error: string|null }
const UNAVAILABLE_BACKOFF_MS = 60 * 1000;
const MISSING_TABLE_BACKOFF_MS = 10 * 60 * 1000;

function getTableState(table) {
  if (!tableStatus.has(table)) {
    tableStatus.set(table, { available: null, missingTable: false, unavailableSince: 0, error: null });
  }
  return tableStatus.get(table);
}

function isMissingTableError(err) {
  const code = String((err && err.code) || '');
  const msg = String((err && err.message) || err || '');
  return code === '42P01' || code === 'PGRST205' || /does not exist|schema cache/i.test(msg);
}

function markTableError(table, err, op) {
  const st = getTableState(table);
  const missing = isMissingTableError(err);
  st.available = false;
  st.missingTable = missing;
  st.unavailableSince = Date.now();
  st.error = missing
    ? `Table public.${table} not created yet (run supabase/tier2-relational-scale.sql).`
    : `${op}: ${(err && err.message) || String(err)}`;
}

function markTableOk(table) {
  const st = getTableState(table);
  st.available = true;
  st.missingTable = false;
  st.unavailableSince = 0;
  st.error = null;
}

function canQueryTable(table, force = false) {
  const client = cloudStore.getActiveClient();
  if (!client) return false;
  const st = getTableState(table);
  const backoffMs = st.missingTable ? MISSING_TABLE_BACKOFF_MS : UNAVAILABLE_BACKOFF_MS;
  if (st.available === false && (!force || st.missingTable) && (Date.now() - st.unavailableSince) < backoffMs) {
    return false;
  }
  return true;
}

/**
 * Queue an atomic row-level upsert for one or more rows.
 * Registered with cloudStore so Vercel flushes it before res.end() completes.
 */
function queueRowUpsert(table, rows, onConflict = 'id') {
  if (!RELATIONAL_TABLES.includes(table) || !Array.isArray(rows) || rows.length === 0) return false;
  if (!canQueryTable(table)) return false;

  const client = cloudStore.getActiveClient();
  const payload = rows.map(r => JSON.parse(JSON.stringify(r)));

  const promise = Promise.resolve()
    .then(async () => {
      const { error } = await client.from(table).upsert(payload, { onConflict });
      if (error) {
        markTableError(table, error, 'upsert');
      } else {
        markTableOk(table);
      }
    })
    .catch(err => {
      markTableError(table, err, 'upsert');
    });

  cloudStore.trackPendingWrite(promise);
  return true;
}

/**
 * Queue an atomic row-level delete by primary key column.
 */
function queueRowDelete(table, pkValue, pkCol = 'id') {
  if (!RELATIONAL_TABLES.includes(table) || !pkValue) return false;
  if (!canQueryTable(table)) return false;

  const client = cloudStore.getActiveClient();
  const promise = Promise.resolve()
    .then(async () => {
      const { error } = await client.from(table).delete().eq(pkCol, pkValue);
      if (error) {
        markTableError(table, error, 'delete');
      } else {
        markTableOk(table);
      }
    })
    .catch(err => {
      markTableError(table, err, 'delete');
    });

  cloudStore.trackPendingWrite(promise);
  return true;
}

/**
 * Hydrate all available row-level tables into cloudStore's in-memory cache
 * (overriding stale JSONB snapshots whenever row-level rows exist).
 */
async function hydrateRelationalTables({ force = false, deferApply = false } = {}) {
  const client = cloudStore.getActiveClient();
  if (!client) return null;

  const fetched = await Promise.all(RELATIONAL_TABLES.map(async (table) => {
    if (!canQueryTable(table, force)) return null;
    try {
      const { data, error } = await client.from(table).select('*');
      if (error) {
        markTableError(table, error, 'select');
        return null;
      }
      markTableOk(table);
      const rows = Array.isArray(data) ? data : [];
      return rows.length > 0 ? { table, rows } : null;
    } catch (err) {
      markTableError(table, err, 'select');
      return null;
    }
  }));

  const applySnapshots = () => {
    for (const item of fetched) {
      if (!item) continue;
      const { table, rows } = item;
      if (table === 'cohorts') {
        cloudStore.seedCacheEntry('cohorts', rows);
      } else if (table === 'teaching_assignments') {
        cloudStore.seedCacheEntry('teaching-assignments', rows);
      } else if (table === 'attendance_records') {
        cloudStore.seedCacheEntry('attendance', rows);
      } else if (table === 'live_sessions') {
        cloudStore.seedCacheEntry('timetable', rows);
      } else if (table === 'practicum_submissions') {
        cloudStore.seedCacheEntry('practicums', rows);
      } else if (table === 'fee_accounts') {
        const existingFees = cloudStore.getCachedJson('fees.json') || { settings: {}, accounts: {} };
        const mergedAccounts = { ...(existingFees.accounts || {}) };
        for (const row of rows) {
          if (row && row.username) {
            mergedAccounts[String(row.username).toLowerCase()] = row;
          }
        }
        cloudStore.seedCacheEntry('fees', {
          settings: existingFees.settings || {},
          accounts: mergedAccounts
        });
      }
    }
  };

  if (deferApply) return applySnapshots;
  applySnapshots();
  return null;
}

function getRelationalStatus() {
  const out = {};
  for (const t of RELATIONAL_TABLES) {
    const st = getTableState(t);
    out[t] = { available: st.available === true, error: st.error };
  }
  return out;
}

function _resetRelationalStatusForTests() {
  tableStatus.clear();
}

// Register hydration hook with cloudStore so every cold-start / write hydration
// automatically pulls authoritative row-level rows after the KV snapshot.
cloudStore.registerPostHydrateHook(hydrateRelationalTables);
cloudStore.registerStatusAugmenter(() => ({ relationalTables: getRelationalStatus() }));

module.exports = {
  RELATIONAL_TABLES,
  queueRowUpsert,
  queueRowDelete,
  hydrateRelationalTables,
  getRelationalStatus,
  _resetRelationalStatusForTests
};
