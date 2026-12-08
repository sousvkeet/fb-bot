#!/usr/bin/env node
/**
 * npm run check
 *
 * Validates a deployment without starting the app and without creating anything: configuration and
 * secrets, data directory, single-instance lock, store file, SESSION_SECRET vs. the saved accounts,
 * backups and the listening port. Exit code 1 if anything is wrong. Safe to run while the app is running.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { listBackups } from '../src/backup.js';
import { apiConfigured, resolveConfig } from '../src/config.js';
import { makeCipher } from '../src/crypto.js';
import { Store, StoreError } from '../src/store.js';

function canListen(host, port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', (e) => resolve(e.code === 'EADDRINUSE' ? false : null));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

export async function runCheck(overrides = {}) {
  const lines = [];
  const add = (level, text) => lines.push({ level, text });

  const major = Number(process.versions.node.split('.')[0]);
  if (major < 22) add('error', `Node.js ${process.versions.node} is too old; this app needs Node 22 or newer.`);
  else add('ok', `Node.js ${process.versions.node}`);

  const { config, errors, warnings } = resolveConfig({ ...overrides, dryRun: true });
  add('ok', `Mode: ${config.production ? 'production' : 'development'}${config.envFile ? ` (.env loaded from ${config.envFile})` : ' (no .env file; using the environment only)'}`);
  for (const e of errors) add('error', e);
  for (const w of warnings) add('warn', w);
  if (!errors.length) add('ok', 'Configuration is valid');

  // data directory + lock
  if (fs.existsSync(config.dataDir)) add('ok', `Data directory: ${config.dataDir}`);
  else add('ok', `Data directory ${config.dataDir} will be created on first start`);

  let running = false;
  if (fs.existsSync(config.lockFile)) {
    try {
      const age = Date.now() - fs.statSync(config.lockFile).mtimeMs;
      const info = JSON.parse(fs.readFileSync(config.lockFile, 'utf8'));
      if (age < 30_000) {
        running = true;
        add('warn', `An instance appears to be running (pid ${info.pid} on ${info.host}, lock refreshed ${Math.round(age / 1000)}s ago).`);
      } else add('ok', `Found a stale lock from a previous run (${Math.round(age / 1000)}s old); the next start will take it over.`);
    } catch {
      add('warn', `${config.lockFile} exists but could not be read.`);
    }
  }

  // store + secret
  let savedCredentials = false;
  if (fs.existsSync(config.storeFile)) {
    if (!config.sessionSecret) add('warn', 'Store not verified: SESSION_SECRET is not available to this check.');
    else {
      try {
        const store = new Store({ file: config.storeFile, cipher: makeCipher(config.sessionSecret) });
        const bad = store.undecryptableAccounts();
        const n = store.listAccounts().length;
        savedCredentials = Boolean(store.getApiCredentials());
        if (store.apiCredentialsUnreadable()) add('error', 'SESSION_SECRET does not match: the saved Telegram app credentials cannot be decrypted.');
        if (bad.length) add('error', `SESSION_SECRET does not match: ${bad.length} of ${n} saved account(s) cannot be decrypted.`);
        else add('ok', `Store OK: ${n} account(s), ${store.listRules().length} rule(s); all sessions decrypt with SESSION_SECRET`);
      } catch (e) {
        add('error', e instanceof StoreError ? e.message : `Store could not be read: ${e.message}`);
      }
    }
  } else add('ok', 'No store yet (fresh install)');

  if (apiConfigured(config)) add('ok', 'Telegram app credentials: from the environment');
  else if (savedCredentials) add('ok', 'Telegram app credentials: saved from the dashboard setup (encrypted in the data store)');
  else add('warn', 'No Telegram app credentials yet — open the dashboard and run the one-time setup (or set TELEGRAM_API_ID / TELEGRAM_API_HASH). Logins stay disabled until then.');

  const backups = listBackups(config.backupDir);
  if (config.backupKeep === 0) add('warn', 'Backups are disabled (BACKUP_KEEP=0).');
  else if (backups.length) add('ok', `Backups: ${backups.length} (newest ${path.basename(backups[0])})`);
  else add('ok', 'No backups yet (the first one is written at start)');

  // port
  if (config.port !== 0 && !errors.some((e) => e.startsWith('PORT'))) {
    const free = await canListen(config.host, config.port);
    if (free === false) add(running ? 'ok' : 'warn', running ? `Port ${config.port} is in use by the running instance.` : `Port ${config.port} on ${config.host} is already in use.`);
    else if (free) add('ok', `Port ${config.port} on ${config.host} is free`);
  }

  return { ok: !lines.some((l) => l.level === 'error'), lines };
}

async function main() {
  const { ok, lines } = await runCheck();
  const mark = { ok: '✓', warn: '!', error: '✗' };
  for (const l of lines) console.log(`${mark[l.level]} ${l.text}`);
  console.log(ok ? '\nLooks good.' : '\nFix the ✗ items above, then run this again.');
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
