#!/usr/bin/env node
/**
 * Pastors LMS — Automated Test & Quality Gate Runner
 * Runs syntax checks, CSS palette/brace checks, and every tests/*.test.js suite
 * in deterministic offline mode (works locally and in GitHub Actions CI).
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const NODE = process.execPath;

function collectJsFiles(dirs) {
  const out = [];
  for (const rel of dirs) {
    const full = path.join(ROOT, rel);
    if (!fs.existsSync(full)) continue;
    const stat = fs.statSync(full);
    if (stat.isFile() && full.endsWith('.js')) {
      out.push(full);
    } else if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(full)) {
        if (entry.endsWith('.js')) out.push(path.join(full, entry));
      }
    }
  }
  return out;
}

// 1. JS Syntax Check across all backend & script files
console.log('1) Checking JavaScript syntax...');
const jsFiles = collectJsFiles(['server.js', 'middleware', 'utils', 'routes', 'config', 'data', 'scripts']);
for (const file of jsFiles) {
  const res = spawnSync(NODE, ['--check', file], { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`Syntax check failed: ${path.relative(ROOT, file)}`);
    process.exit(res.status || 1);
  }
}
console.log(`✓ Syntax check passed for ${jsFiles.length} JS files.`);

// 2. CSS Brace Balance & Brand Palette Check (zero forbidden gold hexes)
console.log('2) Checking CSS brace balance & brand palette...');
const cssDir = path.join(ROOT, 'public/css');
const cssFiles = fs.readdirSync(cssDir).filter(f => f.endsWith('.css'));
for (const file of cssFiles) {
  const content = fs.readFileSync(path.join(cssDir, file), 'utf8');
  const open = (content.match(/{/g) || []).length;
  const close = (content.match(/}/g) || []).length;
  if (open !== close) {
    console.error(`CSS brace mismatch in public/css/${file}: ${open} open vs ${close} close`);
    process.exit(1);
  }
  if (/#(D4A843|C69214|C49A55)\b/i.test(content)) {
    console.error(`Forbidden gold hex found in public/css/${file}`);
    process.exit(1);
  }
}
console.log(`✓ CSS check passed for ${cssFiles.length} stylesheets.`);

// 3. Run all tests/*.test.js suites in isolated offline processes
const testFiles = fs.readdirSync(__dirname)
  .filter(f => f.endsWith('.test.js'))
  .sort();

console.log(`3) Running ${testFiles.length} automated test suite(s)...`);
for (const tf of testFiles) {
  console.log(`\n--- Running tests/${tf} ---`);
  const env = {
    ...process.env,
    SUPABASE_URL: '',
    SUPABASE_ANON_KEY: '',
    SUPABASE_SERVICE_ROLE_KEY: ''
  };
  const res = spawnSync(NODE, [path.join(__dirname, tf)], { cwd: ROOT, env, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`\nFAILED: tests/${tf}`);
    process.exit(res.status || 1);
  }
}

console.log('\n✅ ALL CI QUALITY GATES & TEST SUITES PASSED!');
