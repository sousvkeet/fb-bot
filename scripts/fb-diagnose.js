#!/usr/bin/env node
// Diagnose Facebook posting on the machine that is meant to post: open facebook.com with the saved cookies the way
// the app does, walk the composer the way the app does (same launch args, same mouse-coordinate click), and report
// every step's outcome — with a screenshot — so a failure explains itself instead of saying "try again".
//
//   node scripts/fb-diagnose.js [--account <id>] [--out <png>]
//
// Read-only: it never posts. Run it from the repo root, on the machine whose .env and data/ should be diagnosed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.js';
import { makeCipher } from '../src/crypto.js';
import { FacebookSession } from '../src/fbSession.js';
import { findChrome } from '../src/facebookBrowser.js';
import puppeteer from 'puppeteer-core';

const APP = process.cwd();
const env = Object.fromEntries(
  fs
    .readFileSync(path.join(APP, '.env'), 'utf8')
    .split('\n')
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]),
);
const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
};
// DATA_DIR is relative in .env: resolve it against the repo, not wherever the command was typed
const dataDir = path.resolve(APP, env.DATA_DIR || 'data');
const out = arg('out') || path.join(os.tmpdir(), `fb-diagnose-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
const T0 = Date.now();
const say = (...a) => console.log(`${Date.now() - T0}ms`, ...a);

const store = new Store({ file: path.join(dataDir, 'store.json'), cipher: makeCipher(env.SESSION_SECRET) });
const accounts = store.getFacebookAccounts();
if (!accounts.length) {
  console.log(JSON.stringify({ accounts: 0, note: 'no Facebook account is connected on this machine' }));
  process.exit(1);
}
const want = arg('account');
const picked = want ? accounts.find((a) => a.id === want) : accounts[0];
if (!picked) {
  console.log(JSON.stringify({ accounts: accounts.length, ids: accounts.map((a) => a.id) }));
  process.exit(1);
}
const session = FacebookSession.load(picked.state);
const cookies = session.serialize().cookies ?? [];
const exe = findChrome(env.FB_CHROME_PATH || null);
say('account', picked.id, 'chrome', exe ?? 'NOT FOUND');
if (!exe) process.exit(1);

// the app's own launch line, verbatim: diagnosing anything else proves nothing
const browser = await puppeteer.launch({ executablePath: exe, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-notifications', '--window-size=1280,900'] });
const page = await browser.newPage();
try {
  await page.setCookie(...cookies.map((c) => ({ name: c.name, value: c.value, domain: '.facebook.com', path: '/' })));
  await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  say('feed', page.url());
  const trigger = await page.waitForSelector('[aria-label="Create a post"]', { timeout: 30000 }).catch((e) => e);
  if (trigger instanceof Error) say('no composer trigger —', trigger.message.split('\n')[0]);
  else {
    const box = await trigger.boundingBox();
    say('trigger box', box ? `${Math.round(box.width)}x${Math.round(box.height)} @${Math.round(box.x)},${Math.round(box.y)}` : 'null', 'viewport', JSON.stringify(page.viewport()));
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await new Promise((r) => setTimeout(r, 2500));
    say('after click', page.url());
    const ed = await page.waitForSelector('[contenteditable="true"], [role="textbox"]', { timeout: 20000 }).catch((e) => e);
    if (ed instanceof Error) say('no text editor —', ed.message.split('\n')[0]);
    else {
      for (const [i, h] of (await page.$$('[contenteditable="true"], [role="textbox"]')).entries()) {
        const b = await h.boundingBox().catch(() => null);
        say('editor', i, b ? `${Math.round(b.width)}x${Math.round(b.height)} @${Math.round(b.x)},${Math.round(b.y)}` : 'no box');
        if (b && b.width && b.height) {
          try {
            await h.click();
            say('editor', i, 'clicks fine');
          } catch (e) {
            say('editor', i, 'click threw:', String(e.message).split('\n')[0]);
          }
        }
      }
    }
  }
  await page.screenshot({ path: out });
  say('screenshot', out);
} finally {
  await browser.close().catch(() => {});
}