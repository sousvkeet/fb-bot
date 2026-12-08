import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { extractDtsg, parseCapture, postViaHttp, httpPosterFor, TEXT_SENTINEL } from '../src/fbHttp.js';

const HTML = 'x["DTSGInitData",[],{"token":"TOKEN123:3:1","async_get_token":"x"},258]y';
const stateOf = (userId, privacy) => ({
  cookies: [{ name: 'c_user', value: userId }, { name: 'xs', value: 'abc' }],
  at: '2026-01-01T00:00:00.000Z',
  userId,
  defaults: { privacy, aiLabel: false },
});
const storeWith = (...pairs) => {
  const accounts = pairs.map(([id, state]) => ({ id, state }));
  return {
    getFacebookAccounts: () => accounts,
    getFacebookAccount: (id) => accounts.find((a) => a.id === id) ?? null,
    setFacebookAccount: (id, state) => {
      const i = accounts.findIndex((a) => a.id === id);
      if (i >= 0) accounts[i] = { id, state };
      else accounts.push({ id, state });
    },
  };
};

const captureText = 'post capture — safe to delete';
const makeRequests = () => {
  const variables = { input: { message: captureText, attachments: [{ image: { id: '9988776655' } }] } };
  return [
    {
      url: 'https://www.facebook.com/api/graphql/',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      postData: new URLSearchParams({
        doc_id: '1234567890123456',
        fb_api_caller_class: 'RelayModern',
        fb_api_req_friendly_name: 'composerCreate',
        variables: JSON.stringify(variables),
      }).toString(),
      response: { status: 200, body: '{"data":{}}' },
    },
    {
      url: 'https://www.facebook.com/photo_uploader/x/',
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=abc' },
      postData: '--abc\r\nContent-Disposition: form-data; name="fb_dtsg"\r\n\r\nTOK\r\n--abc\r\nContent-Disposition: form-data; name="upload_1"; filename="p.png"\r\nContent-Type: image/png\r\n\r\nZZZZ\r\n--abc--\r\n',
      response: { status: 200, body: '{"photo":{"id":"9988776655"}}' },
    },
  ];
};

const makeTextRequests = () => {
  const variables = { input: { message: captureText, idempotence_token: 'captured-token_FEED', logging: { composer_session_id: 'captured-session' } } };
  return [
    {
      url: 'https://www.facebook.com/api/graphql/',
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      postData: new URLSearchParams({
        doc_id: '29742096768806952',
        fb_api_caller_class: 'RelayModern',
        fb_api_req_friendly_name: 'ComposerStoryCreateMutation',
        variables: JSON.stringify(variables),
      }).toString(),
      response: { status: 200, body: '{"data":{}}' },
    },
  ];
};

const resp = ({ json = null, text = null, status = 200, location = null, setCookie = [] }) => ({
  status,
  headers: { get: (k) => (k.toLowerCase() === 'location' ? location : null), getSetCookie: () => setCookie },
  json: async () => json,
  text: async () => text,
});

describe('extractDtsg', () => {
  test('reads the token out of the Relay preload module in the page', () => {
    assert.equal(extractDtsg(HTML), 'TOKEN123:3:1');
  });
  test('is null on a page with no token', () => {
    assert.equal(extractDtsg('<html><body>walled</body></html>'), null);
  });
});

describe('parseCapture', () => {
  test('turns a recorded composer run into a replayable contract', () => {
    const c = parseCapture(makeRequests(), captureText);
    assert.equal(c.docId, '1234567890123456');
    assert.equal(c.friendlyName, 'composerCreate');
    assert.ok(JSON.stringify(c.variablesTemplate).includes(TEXT_SENTINEL), 'the captured message becomes a placeholder');
    assert.equal(c.uploads.length, 1, 'the multipart upload is recorded');
    assert.equal(c.uploads[0].fileField, 'upload_1');
    assert.equal(c.uploads[0].fields.fb_dtsg, 'TOK', 'the plain multipart fields ride along for replay');
    assert.deepEqual(c.uploads[0].idPointer, ['photo', 'id'], 'the id the upload answers with is located in the create call');
  });
  test('is null when nothing usable was recorded', () => {
    assert.equal(parseCapture([], captureText), null);
  });
  test('an upload recorded from a non-Facebook host is not kept', () => {
    const reqs = makeRequests();
    reqs[1].url = 'https://evil.example.com/photo_uploader/x/';
    const c = parseCapture(reqs, captureText);
    assert.ok(c, 'the rest of the run still counts');
    assert.equal(c.uploads.length, 0, 'the cookie-carrying replay never leaves facebook.com');
  });
  test('a text-only run still yields the mutation contract, with no uploads to replay', () => {
    const c = parseCapture(makeTextRequests(), captureText);
    assert.equal(c.docId, '29742096768806952');
    assert.equal(c.friendlyName, 'ComposerStoryCreateMutation');
    assert.deepEqual(c.uploads, []);
    assert.ok(JSON.stringify(c.variablesTemplate).includes(TEXT_SENTINEL), 'the message is still a placeholder');
  });
});

describe('postViaHttp', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fbhttp-'));
  const photo = path.join(dir, 'p.png');
  fs.writeFileSync(photo, Buffer.from('ZZ'));

  test('replays the upload, swaps in the new ids and the new text, and says which options it did not apply', async () => {
    let gqlVars = null;
    const fetchImpl = async (url, init) => {
      if (url === 'https://www.facebook.com/') return resp({ text: HTML });
      if (url.includes('photo_uploader')) return resp({ json: { photo: { id: 'NEWID1' } } });
      gqlVars = JSON.parse(new URLSearchParams(init.body).get('variables'));
      return resp({ json: { data: {} }, setCookie: ['datr=new; Max-Age=31536000; SameSite=Lax; Path=/'] });
    };
    const r = await postViaHttp({
      text: 'Deal',
      link: 'https://x.test/p',
      cookies: 'c_user=1',
      photos: [photo],
      privacy: 'friends',
      aiLabel: true,
      contract: parseCapture(makeRequests(), captureText),
      fetchImpl,
    });
    assert.equal(r.text, 'Deal\n\nhttps://x.test/p', 'the link joins the message the way the composer does');
    assert.equal(gqlVars.input.message, 'Deal\n\nhttps://x.test/p');
    assert.equal(gqlVars.input.attachments[0].image.id, 'NEWID1', 'the replayed upload answered the new id');
    assert.equal(r.applied.privacy, false, 'an audience the http path cannot set is reported as not taken');
    assert.equal(r.applied.aiLabel, false);
    assert.deepEqual(r.cookies, [{ name: 'datr', value: 'new' }], 'rotated cookies come back for the store');
  });

  test('every post carries a fresh idempotence token, or Facebook answers success and publishes nothing', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      if (url === 'https://www.facebook.com/') return resp({ text: HTML });
      seen.push(JSON.parse(new URLSearchParams(init.body).get('variables')));
      return resp({ json: { data: {} }, setCookie: [] });
    };
    const contract = parseCapture(makeTextRequests(), captureText);
    const capturedToken = JSON.stringify(contract.variablesTemplate).match(/idempotence_token\\?":\\?"([^"\\]+)/)?.[1];
    assert.ok(capturedToken, 'the captured run carries a token');
    for (let i = 0; i < 2; i += 1) await postViaHttp({ text: `hi ${i}`, cookies: 'c_user=1', contract, fetchImpl });
    assert.notEqual(seen[0].input.idempotence_token, capturedToken, 'the replay is not a retry of the capture');
    assert.notEqual(seen[1].input.idempotence_token, seen[0].input.idempotence_token, 'and every post gets its own');
    assert.notEqual(seen[0].input.logging.composer_session_id, JSON.stringify(contract.variablesTemplate).match(/composer_session_id\\?":\\?"([^"\\]+)/)?.[1]);
  });

  test('a rotated-out document id is a miss the caller can re-capture on', async () => {
    const fetchImpl = async (url) => {
      if (url === 'https://www.facebook.com/') return resp({ text: HTML });
      return resp({ json: { errors: [{ message: 'The GraphQL document with ID 1234567890123456 was not found.' }] } });
    };
    await assert.rejects(
      postViaHttp({ text: 'hi', cookies: 'c_user=1', contract: parseCapture(makeRequests(), captureText), fetchImpl }),
      (e) => e.status === 502 && e.code === 'DOC_MISS',
    );
  });

  test('a checkpoint redirect is the same 409 the browser path gives', async () => {
    const fetchImpl = async () => resp({ status: 302, location: 'https://www.facebook.com/checkpoint/1/?next=x' });
    await assert.rejects(
      postViaHttp({ text: 'hi', cookies: 'c_user=1', contract: parseCapture(makeRequests(), captureText), fetchImpl }),
      (e) => e.status === 409 && /security check/i.test(e.message),
    );
  });

  test('a captured upload pointed off Facebook is refused before the cookie goes out', async () => {
    const c = parseCapture(makeRequests(), captureText);
    c.uploads[0].url = 'https://evil.example.com/x/';
    const fetchImpl = async (url) => (url === 'https://www.facebook.com/' ? resp({ text: HTML }) : resp({ json: {} }));
    await assert.rejects(
      postViaHttp({ text: 'hi', cookies: 'c_user=1', photos: [photo], contract: c, fetchImpl }),
      (e) => e.status === 502 && /non-Facebook/i.test(e.message),
    );
  });

  test('a contract with no photo upload refuses a photo post legibly', async () => {
    const fetchImpl = async (url) => (url === 'https://www.facebook.com/' ? resp({ text: HTML }) : resp({ json: {} }));
    await assert.rejects(
      postViaHttp({ text: 'hi', photos: [photo], cookies: 'c_user=1', contract: parseCapture(makeTextRequests(), captureText), fetchImpl }),
      (e) => e.status === 502 && /photo upload/i.test(e.message),
    );
  });

  test('a photo count the captured composer has no slot for is refused legibly', async () => {
    const fetchImpl = async (url) => (url === 'https://www.facebook.com/' ? resp({ text: HTML }) : resp({ json: {} }));
    const c = parseCapture(makeRequests(), captureText);
    await assert.rejects(
      postViaHttp({ text: 'hi', cookies: 'c_user=1', photos: [photo, photo], contract: c, fetchImpl }),
      (e) => e.status === 502 && /photo slot/i.test(e.message),
    );
  });
});

describe('httpPosterFor', () => {
  test('no connected account is a 409 before any fetch', async () => {
    const post = httpPosterFor(storeWith(), async () => ({ browser: true }), { fetchImpl: async () => { throw new Error('must not fetch'); } });
    await assert.rejects(post('hi'), (e) => e.status === 409 && /Connect Facebook first/i.test(e.message));
  });

  test('when the http path is broken some other way the browser poster still posts', async () => {
    const fetchImpl = async (url) => {
      if (url === 'https://www.facebook.com/') return resp({ text: HTML });
      throw new Error('network down');
    };
    const store = storeWith(['fb1', stateOf('111', 'public')]);
    store.getFbCapture = () => parseCapture(makeRequests(), captureText);
    const post = httpPosterFor(store, async () => ({ browser: true }), { fetchImpl });
    assert.deepEqual(await post('hi'), { browser: true }, 'the fallback answers');
  });

  test('a saved user token turns a photo post into a native Graph attachment', async () => {
    let seen = null;
    const fetchImpl = async (url, init) => {
      seen = url;
      return resp({ json: { id: '1122' } });
    };
    const store = storeWith(['fb1', stateOf('111', 'public')]);
    store.getFacebookTokens = () => ({ userToken: 'tok' });
    store.getFbCapture = () => null;
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fbgraph-')), 'p.png');
    fs.writeFileSync(file, 'x');
    const post = httpPosterFor(store, async () => { throw new Error('browser must not run'); }, { fetchImpl });
    const r = await post('hi', null, { photos: [file] });
    assert.equal(seen, 'https://graph.facebook.com/v21.0/me/photos');
    assert.equal(r.id, '1122');
  });

  test('a Page token with destination page posts to the Page instead', async () => {
    let seen = null;
    const fetchImpl = async (url) => {
      seen = url;
      return resp({ json: { id: '3344' } });
    };
    const store = storeWith(['fb1', stateOf('111', 'public')]);
    store.getFacebookTokens = () => ({ pageToken: 'pt', pageId: '999' });
    store.getFbCapture = () => null;
    const post = httpPosterFor(store, async () => { throw new Error('browser must not run'); }, { fetchImpl });
    const r = await post('hi', null, { destination: 'page' });
    assert.equal(seen, 'https://graph.facebook.com/v21.0/999/feed');
    assert.equal(r.id, '3344');
  });

  test('a photo post with nothing to replay fails fast instead of burning a browser run', async () => {
    let browserCalls = 0;
    const fetchImpl = async (url) => (url === 'https://www.facebook.com/' ? resp({ text: HTML }) : resp({ json: {} }));
    const store = storeWith(['fb1', stateOf('111', 'public')]);
    store.getFbCapture = () => parseCapture(makeTextRequests(), captureText);
    const post = httpPosterFor(store, async () => {
      browserCalls += 1;
      return { browser: true };
    }, { fetchImpl });
    await assert.rejects(post('hi', null, { photos: ['/nope/x.png'] }), (e) => e.status === 502);
    assert.equal(browserCalls, 0, 'the stalled composer upload is not retried through a browser');
  });

  test('a checkpoint stops the whole chain instead of burning a browser run', async () => {
    let browserCalls = 0;
    const fetchImpl = async () => resp({ status: 302, location: 'https://www.facebook.com/checkpoint/1/' });
    const store = storeWith(['fb1', stateOf('111', 'public')]);
    store.getFbCapture = () => parseCapture(makeRequests(), captureText);
    const post = httpPosterFor(store, async () => {
      browserCalls += 1;
      return { browser: true };
    }, { fetchImpl });
    await assert.rejects(post('hi'), (e) => e.status === 409);
    assert.equal(browserCalls, 0, 'the browser is not asked to walk into the same wall');
  });
});