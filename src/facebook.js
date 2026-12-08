// The text of a Facebook post: the message, with a link appended when it isn't already in there, so Facebook shows
// it as a clickable link (and usually unfolds a preview) without us having to build an attachment.
//
// Posting itself lives in facebookBrowser.js. Facebook has no official API for a post to a personal timeline, and
// its web GraphQL composer needs an internal `doc_id` build number that Facebook rotates with every deploy and never
// publishes — a server replaying that request gets "the query provided was invalid". So the browser poster drives a
// real Chrome with the owner's cookies instead. This module is just the small pure bit of text the poster needs.

/** The text of the post: the message, with `link` appended when it isn't already in there. */
export function composePostText(text, link) {
  const body = String(text ?? '').trim();
  const url = String(link ?? '').trim();
  if (!url) return body;
  if (body.includes(url)) return body;
  return body ? `${body}\n\n${url}` : url;
}