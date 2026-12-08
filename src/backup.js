import fs from 'node:fs';
import path from 'node:path';

const NAME = /^store-\d{8}-\d{6}\.json$/;

/**
 * Copy store.json into `dir` as store-YYYYMMDD-HHMMSS.json and keep only the newest `keep` copies.
 * Sessions inside are encrypted with SESSION_SECRET, so a backup is only useful together with that secret.
 * Returns the new file's path, or null when disabled / nothing to back up.
 */
export function createBackup({ file, dir, keep = 7, now = () => new Date() }) {
  if (keep <= 0 || !fs.existsSync(file)) return null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');
  const target = path.join(dir, `store-${stamp}.json`);
  fs.copyFileSync(file, target);
  fs.chmodSync(target, 0o600);

  const all = fs.readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse();
  for (const old of all.slice(keep)) fs.unlinkSync(path.join(dir, old));
  return target;
}

export function listBackups(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse().map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}
