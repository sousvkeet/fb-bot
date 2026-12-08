import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, describe, test } from 'node:test';
import { enforceDirCap, gcMedia, hostPostMedia, readMediaFile, renderMediaPage } from '../src/fbMedia.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64');

describe('hostPostMedia', () => {
  test('copies the photo under a random id and remembers what the card page needs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    const src = path.join(dir, 'src.png');
    fs.writeFileSync(src, png);
    const m = await hostPostMedia({ dir, text: 'Deal of the day\nhttps://amzn.test/p?tag=x', files: [src] });
    assert.match(m.id, /^[a-f0-9]{16}$/);
    assert.ok(fs.existsSync(path.join(dir, `${m.id}.png`)), 'the image itself is hosted');
    assert.equal(m.productLink, 'https://amzn.test/p?tag=x', 'the click goes to the product, not to us');
    assert.equal(m.title, 'Deal of the day');
    const side = JSON.parse(fs.readFileSync(path.join(dir, `${m.id}.json`), 'utf8'));
    assert.equal(side.ext, '.png');
  });
  test('a format Facebook cannot show is not hosted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    const src = path.join(dir, 'a.exe');
    fs.writeFileSync(src, 'x');
    assert.equal(await hostPostMedia({ dir, text: 'hi', files: [src] }), null);
    assert.equal(await hostPostMedia({ dir, text: 'hi', files: [] }), null);
  });
  test('a file above the card size cap is not hosted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    const src = path.join(dir, 'big.png');
    fs.writeFileSync(src, png);
    assert.equal(await hostPostMedia({ dir, text: 'hi', files: [src], maxBytes: 10 }), null, 'the streamed-media path carries videos; a card is not that job');
  });
  test('the hosted directory stays under its cap, oldest first', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    const src = path.join(dir, 'p.png');
    fs.writeFileSync(src, png);
    const old = await hostPostMedia({ dir, text: 'old deal\nhttps://x.test/a', files: [src] });
    const past = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(path.join(dir, `${old.id}.png`), past, past);
    fs.utimesSync(path.join(dir, `${old.id}.json`), past, past);
    const fresh = await hostPostMedia({ dir, text: 'new deal\nhttps://x.test/b', files: [src], dirMaxBytes: 200 });
    assert.ok(fresh.id);
    assert.equal(fs.existsSync(path.join(dir, `${old.id}.png`)), false, 'the oldest card makes room');
    assert.ok(fs.existsSync(path.join(dir, `${fresh.id}.png`)));
  });
  test('old cards are collected so a hosted picture never rots under a live feed link', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    fs.writeFileSync(path.join(dir, 'old.png'), png);
    const past = new Date(Date.now() - 40 * 24 * 3600 * 1000);
    fs.utimesSync(path.join(dir, 'old.png'), past, past);
    assert.equal(gcMedia(dir), 1);
  });
  test('enforceDirCap reports nothing to do on a small directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    fs.writeFileSync(path.join(dir, 'a.png'), png);
    assert.equal(enforceDirCap(dir), 0);
  });
});

describe('readMediaFile and renderMediaPage', () => {
  let dir;
  let m;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbmedia-'));
    const src = path.join(dir, 'src.png');
    fs.writeFileSync(src, png);
    m = await hostPostMedia({ dir, text: 'Deal\nhttps://amzn.test/p', files: [src] });
  });
  test('the card page name resolves to html carrying the remembered tags', () => {
    const hit = readMediaFile(dir, m.id);
    assert.equal(hit.html, true);
    assert.equal(hit.productLink, 'https://amzn.test/p');
    const page = renderMediaPage({ publicUrl: 'https://x.test', media: hit, title: hit.title, productLink: hit.productLink });
    assert.ok(page.includes(`og:image" content="https://x.test/m/${m.id}.png"`), 'the crawler finds the picture');
    assert.ok(page.includes('og:url" content="https://amzn.test/p"'), 'and the click leaves for the product');
  });
  test('the image name resolves to the bytes and a foreign name resolves to nothing', () => {
    const hit = readMediaFile(dir, `${m.id}.png`);
    assert.equal(hit.type, 'image/png');
    assert.equal(readMediaFile(dir, 'zzzzzzzzzzzzzzzz.png'), null);
    assert.equal(readMediaFile(dir, '../../etc/passwd'), null);
  });
});