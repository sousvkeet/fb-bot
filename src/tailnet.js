// Direct tailnet access — the app serving its own Tailscale address.
//
// When the phone itself is on the tailnet (the Tailscale app signs the device in, once), the dashboard
// does not need a relay to be reachable from elsewhere on the tailnet: the device already has a 100.x
// address, and peers can dial it directly. This module watches for that interface and keeps a SECOND
// listener on it, next to the untouched loopback listener (adb forwards, the WebView and anything local
// keep working exactly as before). When the interface goes away — tailscale off, laptop lid — the extra
// listener goes away with it, and the loopback one never moved.
//
// Tailnet addresses live in 100.64.0.0/10 (CGNAT space); anything else starting with "100." is not ours.

import http from 'node:http';
import os from 'node:os';

const POLL_MS = 10_000;

/** The device's tailnet IPv4 address, or null when the device is not on a tailnet right now. */
export function pickTailnetAddress() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal || !a.address.startsWith('100.')) continue;
      const second = Number(a.address.split('.')[1]);
      if (second >= 64 && second <= 127) return a.address;
    }
  }
  return null;
}

/**
 * Keeps an extra listener on the device's tailnet address while `getEnabled()` says so and the interface
 * exists. Returns a handle with stop(). The main server's port is shared: same port, different address.
 */
export function startTailnetListener(app, { getEnabled, getPort, log }) {
  let server = null;
  let boundTo = null;
  let stopped = false;
  let timer = null;

  const schedule = () => {
    timer = setTimeout(poll, POLL_MS);
    timer.unref?.();
  };

  function poll() {
    if (stopped) return;
    try {
      const port = getPort();
      if (!port) return schedule(); // the main listener is not up yet
      const want = getEnabled() ? pickTailnetAddress() : null;
      if (want && want === boundTo && server) return schedule(); // nothing to do
      if (!want && server) {
        const dying = server;
        server = null;
        boundTo = null;
        dying.close();
        log?.info?.('tailnet listener stopped');
      }
      if (want && want !== boundTo) {
        const dying = server;
        server = null;
        boundTo = null;
        if (dying) dying.close();
        const next = http.createServer(app);
        next.on('error', (e) => log?.warn?.('tailnet listener error', { why: e?.code ?? e?.message }));
        next.on('listening', () => {
          server = next;
          boundTo = want;
          log?.info?.('tailnet listener up', { address: want });
        });
        next.listen(port, want);
      }
    } catch (e) {
      log?.warn?.('tailnet watcher error', { why: e?.message });
    }
    schedule();
  }

  poll();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (server) server.close();
      server = null;
      boundTo = null;
    },
    /** The address the extra listener is on right now, or null — "serving on the tailnet" vs merely having one. */
    servedAddress() {
      return server && boundTo ? boundTo : null;
    },
  };
}