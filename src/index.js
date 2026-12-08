import fs from 'node:fs';
import path from 'node:path';
import { Activity } from './activity.js';
import { openDb } from './db.js';
import { AccountManager } from './accounts.js';
import { ApiSetup } from './apisetup.js';
import { createBackup, listBackups } from './backup.js';
import { ROOT, apiConfigured, isLoopback, resolveConfig } from './config.js';
import { makeCipher } from './crypto.js';
import { LockError, acquireLock } from './lock.js';
import { createLogger } from './logger.js';
import { createApp, listen } from './server.js';
import { startFacebookKeepAlive } from './fbKeepAlive.js';
import { createTunnelController } from './tunnel.js';
import { startTailnetListener } from './tailnet.js';
import { Store, StoreError } from './store.js';

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

// ---- 1. configuration: fail fast, and say everything that is wrong at once -----------------------
const { config, errors, warnings } = resolveConfig();
const logger = createLogger({ level: config.logLevel, format: config.logFormat });

// Exit codes follow sysexits.h so a process manager can tell "will never work" from "try again":
//   78 EX_CONFIG   bad configuration, corrupt store, wrong SESSION_SECRET  → restarting won't help
//   75 EX_TEMPFAIL another instance still holds the lock, port busy        → retrying later may work
const EX_CONFIG = 78;
const EX_TEMPFAIL = 75;

function die(message, fields, code = EX_CONFIG) {
  if (config.logFormat === 'json') logger.error(message, fields);
  else process.stderr.write(`\n${message}\n${fields?.errors ? fields.errors.map((e) => `  - ${e}`).join('\n') + '\n' : ''}\n`);
  process.exit(code);
}

if (errors.length) die('Invalid configuration — fix these in .env (or the environment) and start again:', { errors });
for (const w of warnings) logger.warn(w);

// ---- 2. one process per data directory (two would get the Telegram sessions revoked) ---------------
let closing = false;
let server;
let manager;
let app;
let backupTimer;
let fbKeepAlive;
let tunnel;
let tailnet;

let lock;
try {
  lock = acquireLock(config.lockFile, {
    force: process.argv.includes('--force-unlock'),
    onLost: (holder) => {
      logger.error('the instance lock was taken over by another process — stopping to avoid duplicate Telegram sessions', { holder });
      shutdown('lock-lost', 1);
    },
  });
} catch (e) {
  if (e instanceof LockError) die(e.message, undefined, EX_TEMPFAIL);
  throw e;
}

// From here on there is something to clean up (the lock), so a stop request must go through shutdown(), not the default
// "die on signal". Registered as early as possible: a SIGTERM that lands during startup used to kill the process
// without releasing the lock or saving anything.
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// ---- 3. data: refuse a corrupt store or a wrong SESSION_SECRET rather than limping on -----------------
let store;
try {
  store = new Store({ file: config.storeFile, cipher: makeCipher(config.sessionSecret) });
} catch (e) {
  lock.release();
  if (e instanceof StoreError) die(e.message, { backups: listBackups(config.backupDir).slice(0, 3) });
  throw e;
}
const unreadable = store.undecryptableAccounts();
if (unreadable.length || store.apiCredentialsUnreadable()) {
  lock.release();
  die(
    `SESSION_SECRET does not match the key that encrypted ${unreadable.length} of the ${store.listAccounts().length} saved account(s)${store.apiCredentialsUnreadable() ? ' and the saved Telegram app credentials' : ''}, so they cannot be opened. ` +
      'Set SESSION_SECRET back to its previous value (do NOT log the accounts in again — that would not fix this). ' +
      `If it is really lost, the accounts must be removed from ${config.storeFile} and logged in again.`,
  );
}

// Telegram app credentials: the environment wins; otherwise the ones saved from the dashboard setup.
if (!config.apiId || !config.apiHash) {
  const saved = store.getApiCredentials();
  if (saved) {
    config.apiId = saved.apiId;
    config.apiHash = saved.apiHash;
    config.apiSource = 'saved';
    logger.info('Telegram app credentials loaded from the data store', { apiId: saved.apiId });
  } else {
    logger.warn('No Telegram app credentials yet — open the dashboard and run the one-time setup (or set TELEGRAM_API_ID / TELEGRAM_API_HASH). Logins stay disabled until then.');
  }
}

const doBackup = () => {
  try {
    const file = createBackup({ file: config.storeFile, dir: config.backupDir, keep: config.backupKeep });
    if (file) logger.info('backup written', { file });
  } catch (e) {
    logger.warn('backup failed', e);
  }
};
doBackup();
if (config.backupKeep > 0) {
  backupTimer = setInterval(doBackup, config.backupIntervalHours * 3_600_000);
  backupTimer.unref();
}

// ---- 4. run -------------------------------------------------------------------------------------------------
const db = openDb(path.join(config.dataDir, 'fwd.sqlite')); // the activity history and the pending queue survive restarts
const activity = new Activity(200, db);
manager = new AccountManager({ config, store, activity, log: logger, forwarderOpts: { queueDb: db } });
const apiSetup = new ApiSetup({ config, store, log: logger });
// Outbound tunnel to a relay so the dashboard can be reached from outside this device. Off unless the
// dashboard's External access settings turn it on; the local port is only known after listen(), hence the getter.
tunnel = createTunnelController({ store, getPort: () => server?.address()?.port ?? config.port, log: logger });
// Created before the app so /healthz can report whether the tailnet listener is actually up; it watches
// on its own timer and stays idle until the main listener has a port.
tailnet = startTailnetListener(app, { getEnabled: () => store.getNetwork().tailnet, getPort: () => server?.address()?.port ?? 0, log: logger });
app = createApp({ config, store, manager, activity, apiSetup, tunnel, tailnet, log: logger });

try {
  server = await listen(app, config);
} catch (e) {
  lock.release();
  die(e.code === 'EADDRINUSE' ? `Port ${config.port} on ${config.host} is already in use.` : `Cannot listen on ${config.host}:${config.port}: ${e.message}`, undefined, e.code === 'EADDRINUSE' ? EX_TEMPFAIL : EX_CONFIG);
}
const port = server.address().port; // PORT=0 picks a free one
tunnel.start();
logger.info('listening', { host: config.host, port, env: config.production ? 'production' : 'development', version: pkg.version, node: process.version, accounts: store.listAccounts().length });

if (!config.production && config.logFormat === 'pretty') {
  const shown = config.host === '0.0.0.0' ? 'localhost' : config.host;
  console.log(`\nTelegram Auto-Forward is running → http://${shown}:${port}`);
  if (config.dashboardGenerated) console.log(`Dashboard sign-in: ${config.dashboardUser} / ${config.dashboardPassword}   (password saved in ${path.relative(process.cwd(), path.join(config.dataDir, '.dashboard-password'))})`);
  if (!apiConfigured(config)) {
    console.log('\n! No Telegram app credentials yet. Open the dashboard: it offers a one-time setup that does this for you');
    console.log('  (sign in with your phone number, nothing to copy). Or set TELEGRAM_API_ID / TELEGRAM_API_HASH in .env.');
    console.log('  Users logging in with QR / phone code are never asked for them.');
  }
  if (!isLoopback(config.host)) console.log(`\n! Listening on ${config.host}: the dashboard controls full Telegram sessions. Put it behind HTTPS and keep the sign-in secret.`);
  console.log('\nFor production see the "Production" section of the README (npm run setup -- --production).\n');
}

manager.startAll().then(() => {
  for (const a of manager.listAccounts()) logger.info('account', { label: a.label, state: a.status.state, error: a.status.error ?? undefined });
});

// keep stored Facebook logins alive: visit facebook.com with each account's cookies on a schedule, and fold the
// rotated tokens back into the stored jar (see fbKeepAlive.js — an idle, drifting jar is how logins "expire")
fbKeepAlive = startFacebookKeepAlive({ store, intervalMs: config.fbKeepAliveHours * 3_600_000, log: logger });
logger.info('facebook keep-alive running', { hours: config.fbKeepAliveHours });

// ---- 5. shutdown & fatal errors --------------------------------------------------------------------------------
async function shutdown(reason, exitCode = 0) {
  if (closing) return;
  closing = true;
  logger.info('shutting down', { reason });
  if (app) app.locals.shuttingDown = true; // /readyz turns 503 so a load balancer stops sending traffic
  const hard = setTimeout(() => {
    logger.error('shutdown timed out — forcing exit', { afterMs: config.shutdownTimeoutMs });
    lock.release();
    process.exit(1);
  }, config.shutdownTimeoutMs);
  hard.unref();
  clearInterval(backupTimer);
  fbKeepAlive?.stop();
  tunnel?.stop();
  tailnet?.stop();
  server?.close();
  server?.closeIdleConnections?.();
  try {
    await manager?.stopAll(); // saves every session and anti-ban state
  } catch (e) {
    logger.error('error while stopping accounts', e);
    exitCode ||= 1;
  }
  try {
    db.close();
  } catch {
    /* nothing left to write */
  }
  lock.release();
  logger.info('stopped');
  process.exit(exitCode);
}

process.on('uncaughtException', (err) => {
  logger.error('uncaught exception', err);
  shutdown('uncaughtException', 1);
});

// GramJS occasionally rejects on network flaps; that is logged, not fatal — unless it never stops.
let rejections = [];
process.on('unhandledRejection', (reason) => {
  logger.error('unhandled rejection', reason instanceof Error ? reason : { reason: String(reason) });
  const now = Date.now();
  rejections = rejections.filter((t) => now - t < 5 * 60_000);
  rejections.push(now);
  if (rejections.length >= 50) shutdown('too many unhandled rejections', 1);
});
