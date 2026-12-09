import { TEXT_SENTINEL } from './fbHttp.js';

/**
 * The composer contract without a browser: scrape it.
 *
 * The captured contract is only { docId, variablesTemplate, uploads } — the document id of the composer's
 * GraphQL mutation plus the variable shape its wire call carries. Both halves exist in plain text on
 * Facebook's side: the mutation's document id sits in one of the JS chunks the home page loads, and the
 * variable shape is the composer's own input contract. This module fetches those chunks with the saved
 * cookie jar, pulls the id out, and hands back a template shaped the way the composer sends it — enough
 * for postViaHttp to replay a text post with nothing but fetch.
 *
 * It is a scrape, not a capture: Facebook reshapes its composer now and then, and a scrape can fall behind
 * a capture. So the caller caches whatever works, and when Facebook's answer stops matching, the error it
 * returns is carried back verbatim instead of being swallowed — the next screenshot is the diagnosis.
 */

/** The mutation the desktop composer posts a status update with. */
const MUTATION = 'ComposerStoryCreateMutation';

/** JS chunk URLs the home page references, absolute and de-duplicated. */
function chunkUrls(html) {
  const out = [];
  const seen = new Set();
  for (const m of String(html ?? '').matchAll(/(?:src|href)="(\/rsrc\.php\/[^"]+?\.js[^"]*)"/g)) {
    const url = `https://www.facebook.com${m[1]}`;
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

/** The document id of the composer mutation from a chunk's text, or null. */
function docIdIn(chunk) {
  const at = chunk.indexOf(MUTATION);
  if (at < 0) return null;
  const window = chunk.slice(Math.max(0, at - 800), at + 800);
  const direct = window.match(/doc_id["']?\s*[:=]\s*["']?(\d{8,20})/);
  if (direct) return direct[1];
  const near = window.match(/["'](\d{12,20})["']\s*,\s*["']name["']\s*:\s*["'][A-Za-z]+["']/);
  return near ? near[1] : null;
}

/** The login's own user id out of a cookie header (the c_user cookie is the actor). */
function actorFromCookieHeader(cookieHeader) {
  const m = /(?:^|;\s*)c_user=(\d+)/.exec(String(cookieHeader ?? ''));
  return m ? m[1] : null;
}

/**
 * The composer's variable shape for a text post, with the body slot marked by the same sentinel the
 * captured templates carry so postViaHttp drops the post text into exactly the right place. Facebook's
 * own field names, in the shape the composer sends; a reshaped composer shows up as a validation error
 * from graphqlapi, which the caller surfaces rather than hides.
 */
export function scrapedVariablesTemplate(actorId) {
  return {
    top_level_post_id: null,
    [MUTATION]: {
      data: {
        disable_coordination_check: false,
        feedback_source: 'WEB',
        idempotent_completion: true,
        logger_id: `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        source: 'WEB',
        actor_id: actorId,
        target_id: null,
        story_create_source: null,
        event_type: 'STATUS_UPDATE',
        composer_source_surface: 'NEWSFEED',
        publish_time: null,
        options: null,
        attachments: null,
        text: TEXT_SENTINEL,
      },
      method: 'POST',
    },
  };
}

/**
 * Build a contract by scraping: home page for the chunks and the login token's company (the caller fetches
 * the token itself), chunks for the document id. `notes` collects what went wrong along the way so the
 * caller can say so instead of failing silently; null means "no contract this time".
 */
export async function scrapeContract({ cookieHeader, html, fetchImpl = fetch, notes = [], chunkCap = 30 } = {}) {
  if (!html) {
    const r = await fetchImpl('https://www.facebook.com/', { redirect: 'manual', headers: { cookie: cookieHeader } });
    html = await r.text();
  }
  const urls = chunkUrls(html);
  if (!urls.length) {
    notes.push('the home page carried no composer script chunks');
    return null;
  }
  for (const url of urls.slice(0, chunkCap)) {
    let docId = null;
    try {
      const r = await fetchImpl(url, { headers: { cookie: cookieHeader } });
      docId = docIdIn(await r.text());
    } catch (e) {
      notes.push(`a chunk refused the fetch (${e?.message ?? 'error'})`);
    }
    if (docId) {
      notes.length = 0; // a hit: whatever wobbled on the way is not the story
      return { docId, variablesTemplate: scrapedVariablesTemplate(actorFromCookieHeader(cookieHeader)), uploads: null, source: 'scraped' };
    }
  }
  notes.push(`no chunk in the first ${Math.min(chunkCap, urls.length)} held the ${MUTATION} document id`);
  return null;
}