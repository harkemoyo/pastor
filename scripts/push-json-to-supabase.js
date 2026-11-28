#!/usr/bin/env node
/**
 * One-time seed helper: pushes local non-sensitive data/*.json files into
 * Supabase `public.lms_state_stores` so Vercel starts with your local data.
 *
 * Prerequisites:
 *   1. Run supabase/lms-cloud-persistence.sql in Supabase SQL Editor.
 *   2. Ensure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set in .env.
 *
 * Usage:
 *   node scripts/push-json-to-supabase.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { supabaseAdmin } = require('../config/supabase');
const { TABLE_NAME, isStoreSynced, normalizeKey } = require('../utils/cloud-store');

const DATA_DIR = path.join(__dirname, '../data');

async function main() {
  if (!supabaseAdmin) {
    console.error('Supabase admin client is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.');
    process.exit(1);
  }

  const files = fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json') && isStoreSynced(f));
  if (files.length === 0) {
    console.log('No eligible JSON data files found in data/.');
    return;
  }

  let uploaded = 0;
  for (const file of files) {
    const raw = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').trim();
    if (!raw) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(`Skipping invalid JSON file: ${file}`);
      continue;
    }
    const key = normalizeKey(file);
    const { error } = await supabaseAdmin
      .from(TABLE_NAME)
      .upsert(
        { store_key: key, payload: parsed, updated_at: new Date().toISOString() },
        { onConflict: 'store_key' }
      );
    if (error) {
      console.error(`Failed uploading ${file} -> ${key}:`, error.message);
      process.exit(1);
    }
    uploaded += 1;
    console.log(`✓ Synced data/${file} -> public.${TABLE_NAME} [${key}]`);
  }

  console.log(`\nDone! Synced ${uploaded} store(s) to Supabase.`);
}

main().catch(err => {
  console.error('Sync script error:', err.message);
  process.exit(1);
});
