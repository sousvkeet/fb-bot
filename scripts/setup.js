#!/usr/bin/env node
/**
 * npm run setup [-- --production] [--api-id=123456 --api-hash=<32 hex>]
 *
 * Creates .env from .env.example with freshly generated SESSION_SECRET and dashboard sign-in
 * credentials (mode 600). The API token is not one of them: the first dashboard sign-in creates it.
 * It never overwrites an existing .env: replacing SESSION_SECRET would make saved accounts unreadable.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../src/config.js';

/** Replace `KEY=...` (also if commented out) in an env-file text; append when the key is absent. */
export function applyValues(text, values) {
  let out = text;
  for (const [key, value] of Object.entries(values)) {
    const re = new RegExp(`^#?[ \\t]*${key}=.*$`, 'm');
    out = re.test(out) ? out.replace(re, () => `${key}=${value}`) : `${out.replace(/\n*$/, '\n')}${key}=${value}\n`;
  }
  return out;
}

export function runSetup({ dir = ROOT, production = false, apiId, apiHash } = {}) {
  const target = path.join(dir, '.env');
  if (fs.existsSync(target)) return { created: false, path: target };

  const sessionSecret = crypto.randomBytes(36).toString('base64url'); // 48 chars
  const dashboardPassword = crypto.randomBytes(18).toString('base64url'); // 24 chars
  const values = { SESSION_SECRET: sessionSecret, DASHBOARD_USER: 'admin', DASHBOARD_PASSWORD: dashboardPassword };
  if (production) values.NODE_ENV = 'production';
  if (apiId) values.TELEGRAM_API_ID = String(apiId);
  if (apiHash) values.TELEGRAM_API_HASH = String(apiHash);

  const warnings = [];
  if (apiId && !/^\d+$/.test(String(apiId))) warnings.push('--api-id should be the numeric App api_id from my.telegram.org.');
  if (apiHash && !/^[0-9a-f]{32}$/i.test(String(apiHash))) warnings.push('--api-hash should be the 32-character hex App api_hash from my.telegram.org.');

  const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  fs.writeFileSync(target, applyValues(example, values), { mode: 0o600 });
  return { created: true, path: target, dashboardPassword, production, needsApiCredentials: !(apiId && apiHash), warnings };
}

function parseArgs(argv) {
  const opts = {};
  for (const a of argv) {
    if (a === '--production') opts.production = true;
    else if (a.startsWith('--api-id=')) opts.apiId = a.slice(9);
    else if (a.startsWith('--api-hash=')) opts.apiHash = a.slice(11);
    else if (a.startsWith('--dir=')) opts.dir = path.resolve(a.slice(6));
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log('Usage: npm run setup -- [--production] [--api-id=123456] [--api-hash=<32 hex>]');
    return;
  }
  const r = runSetup(opts);
  if (!r.created) {
    console.log(`${r.path} already exists — left untouched.\n(Replacing SESSION_SECRET would make saved accounts unreadable; edit the file by hand if you need to change something.)`);
    return;
  }
  console.log(`Created ${r.path} (mode 600).\n`);
  console.log(`  Dashboard sign-in:  admin / ${r.dashboardPassword}`);
  console.log('                      (also stored in .env as DASHBOARD_USER / DASHBOARD_PASSWORD)');
  console.log('  API token:          created when you first sign in — the dashboard shows it from then on\n');
  for (const w of r.warnings) console.log(`! ${w}`);
  console.log('Next steps:');
  console.log('  1. npm run check      # validates the configuration without starting anything');
  console.log('  2. npm start          # or: docker compose up -d --build');
  console.log('  3. Open the dashboard and sign in with the user ID and password above — signing in is also');
  console.log('     when the API token gets created; the dashboard shows it (Social page, API section) to copy.');
  if (r.needsApiCredentials) {
    console.log('     No Telegram app credentials in .env? The dashboard offers a one-time setup: sign in with your phone number');
    console.log('     and it registers the app for you — nothing to copy or paste. (Or set TELEGRAM_API_ID / TELEGRAM_API_HASH in .env.)');
  }
  console.log('\nBACK UP SESSION_SECRET (in .env) somewhere safe. If it is lost, saved Telegram accounts can no longer be opened.');
  if (!r.production) console.log('Tip: add --production for the strict production profile (NODE_ENV=production).');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
