/**
 * The API token other projects call the HTTP API with ("Authorization: Bearer …").
 *
 * It is not configuration and not an environment variable: the first dashboard sign-in creates it
 * (DATA_DIR/.admin-token, owner-only) and the dashboard shows it from there on, with a button to make a
 * fresh one when it leaks. An ADMIN_TOKEN left in .env from an older version is ignored — config.js says so.
 *
 * The file is read on demand rather than cached: sign-in and API calls are rare enough that a 32-byte
 * read is cheaper than invalidation, and a token changed by hand or by another instance takes effect at once.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const FILE = '.admin-token';

export const tokenFile = (dataDir) => path.join(dataDir, FILE);

/** The current token, or '' when none has been created yet. */
export function getApiToken(dataDir) {
  try {
    return fs.readFileSync(tokenFile(dataDir), 'utf8').trim();
  } catch {
    return '';
  }
}

/** The current token, creating one the first time it is asked for — which only happens for a signed-in caller. */
export function ensureApiToken(dataDir) {
  return getApiToken(dataDir) || writeApiToken(dataDir);
}

/** A brand-new token, saved over any previous one: commands carrying the old one stop working at once. */
export function regenerateApiToken(dataDir) {
  return writeApiToken(dataDir);
}

function writeApiToken(dataDir) {
  const file = tokenFile(dataDir);
  const token = crypto.randomBytes(24).toString('base64url'); // 32 characters
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600); // the mode above is masked by umask; this is the guarantee
  } catch {
    /* a filesystem that ignores modes: the token still works, it is just not owner-only */
  }
  return token;
}