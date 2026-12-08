/**
 * Guards for the hand-written dashboard (public/): it has no build step and no browser in the test run, so these
 * catch the mistakes that would silently blank or degrade the page.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { makeStack, startServer } from './helpers.js';

const PUBLIC = path.resolve(import.meta.dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
const MODULES = ['core.js', 'ui.js', 'dialogs.js', 'amazon.js', 'social.js', 'postText.js', 'live.js', 'app.js'];
const src = Object.fromEntries([...MODULES, 'theme.js'].map((f) => [f, read(f)]));
// the guards below look at code, not at comments that merely mention a forbidden thing
const stripComments = (code) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');
const css = read('style.css');

describe('script modules', () => {
  const exportsOf = (code) => {
    const names = new Set([...code.matchAll(/export (?:async )?(?:function|const|class|let) (\w+)/g)].map((m) => m[1]));
    for (const m of code.matchAll(/export \{([^}]*)\}/g)) m[1].split(',').forEach((n) => names.add(n.trim()));
    return names;
  };

  test('every import resolves to something the other module really exports', () => {
    const exported = Object.fromEntries(MODULES.map((f) => [f, exportsOf(src[f])]));
    let checked = 0;
    for (const f of MODULES) {
      for (const [, names, mod] of src[f].matchAll(/import \{([^}]*)\} from '\.\/(\w+)\.js'/g)) {
        assert.ok(exported[`${mod}.js`], `${f} imports from a module that does not exist: ${mod}.js`);
        for (const n of names.split(',').map((x) => x.trim()).filter(Boolean)) {
          assert.ok(exported[`${mod}.js`].has(n), `${f} imports ${n} from ${mod}.js, which does not export it`);
          checked++;
        }
      }
    }
    assert.ok(checked > 30, 'sanity: the check really looked at the imports');
  });

  test('chat titles are untrusted text: nothing builds HTML from strings', () => {
    for (const [file, code] of Object.entries(src)) {
      assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(stripComments(code)), `${file} must not build HTML from strings`);
    }
  });

  test('nothing sets an inline style attribute (the CSP forbids them)', () => {
    for (const [file, code] of Object.entries(src)) {
      assert.ok(!/setAttribute\(\s*['"]style['"]/.test(code), `${file} sets a style attribute`);
      assert.ok(!/\bstyle:\s*['"`]/.test(code), `${file} passes an inline style string`);
    }
    assert.ok(!/\sstyle\s*=/.test(read('index.html')), 'index.html has an inline style');
  });

  test('the page loads the theme script first (no wrong-theme flash) and the app as a module', () => {
    const html = read('index.html');
    assert.ok(html.indexOf('/theme.js') > 0 && html.indexOf('/theme.js') < html.indexOf('/style.css'));
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    assert.match(html, /<title>Telegram Auto-Forward<\/title>/);
  });
});

describe('stylesheet', () => {
  const block = (open) => {
    const start = css.indexOf(open);
    assert.ok(start >= 0, `block not found: ${open}`);
    let depth = 0;
    for (let i = css.indexOf('{', start); i < css.length; i++) {
      if (css[i] === '{') depth++;
      if (css[i] === '}' && --depth === 0) return css.slice(css.indexOf('{', start) + 1, i);
    }
    throw new Error(`unterminated block: ${open}`);
  };
  const tokens = (text) => Object.fromEntries([...text.matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2].toLowerCase()]));

  const light = tokens(block(':root {'));
  const dark = tokens(block(':root[data-theme="dark"] {'));
  const systemDark = tokens(block(':root:not([data-theme="light"]) {'));

  test('every var(--x) that is used is defined somewhere (a typo would silently drop the style)', () => {
    const defined = new Set([...css.matchAll(/--([\w-]+)\s*:/g)].map((m) => m[1]));
    const used = new Set([...css.matchAll(/var\(--([\w-]+)/g)].map((m) => m[1]));
    const allowedRuntime = new Set(['v']); // --v is set by the script for the usage meters
    for (const name of used) assert.ok(defined.has(name) || allowedRuntime.has(name), `--${name} is used but never defined`);
  });

  test('both dark palettes (explicit choice, and following the system) are identical', () => {
    assert.deepEqual(systemDark, dark, 'the media-query copy of the dark tokens drifted from [data-theme="dark"]');
  });

  test('light and dark define the same set of colours', () => {
    assert.deepEqual(Object.keys(dark).sort(), Object.keys(light).sort());
  });

  // WCAG 2.x relative luminance / contrast ratio
  const lum = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const contrast = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };

  const PAIRS = [
    ['text', 'bg'], ['text', 'raised'], ['text', 'panel'], ['text', 'bubble'],
    ['text-2', 'panel'], ['text-2', 'raised'], ['text-2', 'bubble'],
    ['text-3', 'bg'], ['text-3', 'panel'], ['text-3', 'raised'],
    ['sky', 'raised'], ['sky', 'panel'], ['sky-ink', 'sky'],
    ['mint', 'raised'], ['mint', 'panel'], ['amber', 'raised'], ['amber', 'panel'], ['coral', 'raised'], ['coral', 'panel'],
    ['danger-ink', 'coral'],
  ];
  for (const [name, theme] of [['light', light], ['dark', dark]]) {
    test(`${name} theme: every text/background pairing meets WCAG AA (4.5:1)`, () => {
      for (const [fg, bg] of PAIRS) {
        const ratio = contrast(theme[fg], theme[bg]);
        assert.ok(ratio >= 4.5, `${name}: ${fg} (${theme[fg]}) on ${bg} (${theme[bg]}) is only ${ratio.toFixed(2)}:1`);
      }
    });
  }

  test('motion is respected', () => {
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
    assert.match(css, /:focus-visible \{[^}]*outline/);
  });
});

describe('static assets are served', () => {
  test('page, stylesheet, every module and the self-hosted fonts (with their licences)', async () => {
    const stack = makeStack();
    const srv = await startServer(stack);
    try {
      const get = async (p) => fetch(srv.base + p);
      assert.match((await get('/')).headers.get('content-type'), /text\/html/);
      assert.match((await get('/style.css')).headers.get('content-type'), /text\/css/);
      for (const f of [...MODULES, 'theme.js']) {
        const res = await get(`/${f}`);
        assert.equal(res.status, 200, f);
        assert.match(res.headers.get('content-type'), /javascript/, f);
      }
      const fonts = fs.readdirSync(path.join(PUBLIC, 'fonts')).filter((f) => f.endsWith('.woff2'));
      assert.equal(fonts.length, 2);
      for (const f of fonts) {
        const res = await get(`/fonts/${f}`);
        assert.equal(res.status, 200, f);
        assert.match(res.headers.get('content-type'), /font\/woff2/, f);
        assert.ok((await res.arrayBuffer()).byteLength > 10_000, `${f} looks truncated`);
        assert.match(css, new RegExp(f.replace(/\./g, '\\.')), `${f} is not referenced by the stylesheet`);
      }
      for (const f of fs.readdirSync(path.join(PUBLIC, 'fonts')).filter((x) => x.startsWith('LICENSE'))) {
        assert.match(fs.readFileSync(path.join(PUBLIC, 'fonts', f), 'utf8'), /SIL Open Font License/, `${f} should be the OFL text`);
      }
      assert.equal(fs.readdirSync(path.join(PUBLIC, 'fonts')).filter((x) => x.startsWith('LICENSE')).length, 2, 'one licence per font family');
    } finally {
      await srv.close();
    }
  });
});
