/**
 * Routes that read on one account and post with another ("copy to another account").
 * Nothing here can be forwarded in the Telegram sense (message ids belong to the account that received them), so the
 * posting account re-sends the text and re-uploads media that the reading account downloaded.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Api, errors } from 'telegram';
import { CustomFile } from 'telegram/client/uploads.js';
import { pickThumb } from '../src/forwarder.js';
import { makeTwoAccountStack, waitFor } from './helpers.js';

const BOT = { id: '7136677258', title: 'testbot' };
const AFFILIATE = { id: '8204685054', title: 'AFFILIATE BOT' };
const CHANNEL = { id: '-1001234567890', title: 'Deals' };

// A reads, B posts
const crossRule = (t, extra = {}) => t.store.addRule({ accountId: t.A.id, destAccountId: t.B.id, sources: [BOT], destinations: [AFFILIATE], mode: 'forward', ...extra });
const quick = { managerOpts: { forwarderOpts: { albumWaitMs: 15 } } };
const activityOf = (t) => t.activity.list().map((a) => ({ kind: a.kind, accountId: a.accountId, postedBy: a.postedBy, error: a.error }));

const photo = { className: 'MessageMediaPhoto', photo: { className: 'Photo' } };
const doc = (extra = {}, attributes = []) => ({ className: 'MessageMediaDocument', document: { className: 'Document', mimeType: 'application/pdf', size: 1234, attributes, ...extra } });

test('a rule can name another account to post with; it is then always a copy', async () => {
  const t = await makeTwoAccountStack();
  const rule = crossRule(t);
  assert.equal(rule.destAccountId, t.B.id);
  assert.equal(rule.mode, 'copy', '"forward" cannot cross accounts: the original message only exists for the account that got it');
  assert.equal(t.store.addRule({ accountId: t.A.id, destAccountId: t.A.id, sources: [BOT], destinations: [AFFILIATE] }).destAccountId, null, 'same account = an ordinary route');
});

test('text is read by A and posted by B, with its formatting; A sends nothing', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  const rule = crossRule(t);
  const entities = [new Api.MessageEntityBold({ offset: 0, length: 4 })];

  await t.hear('A', BOT.id, 'Deal: 50% off', { entities });
  await waitFor(() => t.texts.B.length === 1);

  assert.equal(t.texts.B[0].to, AFFILIATE.id);
  assert.equal(t.texts.B[0].message, 'Deal: 50% off');
  assert.equal(t.texts.B[0].formattingEntities, entities, 'bold, links… survive');
  assert.equal(t.sent.A.length + t.sent.B.length, 0, 'nothing is forwarded: ids from A mean nothing to B');
  assert.equal(t.texts.A.length, 0);

  await waitFor(() => t.manager.ruleStats(rule.id, t.A.id).forwarded === 1);
  assert.deepEqual(activityOf(t), [{ kind: 'sent', accountId: t.A.id, postedBy: t.B.id, error: undefined }], 'the route belongs to A; the feed says B posted it');
  assert.equal(t.manager.antibanStatus(t.B.id).sentDay, 1, 'B\'s anti-ban limits pace the sends');
  assert.equal(t.manager.antibanStatus(t.A.id).sentDay, 0);
});

test('Amazon links are converted on the way between two accounts, and the formatting stays real Telegram entities', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  t.store.setAmazon({ tag: 'mytag-21' });
  crossRule(t, { convertAmazon: true });
  const link = 'https://www.amazon.in/dp/B0DQPPZ1T7?ref=sr_1_1&utm_source=telegram&th=1';
  const fresh = 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=mytag-21';
  const text = `Deal ${link} now`;
  const entities = [new Api.MessageEntityBold({ offset: 0, length: 4 }), new Api.MessageEntityItalic({ offset: text.indexOf('now'), length: 3 }), new Api.MessageEntityTextUrl({ offset: 0, length: 4, url: link })];

  await t.hear('A', BOT.id, text, { entities });
  await waitFor(() => t.texts.B.length === 1);

  const sent = t.texts.B[0];
  assert.equal(sent.message, `Deal ${fresh} now`);
  const [bold, italic, hidden] = sent.formattingEntities;
  assert.ok(bold instanceof Api.MessageEntityBold && italic instanceof Api.MessageEntityItalic && hidden instanceof Api.MessageEntityTextUrl, 'still GramJS entities');
  assert.equal(sent.message.slice(italic.offset, italic.offset + italic.length), 'now', 'moved with the text');
  assert.equal(hidden.url, fresh);
  assert.equal(entities[2].url, link, 'the message that came in is untouched');
  assert.doesNotThrow(() => sent.formattingEntities.forEach((e) => e.getBytes()), 'they can still be sent to Telegram');
});

test('a route that posts with another account sends the short link that was made for it', async () => {
  const asked = [];
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] }, managerOpts: { shortLink: async (url) => (asked.push(url), 'https://amzn.to/abc123') } });
  t.store.setAmazon({ tag: 'mytag-21' });
  crossRule(t, { convertAmazon: true, linkStyle: 'short' });

  await t.hear('A', BOT.id, 'Deal https://www.amazon.in/dp/B0DQPPZ1T7?ref=x');
  await waitFor(() => t.texts.B.length === 1);

  assert.equal(t.texts.B[0].message, 'Deal https://amzn.to/abc123');
  assert.deepEqual(asked, ['https://www.amazon.in/dp/B0DQPPZ1T7?tag=mytag-21'], 'Amazon is asked about the link with your tag on it');
});

test('a photo is downloaded by the reading account and uploaded by the posting one, caption kept', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  const entities = [new Api.MessageEntityItalic({ offset: 0, length: 2 })];
  await t.hear('A', BOT.id, 'My caption', { media: photo, entities });
  await waitFor(() => t.files.B.length === 1);

  assert.equal(t.downloads.A.length, 1, 'A downloads it');
  assert.equal(t.downloads.B.length, 0);
  const sent = t.files.B[0];
  assert.ok(sent.file instanceof CustomFile);
  assert.equal(sent.file.name, 'photo.jpg');
  assert.equal(sent.file.buffer.toString(), `bytes-of-${t.downloads.A[0]}`);
  assert.equal(sent.caption, 'My caption');
  assert.equal(sent.formattingEntities, entities);
  assert.equal(sent.forceDocument, false, 'stays a photo');
});

test('a document keeps its name and attributes; voice notes stay voice notes', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  t.store.setAntiban({ enabled: false }); // two sends in a row: don't wait for the pacing
  crossRule(t);
  const fname = { className: 'DocumentAttributeFilename', fileName: 'catalogue.pdf' };
  await t.hear('A', BOT.id, '', { media: doc({}, [fname]) });
  await waitFor(() => t.files.B.length === 1);
  assert.equal(t.files.B[0].file.name, 'catalogue.pdf');
  assert.deepEqual(t.files.B[0].attributes, [fname]);
  assert.equal(t.files.B[0].forceDocument, true);
  assert.equal(t.files.B[0].voiceNote, false);

  const voice = { className: 'DocumentAttributeAudio', voice: true, duration: 4 };
  await t.hear('A', BOT.id, '', { media: doc({ mimeType: 'audio/ogg' }, [voice]) });
  await waitFor(() => t.files.B.length === 2);
  assert.equal(t.files.B[1].voiceNote, true);
  assert.equal(t.files.B[1].file.name, 'voice.ogg');
});

// What Telegram plays (a video, a GIF, a round video, a voice note, music) must not be uploaded "as a file", or the copy
// turns into a plain attachment with no player and no duration.
const video = { className: 'DocumentAttributeVideo', duration: 36, w: 720, h: 1280, supportsStreaming: true };
const size = (type, w, h, bytes = 9000) => ({ className: 'PhotoSize', type, w, h, size: bytes });
const stripped = { className: 'PhotoStrippedSize', type: 'i', bytes: Buffer.from('tiny') };

test('a video is copied as a playable video: its length, size, caption and preview picture come along', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  const caption = 'Tenom Heavy Duty Garlic Press, Rustproof Garlic Crusher & Mincer (Matte Silver)';
  const thumbs = [stripped, size('m', 180, 320), size('x', 450, 800, 60_000)]; // the 800px one is too big for Telegram to accept as a thumbnail
  await t.hear('A', BOT.id, caption, { media: doc({ mimeType: 'video/mp4', thumbs }, [video]) });
  await waitFor(() => t.files.B.length === 1);

  const sent = t.files.B[0];
  assert.equal(sent.forceDocument, false, 'not sent as a file — it must stay a video');
  assert.deepEqual(sent.attributes, [video], 'duration, size and streaming flag are the original ones');
  assert.equal(sent.caption, caption);
  assert.equal(sent.file.name, 'file.mp4', 'a plain .mp4 name, so Telegram sees a video');
  assert.equal(t.downloads.A.length, 1, 'the video itself is downloaded once');
  assert.equal(t.thumbs.A.length, 1);
  assert.equal(t.thumbs.A[0].size.type, 'm', 'the largest preview Telegram accepts');
  assert.ok(Buffer.isBuffer(sent.thumb));
  assert.equal(sent.thumb.toString(), `thumb-of-${t.thumbs.A[0].id}`);
  assert.equal(sent.thumb.name, 'thumb.jpg', 'GramJS takes the upload name from the buffer');
  assert.equal(t.thumbs.B.length + t.downloads.B.length, 0, 'the posting account downloads nothing');
});

test('GIFs, round videos, voice notes and music stay playable; real files are still sent as files', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  t.store.setAntiban({ enabled: false });
  crossRule(t);
  const kinds = [
    ['video', 'video/mp4', [video], false],
    ['gif', 'video/mp4', [{ className: 'DocumentAttributeVideo', duration: 3, w: 320, h: 240 }, { className: 'DocumentAttributeAnimated' }], false],
    ['round video', 'video/mp4', [{ className: 'DocumentAttributeVideo', duration: 5, w: 240, h: 240, roundMessage: true }], false],
    ['voice note', 'audio/ogg', [{ className: 'DocumentAttributeAudio', voice: true, duration: 4 }], false],
    ['music', 'audio/mpeg', [{ className: 'DocumentAttributeAudio', duration: 200, title: 'Song' }], false],
    ['pdf', 'application/pdf', [{ className: 'DocumentAttributeFilename', fileName: 'catalogue.pdf' }], true],
    ['zip', 'application/zip', [], true],
    ['sticker', 'image/webp', [{ className: 'DocumentAttributeSticker', alt: '🙂' }], true],
  ];
  let n = 0;
  for (const [label, mimeType, attributes, asFile] of kinds) {
    n += 1;
    await t.hear('A', BOT.id, '', { media: doc({ mimeType }, attributes) });
    await waitFor(() => t.files.B.length === n);
    assert.equal(t.files.B[n - 1].forceDocument, asFile, `${label}: ${asFile ? 'a file' : 'playable'}`);
  }
  assert.equal(t.files.B[2].videoNote, true);
  assert.equal(t.files.B[3].voiceNote, true);
  assert.equal(t.files.B[1].thumb, undefined, 'no preview picture to carry → none sent');
});

test('a preview picture that cannot be fetched never stops the video from being copied', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  t.store.setAntiban({ enabled: false });
  crossRule(t);
  t.behave.thumb = () => { throw new Error('thumbnail download failed'); };
  await t.hear('A', BOT.id, 'clip', { media: doc({ mimeType: 'video/mp4', thumbs: [size('m', 180, 320)] }, [video]) });
  await waitFor(() => t.files.B.length === 1);
  assert.equal(t.files.B[0].thumb, undefined);
  assert.equal(t.files.B[0].forceDocument, false);

  t.behave.thumb = () => Buffer.alloc(0); // empty answer: same thing
  await t.hear('A', BOT.id, 'clip 2', { media: doc({ mimeType: 'video/mp4', thumbs: [size('m', 180, 320)] }, [video]) });
  await waitFor(() => t.files.B.length === 2);
  assert.equal(t.files.B[1].thumb, undefined);
  assert.deepEqual(activityOf(t).map((a) => a.kind), ['sent', 'sent'], 'both copies went out');
});

test('no preview picture is requested when the video has none Telegram would accept', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  await t.hear('A', BOT.id, '', { media: doc({ mimeType: 'video/mp4', thumbs: [stripped, size('x', 450, 800), size('w', 900, 1600, 400_000)] }, [video]) });
  await waitFor(() => t.files.B.length === 1);
  assert.equal(t.thumbs.A.length, 0);
  assert.equal(t.files.B[0].thumb, undefined);
  assert.equal(t.files.B[0].forceDocument, false);
});

test('an album of videos stays videos; an album of plain files is sent as files', async () => {
  const t = await makeTwoAccountStack({ ...quick, dialogs: { B: [AFFILIATE] } });
  t.store.setAntiban({ enabled: false });
  crossRule(t);
  const clip = () => doc({ mimeType: 'video/mp4', thumbs: [size('m', 180, 320)] }, [video]);
  await t.hear('A', BOT.id, 'Two clips', { media: clip(), groupedId: 21n });
  await t.hear('A', BOT.id, '', { media: clip(), groupedId: 21n });
  await waitFor(() => t.files.B.length === 1);
  assert.equal(t.files.B[0].file.length, 2);
  assert.equal(t.files.B[0].forceDocument, false, 'videos in an album stay videos');
  assert.equal(t.files.B[0].thumb, undefined, 'one picture cannot stand for two videos');

  const pdf = () => doc({}, [{ className: 'DocumentAttributeFilename', fileName: 'a.pdf' }]);
  await t.hear('A', BOT.id, '', { media: pdf(), groupedId: 22n });
  await t.hear('A', BOT.id, '', { media: pdf(), groupedId: 22n });
  await waitFor(() => t.files.B.length === 2);
  assert.equal(t.files.B[1].forceDocument, true);

  await t.hear('A', BOT.id, '', { media: photo, groupedId: 23n });
  await t.hear('A', BOT.id, '', { media: clip(), groupedId: 23n });
  await waitFor(() => t.files.B.length === 3);
  assert.equal(t.files.B[2].forceDocument, false, 'photos and videos together');
});

test('pickThumb takes the largest small JPEG preview and ignores the rest', () => {
  assert.equal(pickThumb(undefined), null);
  assert.equal(pickThumb([]), null);
  assert.equal(pickThumb([stripped]), null, 'a stripped preview is a blurry stub, not a thumbnail');
  assert.equal(pickThumb([size('s', 90, 160), size('m', 180, 320), size('x', 450, 800)]).type, 'm');
  assert.equal(pickThumb([size('m', 320, 180), size('s', 160, 90)]).type, 'm');
  assert.equal(pickThumb([size('m', 180, 320, 900_000)]), null, 'over 200 KB');
  assert.equal(pickThumb([{ className: 'VideoSize', type: 'v', w: 200, h: 200, size: 5000 }]), null, 'an animated preview is not a JPEG');
});

test('an album stays an album: every file downloaded, one upload with all captions', async () => {
  const t = await makeTwoAccountStack({ ...quick, dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  await t.hear('A', BOT.id, 'First *<b>', { media: photo, groupedId: 9n, entities: [new Api.MessageEntityBold({ offset: 0, length: 5 })] });
  await t.hear('A', BOT.id, '', { media: photo, groupedId: 9n });
  await waitFor(() => t.files.B.length === 1);

  assert.equal(t.downloads.A.length, 2);
  assert.equal(t.files.B[0].file.length, 2, 'both photos in one upload');
  const { parseMode, caption } = t.files.B[0];
  const first = parseMode.parse(caption[0]);
  assert.equal(first[0], 'First *<b>', 'text with < * & goes out exactly as written');
  assert.equal(first[1][0].className, 'MessageEntityBold', 'and so does its bold');
  assert.deepEqual(parseMode.parse(caption[1]), ['', []]);
});

test('one message to two chats is downloaded once', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE, CHANNEL] } });
  t.store.setAntiban({ enabled: false });
  crossRule(t, { destinations: [AFFILIATE, CHANNEL] });
  await t.hear('A', BOT.id, 'x', { media: photo });
  await waitFor(() => t.files.B.length === 2);
  assert.equal(t.downloads.A.length, 1, 'the second chat reuses the file already fetched');
  assert.deepEqual(t.files.B.map((f) => f.to).sort(), [AFFILIATE.id, CHANNEL.id].sort());
});

test('what cannot be copied is reported, with the reason, and nothing is sent', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  t.store.setAntiban({ enabled: false });
  const rule = crossRule(t);
  await t.hear('A', BOT.id, '', { media: { className: 'MessageMediaPoll' } });
  await waitFor(() => t.activity.list().length === 1);
  const [a] = t.activity.list();
  assert.equal(a.kind, 'failed');
  assert.match(a.error, /Copying poll messages to another account isn't possible/);
  assert.equal(t.manager.ruleStats(rule.id, t.A.id).failed, 1);
  assert.equal(t.texts.B.length + t.files.B.length + t.downloads.A.length, 0);

  await t.hear('A', BOT.id, '');  // no text, no media (service message)
  await waitFor(() => t.activity.list().length === 2);
  assert.match(t.activity.list()[0].error, /no text or media/);
});

test('files over the size limit are refused before anything is downloaded', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] }, env: { CROSS_ACCOUNT_MAX_MB: '1' } });
  t.store.setAntiban({ enabled: false });
  crossRule(t);
  await t.hear('A', BOT.id, '', { media: doc({ size: 5 * 1024 * 1024 }) });
  await waitFor(() => t.activity.list().length === 1);
  assert.match(t.activity.list()[0].error, /This file is 5 MB, over the 1 MB limit/);
  assert.equal(t.downloads.A.length, 0);

  // …and a download that turns out bigger than announced is stopped too
  t.behave.download = () => Buffer.alloc(2 * 1024 * 1024);
  await t.hear('A', BOT.id, '', { media: photo });
  await waitFor(() => t.activity.list().length === 2);
  assert.match(t.activity.list()[0].error, /add up to more than the 1 MB limit/);
});

test('if the posting account is not connected, the message fails with a clear reason', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  await t.manager.stopAccount(t.B.id);
  await t.hear('A', BOT.id, 'hello');
  await waitFor(() => t.activity.list().length === 1);
  assert.match(t.activity.list()[0].error, /Coders isn't connected right now/);
});

test('a rate limit while A downloads slows A, not B, and the copy is retried', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  let first = true;
  t.behave.download = (msg) => {
    if (first) { first = false; throw new errors.FloodWaitError({ capture: 1 }); }
    return Buffer.from('ok');
  };
  await t.hear('A', BOT.id, 'x', { media: photo });
  await waitFor(() => t.activity.list().some((a) => a.kind === 'held'));
  assert.ok(t.manager.antibanStatus(t.A.id).cooldownUntil, 'the account that was asked too much pauses');
  assert.ok(!t.manager.antibanStatus(t.B.id).cooldownUntil, 'the posting account is not punished for it');
  assert.match(t.activity.list().find((a) => a.kind === 'held').error, /receiving account to wait 1s/);
  await t.manager.stopAll();
});

test('a post made by the copy is not picked up again if its own account reads that chat', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  // B also has a route reading a chat it does not post into
  t.store.addRule({ accountId: t.B.id, sources: [{ id: '5555', title: 'elsewhere' }], destinations: [CHANNEL], mode: 'copy' });
  crossRule(t);
  await t.hear('A', BOT.id, 'hello');
  await waitFor(() => t.activity.list().length === 1); // the send has finished and been recorded
  const events = () => t.manager.listAccounts().find((a) => a.id === t.B.id).listening.events;
  assert.equal(events(), 0);
  await t.hear('B', AFFILIATE.id, 'hello', { id: 7001, out: true }); // the id sendMessage returned
  assert.equal(events(), 0, 'B recognises its own post');
});

test('B\'s own post is not reported as news even when Telegram announces it before the send call returns', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  crossRule(t);
  let echoed;
  t.clientOf('B').sendMessage = async (peer, opts) => {
    t.texts.B.push({ to: peer.peer, ...opts });
    echoed = t.hear('B', AFFILIATE.id, opts.message, { id: 7777, out: true }); // the update lands first…
    await echoed;
    return { id: 7777 }; // …and only then does the call return
  };
  await t.hear('A', BOT.id, 'hello');
  await waitFor(() => t.activity.list().length === 1);
  const l = t.manager.listAccounts().find((a) => a.id === t.B.id).listening;
  assert.equal(l.events, 0, 'it would otherwise show "Last message … from AFFILIATE BOT, which no route watches"');
  assert.deepEqual(l.strangers, []);

  // while a message from someone else in that chat is still news
  await t.hear('B', AFFILIATE.id, 'a reply', { out: false });
  assert.equal(t.manager.listAccounts().find((a) => a.id === t.B.id).listening.events, 1);
});

test('removing the posting account removes the routes that depended on it', async () => {
  const t = await makeTwoAccountStack();
  const rule = crossRule(t);
  const own = t.store.addRule({ accountId: t.A.id, sources: [BOT], destinations: [CHANNEL] });
  await t.manager.removeAccount(t.B.id);
  assert.equal(t.store.getRule(rule.id), null, 'it could never post again');
  assert.ok(t.store.getRule(own.id), 'routes that never used it stay');
});

test('moving the reader of a cross-account route: the destination is checked against whoever posts', async () => {
  const t = await makeTwoAccountStack({ third: true, dialogs: { A: [BOT], B: [AFFILIATE], C: [BOT] } });
  const rule = crossRule(t); // reads on A (sees testbot), posts with B (sees AFFILIATE BOT)

  // C can see the source, and B keeps posting, so C needs nothing else
  const moved = await t.manager.moveRule(rule.id, t.C.id);
  assert.equal(moved.accountId, t.C.id);
  assert.equal(moved.destAccountId, t.B.id, 'B still posts');

  // moving the reader onto the posting account makes it an ordinary single-account route: B must see both chats
  await assert.rejects(() => t.manager.moveRule(rule.id, t.B.id), /Coders can't see testbot/);
});

test('moving a cross-account route onto its posting account turns it into an ordinary route', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [BOT, AFFILIATE] } });
  const rule = crossRule(t);
  const moved = await t.manager.moveRule(rule.id, t.B.id);
  assert.equal(moved.accountId, t.B.id);
  assert.equal(moved.destAccountId, null);
});

test('a copy still waiting at the posting account is dropped when the route stops posting with it', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [AFFILIATE] } });
  t.store.setAntiban({ enabled: false });
  const rule = crossRule(t);
  let release;
  const gate = new Promise((r) => (release = r));
  const original = t.clientOf('B').sendMessage;
  let first = true;
  t.clientOf('B').sendMessage = async (peer, opts) => {
    if (first) { first = false; await gate; } // the first copy is in flight and holds B's queue
    return original(peer, opts);
  };
  await t.hear('A', BOT.id, 'one');
  await t.hear('A', BOT.id, 'two'); // waits in B's queue
  await waitFor(() => t.manager.antibanStatus(t.B.id).queued === 1);

  t.store.updateRule(rule.id, { destAccountId: '' }); // B no longer posts for this route
  release();
  await waitFor(() => t.texts.B.length === 1);
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(t.texts.B.map((x) => x.message), ['one'], 'only the one that was already on its way');
  assert.equal(t.manager.antibanStatus(t.B.id).queued, 0);
});

test('keepPosting move: the reader switches to the account the bot really talks to; the account that posts stays', async () => {
  // the route was made on A (which can post to AFFILIATE BOT), but testbot only ever writes to B
  const t = await makeTwoAccountStack({ dialogs: { A: [AFFILIATE], B: [BOT] } });
  const rule = t.store.addRule({ accountId: t.A.id, sources: [BOT], destinations: [AFFILIATE], mode: 'copy' });
  await t.hear('B', BOT.id, 'first message');
  assert.equal(t.manager.ruleHint(rule)?.accountId, t.B.id, 'the warning points at B');
  assert.equal(t.texts.A.length + t.texts.B.length + t.sent.A.length, 0, 'and nothing happens: A never hears it');

  const moved = await t.manager.moveRule(rule.id, t.B.id, { keepPosting: true });
  assert.equal(moved.accountId, t.B.id, 'B reads…');
  assert.equal(moved.destAccountId, t.A.id, '…and A keeps posting');
  assert.equal(moved.mode, 'copy');

  await t.hear('B', BOT.id, 'second message');
  await waitFor(() => t.texts.A.length === 1);
  assert.equal(t.texts.A[0].message, 'second message');
  assert.equal(t.texts.A[0].to, AFFILIATE.id, 'posted by A, into A\'s chat with the bot');
  assert.equal(t.texts.B.length, 0);
  assert.equal(t.manager.ruleHint(t.store.getRule(rule.id)), null, 'the warning is gone');
});

test('keepPosting move is refused, with the reason, if the new reader cannot see the source; nothing changes', async () => {
  const t = await makeTwoAccountStack({ dialogs: { A: [AFFILIATE], B: [] } });
  const rule = t.store.addRule({ accountId: t.A.id, sources: [BOT], destinations: [AFFILIATE], mode: 'copy' });
  await assert.rejects(() => t.manager.moveRule(rule.id, t.B.id, { keepPosting: true }), /Coders can't see testbot/);
  assert.equal(t.store.getRule(rule.id).accountId, t.A.id);
  assert.equal(t.store.getRule(rule.id).destAccountId ?? null, null);
});

test('keepPosting onto the account that already posts makes it an ordinary route there', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [BOT, AFFILIATE] } });
  const rule = crossRule(t); // reads on A, posts with B
  const moved = await t.manager.moveRule(rule.id, t.B.id, { keepPosting: true });
  assert.equal(moved.accountId, t.B.id);
  assert.equal(moved.destAccountId, null, 'reader and poster are the same account now');
});
