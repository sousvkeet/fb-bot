// Patches the bundled path-to-regexp for the Android runtime — see path-to-regexp-ids.js for why.
// Run by copy-assets.sh after node_modules is copied; idempotent (a second run finds nothing to do
// and says so, rather than corrupting an already-patched file).
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const target = path.join(root, 'app/src/main/assets/app/node_modules/path-to-regexp/dist/index.js');
const template = fs.readFileSync(path.join(__dirname, 'path-to-regexp-ids.js'), 'utf8').trim();

const src = fs.readFileSync(target, 'utf8');
const lines = src.split('\n');
const out = [];
let found = 0;
let spliced = false;
for (const line of lines) {
  if (/^const (ID_START|ID_CONTINUE|ID) = \//.test(line)) {
    found += 1;
    if (!spliced) {
      out.push(template);
      spliced = true;
    }
    continue; // the original line is replaced (or dropped, for the 2nd and 3rd)
  }
  out.push(line);
}

if (found === 0 && src.includes('ID_START = /^[$A-Za-z_]$/')) {
  console.log('patch-bundle: already patched, nothing to do');
  process.exit(0);
}
if (found !== 3 || !spliced) {
  console.error(`patch-bundle: expected the 3 identifier regex lines in ${target}, found ${found} — the dependency changed shape; update the patch`);
  process.exit(1);
}

fs.writeFileSync(target, out.join('\n'));

// The whole point is that this file now parses everywhere — prove it before shipping it.
execFileSync(process.execPath, ['--check', target], { stdio: 'inherit' });
console.log('patch-bundle: path-to-regexp identifier regexes replaced (parses clean)');