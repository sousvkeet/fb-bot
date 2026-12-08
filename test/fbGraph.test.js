import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { postViaGraph } from '../src/fbGraph.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbgraph-'));
const photo = path.join(dir, 'p.png');
fs.writeFileSync(photo, Buffer.from('ZZ'));

const resp = ({ json, status = 200 }) => ({ status, json: async () => json });

describe('postViaGraph', () => {
  test('a photo becomes a real attachment on the profile, with the audience mapped and honoured', async () => {
    let seen = null;
    const fetchImpl = async (url, init) => {
      seen = { url, fd: init.body };
      return resp({ json: { id: '9911' } });
    };
    const r = await postViaGraph({ token: 'tok', text: 'Deal', link: 'https://x.test/p', photos: [photo], privacy: 'friends', fetchImpl });
    assert.equal(seen.url, 'https://graph.facebook.com/v21.0/me/photos');
    assert.equal(seen.fd.get('caption'), 'Deal\n\nhttps://x.test/p');
    assert.equal(seen.fd.get('privacy'), JSON.stringify({ value: 'FRIENDS' }));
    assert.equal(seen.fd.get('access_token'), 'tok');
    assert.ok(seen.fd.get('source') instanceof Blob, 'the picture rides as the source part');
    assert.equal(r.id, '9911');
    assert.equal(r.url, 'https://www.facebook.com/9911');
    assert.equal(r.applied.privacy, true, 'a native post really takes the audience it was given');
  });

  test('a Page token posts to the Page, and a missing Page id is refused before any call', async () => {
    let seen = null;
    const fetchImpl = async (url) => {
      seen = url;
      return resp({ json: { id: '5522' } });
    };
    const r = await postViaGraph({ token: 'pt', destination: 'page', pageId: '123456', text: 'Deal', photos: [photo], fetchImpl });
    assert.equal(seen, 'https://graph.facebook.com/v21.0/123456/photos');
    assert.equal(r.id, '5522');
    await assert.rejects(postViaGraph({ token: 'pt', destination: 'page', text: 'Deal', fetchImpl }), (e) => e.status === 409 && /Page/i.test(e.message));
  });

  test('text and links go to the matching feed', async () => {
    let seen = null;
    const fetchImpl = async (url, init) => {
      seen = { url, body: init.body };
      return resp({ json: { id: '7733' } });
    };
    const r = await postViaGraph({ token: 'tok', text: 'Deal', link: 'https://x.test/p', fetchImpl });
    assert.equal(seen.url, 'https://graph.facebook.com/v21.0/me/feed');
    const form = new URLSearchParams(seen.body);
    assert.equal(form.get('message'), 'Deal\n\nhttps://x.test/p');
    assert.equal(form.get('link'), 'https://x.test/p');
    assert.equal(r.url, 'https://www.facebook.com/7733');
  });

  test('a token Facebook no longer accepts is its own plain message', async () => {
    const fetchImpl = async () => resp({ json: { error: { code: 190, message: 'Invalid OAuth access token.' } } });
    await assert.rejects(postViaGraph({ token: 'dead', text: 'hi', fetchImpl }), (e) => e.status === 409 && /token/i.test(e.message));
  });

  test('any other refusal rides along with Facebook’s own words', async () => {
    const fetchImpl = async () => resp({ status: 400, json: { error: { message: 'Unsupported post request.' } } });
    await assert.rejects(postViaGraph({ token: 'tok', text: 'hi', fetchImpl }), (e) => e.status === 422 && /Unsupported post request/.test(e.message));
  });

  test('no token at all is refused before any call', async () => {
    await assert.rejects(postViaGraph({ text: 'hi', photos: [photo], fetchImpl: async () => { throw new Error('must not fetch'); } }), (e) => e.status === 409);
  });
});