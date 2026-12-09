/**
 * The Android app's own WebView, driven over a loopback socket (CaptureBridge.java on 127.0.0.1:39401): the
 * only browser a device without Chrome can get. The server asks it for one composer run; the run's recorded
 * GraphQL calls come back and parseCapture turns them into a contract, exactly like a puppeteer capture's —
 * so the extractor, the store and the replay never learn which browser produced the recording.
 */
import { HttpError } from './errors.js';

const BRIDGE = String(process.env.FB_CAPTURE_BRIDGE || 'http://127.0.0.1:39401').replace(/\/+$/, '');

let probeCache = { at: 0, ok: false };

/** Whether the in-app bridge is listening. Cached briefly: a post should not pay a probe per attempt. */
export async function bridgeAvailable(fetchImpl = fetch) {
  const now = Date.now();
  if (now - probeCache.at < 30_000) return probeCache.ok;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 700);
  let ok = false;
  try {
    const r = await fetchImpl(`${BRIDGE}/ping`, { signal: ctrl.signal });
    ok = r.ok;
  } catch {
    ok = false;
  } finally {
    clearTimeout(t);
  }
  probeCache = { at: now, ok };
  return ok;
}

/** One composer run in the app's WebView. Resolves {requests, text} — parseCapture's input — or throws. */
export async function captureViaBridge({ cookieHeader, text = 'post capture — safe to delete', fetchImpl = fetch, timeoutMs = 260_000 }) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(`${BRIDGE}/capture`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cookieHeader, text }),
    });
    const j = await r.json().catch(() => null);
    if (!j) throw new HttpError(502, 'the in-app capture bridge answered nothing usable.');
    if (j.state !== 'done') throw new HttpError(502, `the in-app capture run failed: ${j.error || j.state}.`);
    return j;
  } finally {
    clearTimeout(t);
  }
}
