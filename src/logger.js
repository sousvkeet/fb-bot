/**
 * Small structured logger. JSON lines in production (one object per line, ready for any log shipper),
 * readable lines in development. Console-style calls keep working:
 *
 *   log.info('listening', { port: 3000 })       → msg + fields
 *   log.warn(`[acc] could not connect:`, err)   → Error becomes a structured `err` field
 *
 * Fields whose NAME looks sensitive (token, password, secret, session, hash, cookie, authorization, code)
 * are replaced with "[redacted]", at any depth, so a careless `log.info('x', req.body)` can't leak them.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const SENSITIVE = /pass(word)?|token|secret|session|authorization|cookie|api_?hash|private|^code$|^phone_?code$/i;

function redact(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SENSITIVE.test(k) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

function errorInfo(err) {
  return {
    name: err.name,
    message: err.message,
    code: err.code ?? err.errorMessage ?? undefined,
    stack: err.stack?.split('\n').slice(0, 6).join('\n'),
  };
}

function split(args) {
  const parts = [];
  const plain = {};
  let error = null;
  for (const a of args) {
    if (a instanceof Error) {
      error ??= a;
      parts.push(a.message);
    } else if (a && typeof a === 'object') Object.assign(plain, a);
    else if (a !== undefined) parts.push(String(a));
  }
  const fields = redact(plain);
  // Built by us from the Error itself, so it is added AFTER redaction: an error `code` like ECONNRESET or
  // PEER_FLOOD is exactly what you want to see, and must not be mistaken for a login `code` field.
  if (error) fields.err = errorInfo(error);
  return { msg: parts.join(' '), fields };
}

const jsonSafe = (_, v) => (typeof v === 'bigint' ? v.toString() : v);

function formatJson(ts, level, msg, fields) {
  try {
    return JSON.stringify({ ts, level, msg, ...fields }, jsonSafe);
  } catch {
    return JSON.stringify({ ts, level, msg, note: 'unserialisable fields dropped' });
  }
}

function formatPretty(ts, level, msg, fields) {
  const { err, ...rest } = fields;
  const extra = Object.entries(rest).map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : JSON.stringify(v, jsonSafe)}`);
  const time = ts.slice(11, 19);
  let line = `${time} ${level.toUpperCase().padEnd(5)} ${msg}${extra.length ? `  ${extra.join(' ')}` : ''}`;
  if (err?.stack && LEVELS[level] >= LEVELS.error) line += `\n${err.stack}`;
  return line;
}

export function createLogger({
  level = 'info',
  format = 'pretty',
  sink = (line, lvl) => (lvl === 'warn' || lvl === 'error' ? process.stderr : process.stdout).write(`${line}\n`),
  now = () => new Date(),
  bindings = {},
} = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const fmt = format === 'json' ? formatJson : formatPretty;

  const emit = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;
    const { msg, fields } = split(args);
    sink(fmt(now().toISOString(), lvl, msg, { ...redact(bindings), ...fields }), lvl);
  };

  const logger = {
    level,
    format,
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    child: (extra) => createLogger({ level, format, sink, now, bindings: { ...bindings, ...extra } }),
  };
  logger.log = logger.info; // console-compatible alias
  return logger;
}
