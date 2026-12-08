import fs from 'node:fs';
import path from 'node:path';
import { composePostText } from './facebook.js';
import { HttpError } from './errors.js';

/**
 * Native posting through the Graph API with an account's own token — the route that works from a datacenter address
 * because it never touches the composer's photo upload, which answers empty from here in every client. Profile photos
 * go to /me/photos, Page photos to /{page}/photos; text and link posts to the matching /feed.
 */

const GRAPH = 'https://graph.facebook.com/v21.0';
const PRIVACY_TO_GRAPH = { public: 'EVERYONE', everyone: 'EVERYONE', friends: 'FRIENDS', 'only-me': 'ONLY_ME' };

const mimeFor = (file) => {
  const ext = path.extname(file).toLowerCase();
  return ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.mp4' ? 'video/mp4' : 'image/jpeg';
};

/** A Graph error in the plain words the dashboard shows: a dead token is its own case, everything else rides along. */
function graphError(error, status) {
  const msg = String(error?.message ?? 'Facebook refused the post.');
  if (error?.code === 190 || error?.code === 102)
    return new HttpError(409, `Facebook no longer accepts the saved token (${msg}). Add a fresh one on the Social tab.`);
  return new HttpError(status >= 400 && status < 500 ? 422 : 502, `Facebook answered: ${msg}`);
}

/** Post natively: photos as real attachments, text and links as feed posts, on the profile or on a Page. */
export async function postViaGraph({ token, destination = 'profile', pageId = null, text, link = null, photos = [], privacy = null, aiLabel = null, fetchImpl = fetch }) {
  if (!token || typeof token !== 'string') throw new HttpError(409, 'This account has no Facebook token saved yet — add one on the Social tab, or leave photos off.');
  const body = composePostText(text, link);
  if (!body) throw new HttpError(422, 'This message has nothing to post to Facebook.');
  const page = destination === 'page' ? String(pageId ?? '') : '';
  if (destination === 'page' && !page) throw new HttpError(409, 'Choose which Page to post to before posting there.');
  const target = destination === 'page' ? page : 'me';
  const graphPrivacy = privacy ? PRIVACY_TO_GRAPH[privacy] ?? null : null;

  if (photos.length) {
    const fd = new FormData();
    fd.append('access_token', token);
    if (graphPrivacy) fd.append('privacy', JSON.stringify({ value: graphPrivacy }));
    fd.append('caption', body);
    photos.forEach((file, i) => fd.append(photos.length === 1 ? 'source' : `source[${i}]`, new Blob([fs.readFileSync(file)], { type: mimeFor(file) }), path.basename(file)));
    const r = await fetchImpl(`${GRAPH}/${target}/photos`, { method: 'POST', body: fd });
    let answer = null;
    try {
      answer = await r.json();
    } catch {
      answer = null;
    }
    if (answer?.error) throw graphError(answer.error, r.status);
    if (!answer) throw new HttpError(502, `Facebook answered the photo with nothing (HTTP ${r.status}).`);
    const ids = Array.isArray(answer.id) ? answer.id : answer.id ? [answer.id] : (answer.posts ?? []).map((p) => p.id).filter(Boolean);
    if (!ids.length) throw new HttpError(502, `Facebook took the photo but named no post in its answer: ${JSON.stringify(answer).slice(0, 200)}`);
    return { id: ids[0], url: ids.map((id) => `https://www.facebook.com/${id}`).join(', '), text: body, applied: { privacy: privacy ? true : null, aiLabel: aiLabel === true ? false : null }, cookies: [] };
  }

  const form = new URLSearchParams({ access_token: token, message: body });
  if (graphPrivacy) form.set('privacy', JSON.stringify({ value: graphPrivacy }));
  if (link) form.set('link', link);
  const r = await fetchImpl(`${GRAPH}/${target}/feed`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  let answer = null;
  try {
    answer = await r.json();
  } catch {
    answer = null;
  }
  if (answer?.error) throw graphError(answer.error, r.status);
  if (!answer?.id) throw new HttpError(502, `Facebook answered the post with nothing (HTTP ${r.status}).`);
  return { id: answer.id, url: `https://www.facebook.com/${answer.id}`, text: body, applied: { privacy: privacy ? true : null, aiLabel: aiLabel === true ? false : null }, cookies: [] };
}