/**
 * A local stand-in for https://my.telegram.org used by the tests (the tests never contact the real site).
 * It mirrors the web flow the DevPortal client relies on:
 *
 *   POST /auth/send_password  → {"random_hash": …} + session cookie `stel_ssid`   (phone in the form; no prior request)
 *   POST /auth/login          → "true" + cookie `stel_token`   (needs the session cookie; phone, random_hash, password)
 *   GET  /apps                → the app's credentials, or the "create application" form
 *   POST /apps/create         → registers the app (every hidden field of the form must be sent back)
 *
 * Two page layouts are served:
 *   new (the 2026 site)  "App api_id" / "App api_hash" labels; the id sits in a copy button's data-copy attribute and the
 *                        hash in a "spoiler" element's data-value attribute; the create form is <form id="app_create_form">
 *                        with several hidden fields.
 *   old                  <label for="app_id"> … <strong>id</strong>, the hash as text, a lone hidden `hash` input.
 */
import http from 'node:http';

export const PASSWORD = 'Pa55word99'; // what the "Telegram message" contains: letters and digits, not 5 digits
export const APP = { apiId: 1234567, apiHash: '0123456789abcdef0123456789abcdef' };
export const RATE_LIMITED_PHONE = '+10000000000';
export const BAD_PHONE = '+19999999999';
export const CREATE_FIELDS = { hash: 'CREATEHASH', csrf_token: 'a&b"c' }; // the second one tests entity unescaping

export function existingAppHtml({ apiId, apiHash }, layout = 'new') {
  if (layout === 'old') {
    return `<!DOCTYPE html><html><head><title>App configuration</title></head><body><div class="container"><h2>App configuration</h2>
<form class="form-horizontal">
  <div class="form-group">
    <label for="app_id" class="col-md-4 text-right control-label">App api_id:</label>
    <div class="col-md-7"><span class="form-control input-xlarge uneditable-input" onclick="this.select();"><strong>${apiId}</strong></span></div>
  </div>
  <div class="form-group">
    <label for="app_hash" class="col-md-4 text-right control-label">App api_hash:</label>
    <div class="col-md-7"><span class="form-control input-xlarge uneditable-input" onclick="this.select();">${apiHash}</span></div>
  </div>
</form></div></body></html>`;
  }
  return `<!DOCTYPE html><html><head><title>App configuration</title></head><body>
<p class="intro">Use your api_id and api_hash with any Telegram library. Keep the api_hash secret.</p>
<section class="card">
  <div class="field"><div class="label">App api_id</div>
    <div class="value"><span class="masked">••••••</span> <button type="button" class="copy" data-copy="${apiId}" title="Copy">Copy</button></div></div>
  <div class="field"><div class="label">App api_hash</div>
    <div class="value"><span id="api_hash_value" class="spoiler" data-value="${apiHash}">••••••••••••••••••••</span></div></div>
</section></body></html>`;
}

const esc = (v) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** style: new | new-reversed | old | old-reversed */
export function createFormHtml(fields, style = 'new') {
  const reversed = style.endsWith('reversed');
  const hidden = (name, value) => (reversed ? `<input value="${esc(value)}" name="${name}" type="hidden">` : `<input type="hidden" name="${name}" value="${esc(value)}"/>`);
  if (style.startsWith('old')) {
    return `<!DOCTYPE html><html><body><h2>Create application</h2><form id="app_create_form_old" method="POST" action="/apps/create">${hidden('hash', fields.hash)}
  <input type="text" name="app_title"><input type="text" name="app_shortname"></form></body></html>`;
  }
  return `<!DOCTYPE html><html><head><title>Create new application</title></head><body><h2>Create application</h2>
<form id="app_create_form" method="POST" action="/apps/create">${Object.entries(fields).map(([k, v]) => hidden(k, v)).join('\n')}
  <input type="text" name="app_title"><input type="text" name="app_shortname"><input type="text" name="not_hidden" value="IGNORED"></form></body></html>`;
}

const parseBody = (req) =>
  new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(b))));
  });
const parseCookies = (req) => Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter(([k]) => k));

/**
 * opts.mode:
 *   'ok'              2026 layout, the account already has an app
 *   'old-site'        old layout, the account already has an app
 *   'no-app'          2026 layout, no app yet (create form with several hidden fields)
 *   'no-app-reversed' same, with the hidden inputs' attributes in another order
 *   'old-no-app'      old layout, no app yet (lone hidden `hash`)
 *   'create-error'    no app yet and /apps/create answers "ERROR"
 *   'create-redirect' no app yet and /apps/create answers 302 → /apps
 *   'forbidden'       POST /auth/send_password answers 403
 *   'html-send'       POST /auth/send_password answers an HTML page (the site changed)
 *   'hang'            never answers (timeout test)
 *   'weird-apps'      /apps returns a page the client cannot read
 *   'html-login'      a wrong login code gets an HTML page instead of plain text
 *   'json-errors'     errors come as non-2xx JSON {"text": …} (what newer deployments do)
 */
export async function startFakePortal({ mode = 'ok', password = PASSWORD } = {}) {
  const requests = [];
  const noApp = ['no-app', 'no-app-reversed', 'old-no-app', 'create-error', 'create-redirect'].includes(mode);
  const oldLayout = mode === 'old-site' || mode === 'old-no-app';
  const state = { app: noApp ? null : { ...APP }, phone: null };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    const form = req.method === 'POST' ? await parseBody(req) : null;
    requests.push({ method: req.method, path: url.pathname, ua: req.headers['user-agent'], accept: req.headers.accept, cookie: req.headers.cookie ?? '', form, contentType: req.headers['content-type'], origin: req.headers.origin, referer: req.headers.referer, xhr: req.headers['x-requested-with'] });
    const cookies = parseCookies(req);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': typeof body === 'object' ? 'application/json' : 'text/html; charset=utf-8', ...headers });
      res.end(typeof body === 'object' ? JSON.stringify(body) : body);
    };
    const fail = (status, text) => (mode === 'json-errors' ? send(status, { text }) : send(status === 200 ? 200 : status, text));

    if (mode === 'hang') return; // never respond
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /auth') return send(200, '<html><body>Login</body></html>');
    if (route === 'POST /auth/send_password') {
      if (mode === 'forbidden') return send(403, 'Forbidden');
      if (mode === 'html-send') return send(200, '<html><head><title>Telegram Web</title></head><body><h1>Something changed</h1> long tokens like aaaaaaaaaaaaaaaaaaaaaaaaaaaa must not leak</body></html>');
      if (form.phone === RATE_LIMITED_PHONE) return fail(mode === 'json-errors' ? 429 : 200, 'Sorry, too many tries. Please try again later.');
      if (form.phone === BAD_PHONE) return fail(400, 'Invalid phone number');
      state.phone = form.phone;
      return send(200, { random_hash: 'RH123' }, { 'set-cookie': ['stel_ssid=SSID1; Path=/; HttpOnly', 'stel_dt=-120; Path=/'] });
    }
    if (route === 'POST /auth/login') {
      if (cookies.stel_ssid !== 'SSID1') return send(400, 'No session');
      if (form.random_hash === 'RH123' && form.phone === state.phone && form.password === password && form.remember === '0') {
        return send(200, 'true', { 'set-cookie': ['stel_token=TOK1; Path=/; samesite=None; secure; HttpOnly', 'stel_dt=; Max-Age=0; Path=/'] });
      }
      if (mode === 'html-login') return send(200, '<html><body>Oops</body></html>');
      return fail(mode === 'json-errors' ? 400 : 200, 'Invalid confirmation code!');
    }
    if (route === 'GET /apps') {
      if (cookies.stel_token !== 'TOK1') return send(302, '', { location: '/auth' });
      if (mode === 'weird-apps') return send(200, '<html><body><h1>Something new</h1></body></html>');
      if (state.app) return send(200, existingAppHtml(state.app, oldLayout ? 'old' : 'new'));
      const style = mode === 'old-no-app' ? 'old' : mode === 'no-app-reversed' ? 'new-reversed' : 'new';
      return send(200, createFormHtml(mode === 'old-no-app' ? { hash: CREATE_FIELDS.hash } : CREATE_FIELDS, style));
    }
    if (route === 'POST /apps/create') {
      const expected = mode === 'old-no-app' ? { hash: CREATE_FIELDS.hash } : CREATE_FIELDS;
      const complete = cookies.stel_token === 'TOK1' && Object.entries(expected).every(([k, v]) => form[k] === v);
      if (!complete) return send(403, 'Forbidden'); // a missing hidden field is rejected, like the real form would be
      if (mode === 'create-error' || !/^[a-z0-9]{5,32}$/i.test(form.app_shortname ?? '')) return send(200, 'ERROR');
      state.app = { ...APP };
      return mode === 'create-redirect' ? send(302, '', { location: '/apps' }) : send(200, '');
    }
    return send(404, 'Not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    state,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}
