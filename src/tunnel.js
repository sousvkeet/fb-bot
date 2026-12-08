// Reverse tunnel for reaching this server from outside the machine it runs on.
//
// Why it exists: on a phone the embedded server lives inside the device's network namespace — nothing
// from outside can dial in, and opening the device to the network would expose everything on it, not just
// this app. So the app dials OUT to a relay (android/scripts/relay.py, typically in a Multipass VM) and
// keeps that one connection open. Browsers connect to the relay's public port; the relay pairs each of
// those connections with the open tunnel. Only this app's dashboard is ever reachable through it.
//
// Wire format (ASCII lines, then raw payloads; both directions use the same frames):
//   app -> relay on connect:  "HELLO <token>\n"        the relay answers "READY\n" or "ERR <why>\n"
//   relay -> app:             "OPEN <id>\n"            a browser just connected; <id> names the stream
//   either direction:         "DATA <id> <byteLength>\n" + raw   payload bytes follow the header verbatim
//   either direction:         "CLOSE <id>\n"           that stream is done
// The relay checks the token, so a stray connection on the tunnel port cannot inject streams. Streams are
// short-lived enough (a dashboard session) that one tunnel connection carrying many streams is fine; a
// dropped tunnel reconnects with backoff and streams simply restart.

import net from 'node:net';

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;
const LOCAL_TARGET_HOST = '127.0.0.1';

/**
 * Keeps one outbound tunnel connection in sync with the stored settings. `apply()` is cheap and safe to
 * call at any time (boot, after a settings save): it connects, moves, or tears down as needed.
 */
export function createTunnelController({ store, getPort, log }) {
  let socket = null; // the outbound connection to the relay
  let streams = new Map(); // relay stream id -> local socket to this server
  let desiredSig = null; // signature of the settings the current connection was built from
  let backoffMs = 0;
  let stopped = true;
  let reconnectTimer = null;

  const desired = () => {
    const s = store.getTunnel();
    return s && s.enabled && s.host ? s : null;
  };
  const signature = (s) => `${s.host}:${s.port}:${s.token}`;

  function sendLine(line) {
    if (socket && !socket.destroyed) socket.write(`${line}\n`);
  }

  function closeStreams() {
    for (const s of streams.values()) s.destroy();
    streams = new Map();
  }

  function teardown() {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    closeStreams();
    const s = socket;
    socket = null;
    desiredSig = null;
    s?.destroy();
  }

  function scheduleReconnect() {
    if (stopped || !desired()) return;
    backoffMs = backoffMs ? Math.min(backoffMs * 2, RECONNECT_MAX_MS) : RECONNECT_MIN_MS;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, backoffMs);
    reconnectTimer.unref?.();
  }

  function connect() {
    const want = desired();
    if (!want || stopped) return;
    desiredSig = signature(want);
    let buf = Buffer.alloc(0);
    let ready = false;
    const sock = net.connect({ host: want.host, port: want.port });
    sock.setNoDelay(true);
    sock.setKeepAlive(true, 10_000);
    socket = sock;

    sock.on('connect', () => {
      log?.info?.('relay tunnel connecting', { host: want.host, port: want.port });
      sendLine(`HELLO ${want.token}`);
    });
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const nl = buf.indexOf(0x0a); // '\n'
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString('utf8').trimEnd();
        let rest = buf.subarray(nl + 1);
        if (line.startsWith('DATA ')) {
          const [, id, lenStr] = line.split(' ');
          const len = Number(lenStr);
          if (!Number.isInteger(len) || len < 0 || rest.length < len) return; // payload not fully arrived
          const payload = rest.subarray(0, len);
          buf = rest.subarray(len);
          const local = streams.get(id);
          if (local && !local.destroyed) local.write(payload);
        } else if (line.startsWith('OPEN ')) {
          const id = line.slice(5).trim();
          buf = rest;
          if (!id || streams.has(id)) continue;
          const local = net.connect({ host: LOCAL_TARGET_HOST, port: getPort() });
          streams.set(id, local);
          // header AND payload in one write: the relay reads the header line, then exactly <len> bytes —
          // a header-only write would leave it blocked forever waiting for the body
          local.on('data', (d) => {
            if (socket && !socket.destroyed) socket.write(Buffer.concat([Buffer.from(`DATA ${id} ${d.length}\n`), d]));
          });
          const endLocal = () => {
            if (streams.get(id) === local) {
              streams.delete(id);
              sendLine(`CLOSE ${id}`);
            }
          };
          local.on('close', endLocal);
          local.on('error', endLocal);
        } else if (line.startsWith('CLOSE ')) {
          const id = line.slice(6).trim();
          buf = rest;
          const local = streams.get(id);
          streams.delete(id);
          local?.destroy();
        } else if (!ready) {
          buf = rest;
          if (line === 'READY') {
            ready = true;
            backoffMs = 0;
            log?.info?.('relay tunnel connected', { host: want.host, port: want.port });
          } else {
            log?.warn?.('relay refused the tunnel', { detail: line });
            if (socket === sock) {
              socket = null;
              desiredSig = null;
            }
            sock.destroy();
            scheduleReconnect();
            return;
          }
        } else {
          buf = rest; // unknown frame on an established tunnel: ignore it
        }
      }
    });
    const gone = (why) => {
      if (socket !== sock) return;
      socket = null;
      desiredSig = null;
      closeStreams();
      if (!stopped && desired()) {
        log?.warn?.('relay tunnel dropped', { why });
        scheduleReconnect();
      }
    };
    sock.on('close', () => gone('closed'));
    sock.on('error', (e) => gone(e?.code ?? e?.message ?? 'error'));
  }

  function apply() {
    const want = desired();
    if (!want) {
      teardown();
      return;
    }
    if (socket && desiredSig === signature(want)) return; // already running with these settings
    teardown();
    connect();
  }

  return {
    apply,
    start() {
      stopped = false;
      apply();
    },
    stop() {
      stopped = true;
      teardown();
    },
    get connected() {
      return Boolean(socket && !socket.destroyed);
    },
  };
}