// API access, shared state and polling. No rendering here: app.js registers a renderer.

export class AuthError extends Error {}

let onAuthLost = () => {};
export const setAuthLostHandler = (fn) => (onAuthLost = fn);

export async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/session') {
    onAuthLost();
    throw new AuthError('Not signed in');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export const store = {
  state: { setup: { apiConfigured: true }, accounts: [], rules: [], antiban: null },
  activity: [],
};

let renderer = () => {};
export const setRenderer = (fn) => (renderer = fn);

let pollTimer = null;
let inflight = false;
let lastSig = null;
export const forceNextRender = () => (lastSig = null);

export async function refresh() {
  if (inflight) return;
  inflight = true;
  try {
    const [state, act] = await Promise.all([api('GET', '/api/state'), api('GET', '/api/activity?limit=50')]);
    store.state = state;
    store.activity = act.items;
    // Re-render only on change (plus a coarse tick so "5 min ago" labels stay fresh) to keep focus and scroll.
    const sig = JSON.stringify([state, act.items, Math.floor(Date.now() / 15000)]);
    if (sig !== lastSig) {
      lastSig = sig;
      renderer();
    }
  } catch (err) {
    if (!(err instanceof AuthError)) console.warn(err);
  } finally {
    inflight = false;
  }
}

export function startPolling() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => !document.hidden && refresh(), 3000);
}
export function stopPolling() {
  clearInterval(pollTimer);
}
