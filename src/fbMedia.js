import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Facebook's photo upload endpoint answers empty from this machine — through the browser composer and over plain
 * HTTP alike — so a photo attachment can never finish here. What does work, with no browser and no schema guesses,
 * is the link card: host the image on this app and post a link to a small page carrying open-graph tags, and
 * Facebook's crawler builds the picture into the post itself, with the click going to the product link.
 */

const MEDIA_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

const MEDIA_MAX_AGE_MS = 30 * 24 * 3600 * 1000;
/** A card's picture is a feed thumbnail's business, not a 500MB video's: anything above this skips hosting. */
const MEDIA_MAX_BYTES = 8 * 1024 * 1024;
/** The whole hosted directory stays under this, oldest-first, so no run of posts can fill the disk. */
const MEDIA_DIR_MAX_BYTES = 256 * 1024 * 1024;

/** Copy the first of `files` into `dir` under a random id and report the card link. Null when no file is postable. */
export async function hostPostMedia({ dir, text, files, maxBytes = MEDIA_MAX_BYTES, dirMaxBytes = MEDIA_DIR_MAX_BYTES }) {
  const list = (Array.isArray(files) ? files : []).filter((f) => typeof f === 'string' && f);
  if (!list.length) return null;
  const ext = path.extname(list[0]).toLowerCase();
  const type = MEDIA_EXT.get(ext);
  if (!type) return null;
  let size;
  try {
    size = fs.statSync(list[0]).size;
  } catch {
    return null;
  }
  if (size > maxBytes) return null; // the streamed-media path carries videos; a card is not that job
  fs.mkdirSync(dir, { recursive: true });
  gcMedia(dir);
  const id = crypto.randomBytes(8).toString('hex');
  await fs.promises.copyFile(list[0], path.join(dir, `${id}${ext}`));
  const lines = String(text ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  const media = {
    id,
    ext,
    type,
    productLink: (String(text ?? '').match(/https?:\/\/[^\s)]+/) ?? [])[0] ?? null,
    title: (lines[0] ?? 'Photo').slice(0, 120),
  };
  // the card page is rebuilt from what the sidecar remembers: the post itself is long gone by then
  await fs.promises.writeFile(path.join(dir, `${id}.json`), JSON.stringify({ ...media, at: new Date().toISOString() }));
  enforceDirCap(dir, dirMaxBytes);
  return media;
}

/** Remove oldest hosted files until the directory sits under `maxBytes`; returns how many went. */
export function enforceDirCap(dir, maxBytes = MEDIA_DIR_MAX_BYTES) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const files = [];
  let total = 0;
  for (const name of entries) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile()) {
        files.push({ file, mtimeMs: st.mtimeMs, size: st.size });
        total += st.size;
      }
    } catch {
      // a file disappearing under us is not an error worth a post
    }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const f of files) {
    if (total <= maxBytes) break;
    try {
      fs.rmSync(f.file, { force: true });
      total -= f.size;
      removed += 1;
    } catch {
      // ditto
    }
  }
  return removed;
}

/** The card page Facebook's crawler reads: the picture in the feed, the click out to the product. */
export function renderMediaPage({ publicUrl, media, title, productLink }) {
  const img = `${publicUrl}/m/${media.id}${media.ext}`;
  const out = productLink ?? `${publicUrl}/m/${media.id}`;
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta property="og:type" content="article" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="Posted from Telegram Auto-Forward." />
<meta property="og:url" content="${esc(out)}" />
<meta property="og:image" content="${esc(img)}" />
<meta name="twitter:card" content="summary_large_image" />
</head>
<body>
<p>${esc(title)}</p>
<img src="${esc(img)}" alt="${esc(title)}" />
<p><a href="${esc(out)}">Open the original link</a></p>
</body>
</html>
`;
}

/** Files this machine hosts for past posts: nobody's feed should hold a card whose picture 404s a month later. */
export function gcMedia(dir, now = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && now - st.mtimeMs > MEDIA_MAX_AGE_MS) {
        fs.rmSync(file, { force: true });
        removed += 1;
      }
    } catch {
      // a file disappearing under us is not an error worth a post
    }
  }
  return removed;
}

/** The route's view of `/m/<name>`: null when the name is not a hosted id or its extension. */
export function readMediaFile(dir, name) {
  const m = /^([a-f0-9]{16})(\.[a-z0-9]+)?$/.exec(String(name ?? ''));
  if (!m) return null;
  const ext = m[2] ?? '';
  if (ext && !MEDIA_EXT.has(ext)) return null;
  if (!ext) {
    let side;
    try {
      side = JSON.parse(fs.readFileSync(path.join(dir, `${m[1]}.json`), 'utf8'));
    } catch {
      return null;
    }
    const type = MEDIA_EXT.get(String(side.ext ?? '').toLowerCase());
    const file = path.join(dir, `${m[1]}${side.ext ?? ''}`);
    if (!type || !fs.existsSync(file)) return null;
    return { file, type, id: m[1], ext: side.ext, html: true, title: String(side.title ?? 'Photo'), productLink: side.productLink ?? null };
  }
  if (!MEDIA_EXT.has(ext)) return null;
  const file = path.join(dir, `${m[1]}${ext}`);
  return fs.existsSync(file) ? { file, type: MEDIA_EXT.get(ext), id: m[1], ext } : null;
}