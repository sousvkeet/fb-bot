import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export class ConfigError extends Error {
  constructor(errors) {
    super(`Invalid configuration:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    this.name = 'ConfigError';
    this.errors = errors;
  }
}

const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'silent'];
const WEAK_TOKENS = new Set(['changeme', 'change-me', 'admin', 'password', 'secret', 'token', 'test', 'dashboard', 'telegram', 'letmein']);
const TRUST_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

function readOrCreateSecret(file, bytes = 32) {
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const value = crypto.randomBytes(bytes).toString('base64url');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return value;
}

/**
 * process.loadEnvFile where it exists (Node 20.12+ / 21.7+ / 22+), and a minimal equivalent below that — the
 * Android build embeds Node 18, which does not have it. Only KEY=VALUE lines are understood: # comments,
 * `export ` prefixes, quoted or bare values. As with the real thing, the file never overrides the environment.
 */
function loadEnvFile(file) {
  if (typeof process.loadEnvFile === 'function') return process.loadEnvFile(file);
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    if (!(m[1] in process.env)) process.env[m[1]] = value;
  }
}

/** NAME or NAME_FILE (Docker/Kubernetes secrets). Returns the trimmed value or ''. */
function readSecret(env, name, errors) {
  const file = env[`${name}_FILE`];
  const direct = (env[name] ?? '').trim();
  if (!file) return direct;
  if (direct) errors.push(`Set either ${name} or ${name}_FILE, not both.`);
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch (e) {
    errors.push(`${name}_FILE (${file}) can't be read: ${e.code || e.message}`);
    return '';
  }
}

function intEnv(env, name, def, { min, max }, errors) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    errors.push(`${name} must be a whole number between ${min} and ${max} (got "${raw}").`);
    return def;
  }
  return n;
}

function oneOf(env, name, allowed, def, errors) {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (!raw) return def;
  if (!allowed.includes(raw)) {
    errors.push(`${name} must be one of: ${allowed.join(', ')} (got "${env[name]}").`);
    return def;
  }
  return raw;
}

/** Express "trust proxy": false | true | hop count | list of IPs/CIDRs/keywords. */
function parseTrustProxy(raw, errors) {
  const v = (raw ?? '').trim();
  if (!v || v.toLowerCase() === 'false') return false;
  if (v.toLowerCase() === 'true') return true;
  if (/^\d+$/.test(v)) return Number(v);
  const items = v.split(',').map((x) => x.trim()).filter(Boolean);
  for (const item of items) {
    const [addr, prefix, extra] = item.split('/');
    const okAddr = TRUST_KEYWORDS.has(item) || net.isIP(addr) > 0;
    const okPrefix = prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= (net.isIPv6(addr) ? 128 : 32));
    if (!okAddr || !okPrefix || extra !== undefined) {
      errors.push(`TRUST_PROXY: "${item}" is not an IP, a CIDR range, or one of loopback / linklocal / uniquelocal. Use "true", a hop count (e.g. 1) or a list.`);
      return false;
    }
  }
  return items;
}

function parseOrigin(raw, name, errors) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
    return u.origin;
  } catch {
    errors.push(`${name}: "${raw}" is not a valid origin like https://dash.example.com`);
    return null;
  }
}

/**
 * Read and validate the configuration from the environment (and `.env`).
 * Returns { config, errors, warnings } and never throws, so the `check` command can report everything at once.
 *
 *   dryRun   – create nothing on disk (no data dir, no generated secrets). Used by `npm run check`.
 *   overrides.env / dataDir / skipEnvFile – used by tests.
 *
 * TELEGRAM_API_ID / TELEGRAM_API_HASH identify *this application* to Telegram. They are configured once
 * by whoever runs the server and are never asked of the people who log in.
 *
 * In production (NODE_ENV=production) nothing is auto-generated or printed: secrets must come from the
 * environment (or *_FILE) and weak values are refused.
 */
export function resolveConfig(overrides = {}) {
  const errors = [];
  const warnings = [];
  const dryRun = Boolean(overrides.dryRun);

  // ENV_FILE (from the real environment) moves the file elsewhere, e.g. /etc/telegram-auto-fwd/env
  const explicitEnvFile = overrides.envFile ?? overrides.env?.ENV_FILE ?? process.env.ENV_FILE;
  const envFile = explicitEnvFile ? path.resolve(explicitEnvFile) : path.join(ROOT, '.env');
  const envFileExists = !overrides.skipEnvFile && fs.existsSync(envFile);
  if (envFileExists) loadEnvFile(envFile); // real environment variables win over .env
  if (explicitEnvFile && !overrides.skipEnvFile && !envFileExists) warnings.push(`ENV_FILE points to ${envFile}, which does not exist.`);

  const env = { ...process.env, ...(overrides.env || {}) };
  const production = env.NODE_ENV === 'production';

  // ---- files ---------------------------------------------------------------------
  const dataDir = path.resolve(ROOT, overrides.dataDir || env.DATA_DIR || 'data');
  if (!dryRun) fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  else {
    try {
      fs.accessSync(fs.existsSync(dataDir) ? dataDir : path.dirname(dataDir), fs.constants.W_OK);
    } catch {
      errors.push(`DATA_DIR (${dataDir}) is not writable by this user.`);
    }
  }

  if (envFileExists && process.platform !== 'win32') {
    const mode = fs.statSync(envFile).mode & 0o777;
    if (mode & 0o077) warnings.push(`${envFile} is readable by other users (mode ${mode.toString(8)}). It holds secrets: chmod 600 it.`);
  }

  // ---- secrets -----------------------------------------------------------------------
  // The API token is not configuration any more: the first dashboard sign-in creates it (DATA_DIR/.admin-token)
  // and the dashboard shows and rotates it. An ADMIN_TOKEN left in .env from an older version is ignored — say so.
  if (env.ADMIN_TOKEN || env.ADMIN_TOKEN_FILE) {
    warnings.push('ADMIN_TOKEN in the environment is no longer read — the API token is created when you first sign in to the dashboard and shown on the Social page.');
  }

  // Dashboard sign-in: a user ID and a password — the API token is only for other projects calling over Bearer.
  // Production requires both from .env; development falls back to the user 'admin' and a generated password,
  // kept in data/.dashboard-password and printed in the terminal on start.
  let dashboardUser = readSecret(env, 'DASHBOARD_USER', errors);
  let dashboardPassword = readSecret(env, 'DASHBOARD_PASSWORD', errors);
  let dashboardGenerated = false;
  if (production) {
    if (!dashboardUser) errors.push('DASHBOARD_USER is required in production — the user ID the dashboard signs in with.');
    else if (dashboardUser.length > 60) errors.push('DASHBOARD_USER is too long (60 characters at most).');
    if (!dashboardPassword) errors.push('DASHBOARD_PASSWORD is required in production (8+ characters). Run `npm run setup -- --production` to generate one.');
    else if (WEAK_TOKENS.has(dashboardPassword.toLowerCase())) errors.push('DASHBOARD_PASSWORD is a well-known weak value. Use a real password.');
    else if (dashboardPassword.length < 8) errors.push(`DASHBOARD_PASSWORD is too short for production (${dashboardPassword.length} characters, need 8+).`);
  } else {
    if (!dashboardUser) dashboardUser = 'admin';
    if (!dashboardPassword) {
      dashboardGenerated = true;
      dashboardPassword = dryRun ? '' : readOrCreateSecret(path.join(dataDir, '.dashboard-password'), 18);
    } else if (dashboardPassword.length < 8) {
      warnings.push('DASHBOARD_PASSWORD is short; use at least 8 characters.');
    }
  }

  let sessionSecret = readSecret(env, 'SESSION_SECRET', errors);
  if (!sessionSecret) {
    if (production) {
      let msg = 'SESSION_SECRET is required in production (32+ characters): it encrypts the saved Telegram sessions.';
      if (fs.existsSync(path.join(dataDir, '.secret'))) {
        msg += ` A key from a development run exists in ${path.join(dataDir, '.secret')}; to keep existing accounts readable set SESSION_SECRET to its contents.`;
      }
      errors.push(msg);
    } else if (!dryRun) {
      sessionSecret = readOrCreateSecret(path.join(dataDir, '.secret'));
    }
  } else if (production && sessionSecret.length < 32) {
    errors.push(`SESSION_SECRET is too short for production (${sessionSecret.length} characters, need 32+).`);
  } else if (sessionSecret.length < 16) {
    errors.push(`SESSION_SECRET must be at least 16 characters (got ${sessionSecret.length}).`);
  }

  // ---- Telegram application credentials -----------------------------------------------------
  const apiIdRaw = readSecret(env, 'TELEGRAM_API_ID', errors);
  const apiId = Number(apiIdRaw) || 0;
  if (apiIdRaw && !(Number.isInteger(Number(apiIdRaw)) && apiId > 0)) errors.push('TELEGRAM_API_ID must be a positive whole number (my.telegram.org → API development tools).');
  const apiHash = readSecret(env, 'TELEGRAM_API_HASH', errors);
  if (apiHash && !/^[0-9a-f]{32}$/i.test(apiHash)) warnings.push('TELEGRAM_API_HASH does not look like a 32-character hex string; Telegram will probably reject it.');
  // Not required here: if they are absent the dashboard offers a one-time automatic setup, and the result is
  // kept (encrypted) in the data store. index.js / `npm run check` report which source is in use.
  if (Boolean(apiId) !== Boolean(apiHash)) errors.push('Set both TELEGRAM_API_ID and TELEGRAM_API_HASH, or neither (the dashboard can set them up for you).');

  // ---- network -------------------------------------------------------------------------------
  const host = (env.HOST ?? '').trim() || '127.0.0.1';
  const port = intEnv(env, 'PORT', 3000, { min: 0, max: 65535 }, errors);
  const trustProxy = parseTrustProxy(env.TRUST_PROXY, errors);

  let publicUrl = null;
  if ((env.PUBLIC_URL ?? '').trim()) {
    publicUrl = parseOrigin(env.PUBLIC_URL.trim(), 'PUBLIC_URL', errors);
    if (publicUrl && production && publicUrl.startsWith('http:') && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(publicUrl)) {
      warnings.push(`PUBLIC_URL is plain http (${publicUrl}): the dashboard controls full Telegram sessions, serve it over HTTPS.`);
    }
  }
  const allowedOrigins = [publicUrl];
  for (const o of (env.ALLOWED_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) allowedOrigins.push(parseOrigin(o, 'ALLOWED_ORIGINS', errors));
  const cookieRaw = oneOf(env, 'COOKIE_SECURE', ['auto', 'true', 'false'], 'auto', errors);
  const cookieSecure = cookieRaw === 'auto' ? 'auto' : cookieRaw === 'true';

  if (production && !['127.0.0.1', '::1', 'localhost'].includes(host) && trustProxy === false && !publicUrl) {
    warnings.push(`Listening on ${host} without TRUST_PROXY or PUBLIC_URL: if this sits behind an HTTPS reverse proxy set TRUST_PROXY (e.g. "loopback" or a hop count), otherwise all clients look like one IP and cookies won't be marked Secure.`);
  }

  // ---- operations ---------------------------------------------------------------------------------
  const logLevel = oneOf(env, 'LOG_LEVEL', LOG_LEVELS, 'info', errors);
  const logFormat = oneOf(env, 'LOG_FORMAT', ['json', 'pretty'], production ? 'json' : 'pretty', errors);
  const shutdownTimeoutMs = intEnv(env, 'SHUTDOWN_TIMEOUT_MS', 10_000, { min: 1000, max: 120_000 }, errors);
  const backupKeep = intEnv(env, 'BACKUP_KEEP', 7, { min: 0, max: 365 }, errors);
  const backupIntervalHours = intEnv(env, 'BACKUP_INTERVAL_HOURS', 24, { min: 1, max: 24 * 30 }, errors);
  // how often the server visits facebook.com with each connected account's cookies to keep the login alive (fbKeepAlive.js)
  const fbKeepAliveHours = intEnv(env, 'FB_KEEPALIVE_HOURS', 6, { min: 1, max: 24 * 14 }, errors);
  const copyMaxMb = intEnv(env, 'CROSS_ACCOUNT_MAX_MB', 25, { min: 1, max: 500 }, errors);

  return {
    errors,
    warnings,
    config: {
      production,
      dataDir,
      apiId,
      apiHash,
      apiSource: apiId && apiHash ? 'env' : null, // 'env' | 'saved' (filled in at startup) | null
      host,
      port,
      trustProxy,
      publicUrl,
      allowedOrigins: [...new Set(allowedOrigins.filter(Boolean))],
      cookieSecure,
      sessionSecret,
      sessionSecretFromEnv: Boolean(env.SESSION_SECRET || env.SESSION_SECRET_FILE),
      dashboardUser,
      dashboardPassword,
      dashboardGenerated,
      logLevel,
      logFormat,
      shutdownTimeoutMs,
      backupKeep,
      backupIntervalHours,
      fbKeepAliveHours,
      copyMaxBytes: copyMaxMb * 1024 * 1024,
      publicDir: path.join(ROOT, 'public'),
      storeFile: path.join(dataDir, 'store.json'),
      lockFile: path.join(dataDir, '.lock'),
      backupDir: path.join(dataDir, 'backups'),
      envFile: envFileExists ? envFile : null,
      warnings,
    },
  };
}

/** Like resolveConfig but throws a ConfigError listing every problem. */
export function loadConfig(overrides = {}) {
  const { config, errors } = resolveConfig(overrides);
  if (errors.length) throw new ConfigError(errors);
  return config;
}

export function apiConfigured(config) {
  return config.apiId > 0 && config.apiHash.length >= 16;
}

export function isLoopback(host) {
  return ['127.0.0.1', '::1', 'localhost'].includes(host);
}
