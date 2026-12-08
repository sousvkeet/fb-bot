// The wording of a product post: prices, the discount, highlights, and Telegram's length limits.
// No DOM here — this is the text you paste into Telegram, so it can be tested on its own.

export const CAPTION_LIMIT = 1024; // a message under a photo
export const MESSAGE_LIMIT = 4096; // a plain message
export const HIGHLIGHTS = 5; // key features a post carries

/** The number behind a price however it is written: "₹1,299.00", "1.299,00 €", "Rs. 4 999", "$19.99"… null when there is none. */
export function parsePrice(text) {
  let s = String(text ?? '').replace(/[A-Za-z]+\.?/g, '').replace(/\s/g, '').replace(/[^0-9.,]/g, '');
  if (!/\d/.test(s)) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  // The decimal separator is the last separator overall; a lone one is only decimal when it has exactly two digits after it
  // (that is how both "12,5" and "1,299" are unambiguous, and "1,29,999" is always grouping).
  let decimal = null;
  if (lastComma > -1 && lastDot > -1) decimal = lastComma > lastDot ? ',' : '.';
  else {
    const i = Math.max(lastComma, lastDot);
    if (i > -1) {
      const sep = lastComma > -1 ? ',' : '.';
      const after = s.length - i - 1;
      // "12,5" and "19,99" are decimals, "1,299" and "1.299" are grouping: three digits after a lone separator is never a fraction
      if ((after === 1 || after === 2) && s.split(sep).length - 1 === 1) decimal = sep;
    }
  }
  let out = '';
  for (const c of s) {
    if (c === ',' || c === '.') {
      if (c === decimal) out += '.';
      continue;
    }
    out += c;
  }
  const v = Number.parseFloat(out);
  return Number.isFinite(v) ? v : null;
}

/** The saving as a whole percent, only when it is real: the old price must be higher, and the cut at least one percent. */
export function percentOff(current, was) {
  const c = parsePrice(current);
  const w = parsePrice(was);
  if (c == null || w == null || c <= 0 || w <= c) return null;
  const p = Math.round(((w - c) / w) * 100);
  return p >= 1 ? p : null;
}

const BULLET = /^\s*(?:[\-*•·▪◦●○►➤▶–—]|✅|✔|✓)\s*/;

/** One feature per line, with the mark people type in front dropped. */
export function featureLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(BULLET, '').trim())
    .filter(Boolean);
}

/** The post boxes a product fills in: title, the two prices, and the first few key features. */
export function productFields(product) {
  const p = product ?? null;
  const lines = featureLines(Array.isArray(p?.features) ? p.features.join('\n') : p?.features);
  return {
    title: String(p?.title ?? '').replace(/\s+/g, ' ').trim(),
    price: String(p?.price?.display ?? p?.price ?? '').trim(),
    was: String(p?.price?.was ?? '').trim(),
    features: lines.slice(0, HIGHLIGHTS).join('\n'),
  };
}

/**
 * Fill the post boxes from a product. What the person typed (in `typed`) is never replaced; everything else is
 * replaced wholesale, so a second product never leaves the first one's price behind.
 */
export function mergeProduct(values, typed, product) {
  const fields = productFields(product);
  const out = { ...values };
  const filled = [];
  for (const k of ['title', 'price', 'was', 'features']) {
    if (typed.has(k)) continue;
    if (fields[k]) {
      out[k] = fields[k];
      filled.push(k);
    } else {
      out[k] = '';
    }
  }
  return { values: out, filled };
}

/** The post, part by part with a blank line between: title, price (with the discount), highlights, buy link, note. */
export function buildPost({ title = '', price = '', was = '', features = '', link = '', note = '', bold = false } = {}) {
  const parts = [];
  const t = String(title).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  if (t) parts.push(bold ? `**${t}**` : t);
  const p = String(price).trim();
  if (p) {
    let line = `💰 ${p}`;
    const w = String(was).trim();
    if (w) {
      const off = percentOff(p, w);
      line += off ? ` (was ${w}, ${off}% off)` : ` (was ${w})`;
    }
    parts.push(line);
  }
  const feats = featureLines(features)
    .map((l) => `✅ ${l}`)
    .join('\n');
  if (feats) parts.push(feats);
  const l = String(link).trim();
  if (l) parts.push(`🛒 Buy now: ${l}`);
  const n = String(note).trim();
  if (n) parts.push(n);
  return parts.join('\n\n');
}

/** 'ok' fits under a photo, 'caption' fits as a plain message, 'message' is longer than Telegram allows. */
export function fits(text) {
  const len = [...String(text ?? '')].length;
  if (len <= CAPTION_LIMIT) return 'ok';
  if (len <= MESSAGE_LIMIT) return 'caption';
  return 'message';
}
