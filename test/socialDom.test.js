/**
 * The Social page under a minimal DOM shim — no browser, no jsdom: just enough document/window/location/fetch
 * for socialView() to build, load and react. The static guards in dashboard.test.js read the source; these run
 * the code, which is the only way to catch a handler that is wired to something that does not exist in its
 * scope (a ReferenceError that surfaces when the button is clicked, not when the file parses).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// ---- the shim ------------------------------------------------------------------------------

class ShimText {
  constructor(data) {
    this.nodeType = 3;
    this.data = String(data);
  }
  get textContent() {
    return this.data;
  }
  set textContent(v) {
    this.data = String(v);
  }
}

class ShimNode {
  constructor(tag, ns = null) {
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.localName = String(tag);
    this.namespaceURI = ns;
    this.childNodes = [];
    this.attributes = {};
    this.listeners = {};
    // IDL-style properties, so el()'s `k in node` branch assigns them directly the way a browser would
    for (const p of ['hidden', 'disabled', 'checked', 'value', 'type', 'open', 'readOnly', 'tabIndex', 'placeholder', 'spellcheck', 'id', 'name', 'title', 'src', 'alt', 'href', 'multiple', 'accept', 'required', 'selected', 'rows']) this[p] = p === 'rows' || p === 'tabIndex' ? 0 : '';
    this.files = [];
  }
  get className() {
    return this.attributes.class ?? '';
  }
  set className(v) {
    this.attributes.class = String(v);
  }
  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1); // element children only, as in the IDL — the toast's auto-dismiss reads this after every test
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this.childNodes = v == null || v === '' ? [] : [new ShimText(v)];
  }
  append(...nodes) {
    for (const n of nodes) this.childNodes.push(n.nodeType ? n : new ShimText(String(n)));
  }
  replaceChildren(...nodes) {
    this.childNodes = nodes.filter((n) => n != null && n !== false).map((n) => (n.nodeType ? n : new ShimText(String(n))));
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
  }
  getAttribute(k) {
    return this.attributes[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attributes[k];
  }
  addEventListener(type, fn) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  /** Fire the listeners of one type, the way a click or change event would. */
  dispatch(type, ev = {}) {
    for (const fn of [...(this.listeners[type] ?? [])]) fn({ type, target: this, currentTarget: this, preventDefault() {}, stopPropagation() {}, ...ev });
  }
  click() {
    this.dispatch('click');
  }
  scrollIntoView() {}
  focus() {}
  blur() {}
  select() {}
  remove() {}
  *walk() {
    for (const c of this.childNodes) {
      yield c;
      if (c.nodeType === 1) yield* c.walk();
    }
  }
  find(pred) {
    for (const n of this.walk()) if (n.nodeType === 1 && pred(n)) return n;
    return null;
  }
  findAll(pred) {
    return [...this.walk()].filter((n) => n.nodeType === 1 && pred(n));
  }
  hasClass(c) {
    return this.className.split(/\s+/).includes(c);
  }
}

// ---- the fake world: one expired account, and a server that answers the accounts call -------

const fbStatus = {
  accounts: [
    {
      id: 'acc-expired',
      userId: '1000999',
      name: 'Jane Doe',
      label: 'Test-account',
      defaults: { privacy: 'public', aiLabel: false },
      connected: true,
      expiredAt: '2026-12-06T00:00:00.000Z',
      refreshedAt: null,
    },
  ],
};

const fetched = [];
globalThis.document = {
  hidden: false,
  body: new ShimNode('body'),
  createElement: (tag) => new ShimNode(tag),
  createElementNS: (ns, tag) => new ShimNode(tag, ns),
  createTextNode: (t) => new ShimText(t),
  execCommand: () => true, // the clipboard fallback copyText uses on plain http
  addEventListener() {},
  removeEventListener() {},
};
globalThis.window = { addEventListener() {}, removeEventListener() {} };
globalThis.location = { hash: '#/social', origin: 'http://dash.test', pathname: '/' };
globalThis.navigator ??= { clipboard: { writeText: async () => {} } };
globalThis.fetch = async (path, init = {}) => {
  const key = `${(init.method ?? 'GET').toUpperCase()} ${path}`;
  fetched.push(key);
  const bodies = { '/api/fb/accounts': fbStatus, '/api/token': { token: 'tok-from-server' }, '/api/token/regenerate': { token: 'tok-regenerated' } };
  return { ok: true, status: 200, json: async () => bodies[path] ?? {} };
};

const { resetSocial, socialView } = await import('../public/social.js');

// ---- helpers ---------------------------------------------------------------------------------

/** Wait for an async page reaction (the initial load runs after socialView() returns). */
const until = async (fn, what) => {
  const t0 = Date.now();
  while (!fn()) {
    assert.ok(Date.now() - t0 < 2000, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const byText = (text) => (n) => n.tagName === 'BUTTON' && n.textContent.trim() === text;
const panelOf = (view) => view.find((n) => n.tagName === 'DETAILS' && n.hasClass('fb-panel'));
const nameFieldOf = (view) => view.find((n) => n.tagName === 'LABEL' && n.hasClass('field') && n.textContent.includes('Name this account'));

describe('the Social page under a DOM shim', () => {
  test('the composer’s expired-login button opens the panel in replace mode for the picked account', async () => {
    const view = socialView();
    try {
      const notice = view.find((n) => n.hasClass('fb-warn'));
      assert.ok(notice, 'the composer carries the expired-login notice');
      await until(() => notice.hidden === false, 'the notice to appear once the account list loads');
      assert.match(notice.textContent, /login is expired/, 'and to say the login is gone');

      // the same way out is offered on the account card itself
      const cardBtns = view.findAll(byText('Add fresh cookies'));
      assert.equal(cardBtns.length, 2, 'the card and the notice each offer the refresh');
      const expiredTag = view.find((n) => n.hasClass('tag--skip') && n.textContent === 'Login expired');
      assert.ok(expiredTag, 'the card shows the expired tag');

      // clicking the notice's button is the flow this guards: it must open the panel against THAT account,
      // with the name field hidden — the account keeps its name — and the panel aimed at a refresh
      const noticeBtn = notice.find(byText('Add fresh cookies'));
      assert.ok(noticeBtn, 'the notice has its own button');
      noticeBtn.click();

      const panel = panelOf(view);
      assert.equal(panel.open, true, 'the connect panel opens');
      assert.equal(nameFieldOf(view).hidden, true, 'the name field hides — the account keeps its name');
      assert.equal(panel.find((n) => n.tagName === 'SUMMARY').textContent, 'Add fresh cookies for Test-account', 'the summary says which account is being refreshed');
      assert.equal(panel.find(byText('Add fresh cookies')).textContent, 'Add fresh cookies', 'the panel button offers the refresh');

      // an expired account is not re-checked on open — only fresh cookies can revive it
      assert.ok(!fetched.some((k) => k.startsWith('POST')), `opening the page asked Facebook nothing, got: ${fetched.join(', ')}`);
    } finally {
      resetSocial(); // stops the page's 30s refresh timer
    }
  });

  test('“Add account” opens the same panel for a NEW account — name field visible, connect wording', async () => {
    const view = socialView();
    try {
      await until(() => view.find((n) => n.hasClass('fb-cards'))?.find(byText('Check login')), 'the account list to load');
      view.find(byText('Add account')).click();
      const panel = panelOf(view);
      assert.equal(panel.open, true, 'the connect panel opens');
      assert.equal(nameFieldOf(view).hidden, false, 'the name field stays — this is a new account');
      assert.equal(panel.find((n) => n.tagName === 'SUMMARY').textContent, 'Connect another account');
      assert.equal(panel.find(byText('Connect')).textContent, 'Connect');
    } finally {
      resetSocial();
    }
  });

  test('the API samples fill themselves: the real account id, and the token the server hands out', async () => {
    const view = socialView();
    try {
      await until(() => view.find((n) => n.hasClass('fb-cards'))?.find(byText('Check login')), 'the account list to load');
      const samples = () =>
        view
          .findAll((n) => n.tagName === 'PRE')
          .map((p) => p.find((m) => m.tagName === 'CODE')?.textContent ?? '')
          .join('\n');
      const rowOf = (path) => view.find((n) => n.hasClass('az-api__row') && n.textContent.includes(path));
      await until(() => samples().includes('Bearer tok-from-server'), 'the server’s token to reach the samples');

      // the connected account's real id replaces the placeholder — the samples are for THIS account now
      assert.ok(samples().includes('acc-expired'), 'the samples carry the selected account’s real id');
      assert.ok(!samples().includes('<account id>'), 'no id placeholder is left to hand-edit');
      assert.ok(samples().includes('/api/fb/accounts/acc-expired/check'), 'the per-account paths carry the real id too');
      assert.ok(samples().includes('-X DELETE'), 'disconnecting is a DELETE on the account, not a verb route');
      assert.ok(samples().includes('Authorization: Bearer tok-from-server'), 'the token comes from the server and fills every sample');
      assert.ok(!samples().includes('<the API token>'), 'no token placeholder is left to hand-edit');
      const healthz = rowOf('/healthz');
      assert.ok(healthz && !healthz.textContent.includes('Bearer'), 'healthz needs no token, so its sample carries none');
      const intro = view.find((n) => n.hasClass('az-api__intro'));
      assert.ok(intro?.textContent.includes('(acc-expired)'), 'the intro says which account the samples are for');

      // the token field shows it, with copy and regenerate — nothing is pasted by hand any more
      const tokenBox = view.find((n) => n.getAttribute('aria-label') === 'API token');
      assert.ok(tokenBox, 'the API section shows the token');
      assert.equal(tokenBox.value, 'tok-from-server');
      assert.ok(view.find((n) => n.getAttribute('aria-label') === 'Copy the API token'), 'with a copy button');
      assert.ok(view.find((n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'New token'), 'and a button that makes a fresh one');
      assert.ok(samples().includes('acc-expired'), 'the account id stays in place');
      assert.ok(samples().includes(' \\\n'), 'samples break one argument per line, the way a shell reads them');

      // the account buttons: one per connected account, the picked one marked, its id on the clipboard
      const idBtns = view.findAll((n) => n.tagName === 'BUTTON' && (n.getAttribute('aria-label') ?? '').startsWith('Copy the id of'));
      assert.equal(idBtns.length, 1, 'one button per connected account');
      assert.match(idBtns[0].textContent, /Test-account · picked/, 'the picked account is marked on its button');
      assert.equal(idBtns[0].title, 'acc-expired', 'and the button carries the id it copies');

      // the parameter reference under each sample: every field the endpoint reads, and what omission means
      const postRow = rowOf('/api/fb/posts');
      const postParams = postRow.find((n) => n.hasClass('az-api__params'));
      assert.ok(postParams, 'the post endpoint lists its parameters');
      assert.match(postParams.textContent, /only-me/, 'with every audience Facebook offers');
      assert.match(postParams.textContent, /aiLabel/, 'and the AI label flag');
      assert.match(postParams.textContent, /If left out/, 'and what leaving a field out does');
      assert.match(postRow.find((n) => n.tagName === 'PRE').textContent, /"privacy"/, 'the copied sample carries the overrides too');
      assert.match(rowOf('/defaults').find((n) => n.hasClass('az-api__params')).textContent, /left as it was/, 'the defaults call documents what omission means per field');
      assert.ok(!rowOf('/check').find((n) => n.hasClass('az-api__params')), 'a call with no body carries no table');

      // the samples are syntax-coloured, not one grey string
      assert.ok(view.find((n) => n.hasClass('az-api__syn')), 'the plumbing is muted');
      assert.ok(view.find((n) => n.hasClass('az-api__name')), 'the names are mint');
      assert.ok(view.find((n) => n.hasClass('az-api__url')), 'the target url is sky');
      assert.ok(view.find((n) => n.hasClass('az-api__lit')), 'the literals are amber');

      // a refresh that changes nothing must not rebuild the panel: the page re-reads itself every 30s, and a
      // row the owner has open — or text they are selecting — must survive it
      const statusRow = rowOf('/api/fb/accounts');
      statusRow.open = true;
      view.find((n) => n.hasClass('fb-radio')).dispatch('change'); // re-pick the same account, as a quiet refresh's draw would
      assert.equal(rowOf('/api/fb/accounts'), statusRow, 'nothing changed, so the panel is not rebuilt');
      assert.equal(statusRow.open, true, 'and the row the owner has open stays open');

      // the cURL button comes back to itself even when it is clicked twice inside the restore delay
      const curlBtn = rowOf('/api/fb/posts').find(byText('cURL'));
      assert.ok(curlBtn, 'every row has its copy button');
      curlBtn.click();
      await new Promise((r) => setTimeout(r, 300));
      assert.match(curlBtn.textContent.trim(), /^Copied$/, 'the button says so while it copies');
      curlBtn.click();
      await new Promise((r) => setTimeout(r, 1800));
      assert.equal(curlBtn.textContent.trim(), 'cURL', 'and comes back to itself after a double click');
    } finally {
      resetSocial();
    }
  });
});