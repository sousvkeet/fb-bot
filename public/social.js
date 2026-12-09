// The "Social" page: connect Facebook accounts with the cookies from your browser, then post to personal
// profiles. Several accounts can be connected at once; each route names the one its forwarded messages go to,
// and this page tests with whichever is picked. Facebook has no official API for a post to a personal timeline,
// so — the way the Amazon short links use your Associates login — this uses your Facebook login. The page is
// built once and kept, so a half-pasted cookie survives the dashboard's background refresh and switching to
// another tab and back.
//
// Layout: two columns on wide screens — the connected accounts (as pickable cards, with their status and their
// own actions) on the left, the test-post composer for the picked account on the right — stacked on narrow ones.
import { AuthError, api } from './core.js';
import { confirmDialog, copyText, el, icon, toast } from './ui.js';

let page = null;
let teardownPage = null;
export const socialView = () => (page ??= build());
/** Forget everything (when the dashboard locks), so the next person to unlock starts clean. */
export const resetSocial = () => {
  // the old page's refresh timer and window listeners must stop with it, or every lock/unlock leaks one more
  teardownPage?.();
  teardownPage = null;
  page = null;
};

const noSpell = (node) => {
  node.spellcheck = false; // el() skips `false`, so it is set here
  return node;
};

const fmtTime = (iso) => new Date(iso).toLocaleString();

const PRIVACY_LABELS = { public: 'Public', friends: 'Friends', 'only-me': 'Only me', everyone: 'Everyone' };

const fmtSize = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** A chosen file as the base64 the server's photo upload takes (the data-URL prefix stripped). */
const readAsBase64 = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => reject(r.error ?? new Error(`Could not read ${file.name}.`));
    r.readAsDataURL(file);
  });

// Above this a file is streamed to the server as a raw body instead of riding base64 in the JSON payload —
// the same line the server's base64 photo cap draws, because a 300MB video is unrepresentable as JSON.
const STREAM_OVER_BYTES = 8 * 1024 * 1024;

// How often this page asks Facebook whether the logins are still alive — on opening, and then at most this often
// while the page is the one on screen. The server's own keep-alive (FB_KEEPALIVE_HOURS) guards the logins when
// nobody is looking; this keeps what the owner sees current while they are.
const CHECK_EVERY_MS = 5 * 60_000;

/** Send one big file straight through as a raw stream and hand back the id the post refers to it by. */
const streamMedia = async (file) => {
  const r = await fetch('/api/fb/media', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream', 'x-fb-media-name': file.name },
    body: file,
  });
  const body = await r.json().catch(() => null);
  if (!r.ok) throw new Error(body?.error ?? `The server took ${file.name} but answered ${r.status}.`);
  return body.id;
};

/** What an account is called on screen: the owner's own name for it, else Facebook's, else its user id. */
const accountLabel = (a) => a?.label || a?.name || (a?.userId ? `Facebook user ${a.userId}` : 'Facebook account');

/** The identifiers that tell one connection apart from another, shown small under each account. */
const uniqueIds = (a) => [a.userId ? `user ${a.userId}` : null, a.id ? `id ${a.id}` : null].filter(Boolean).join(' · ');

/** Does a pasted cookie jar look like one a signed-in browser sends? (The server agrees before it saves.) */
const looksLikeLogin = (text) => /(^|[;\s])c_user\s*=/i.test(String(text ?? ''));

function build() {
  const s = { accounts: [], selected: null, busy: false, postBusy: false, posted: null, files: [], stale: false, lastCheckAt: 0, replacing: null };
  let loadSeq = 0; // so a slow earlier poll can never overwrite a newer one
  const current = () => s.accounts.find((a) => a.id === s.selected) ?? null;

  // ---- toolbar: what the page knows, and the one button to grow with ------------------------------------

  const chips = el('div', { class: 'fb-chips', role: 'status' });
  const addBtn = el(
    'button',
    {
      class: 'btn btn--primary btn--sm',
      type: 'button',
      onclick: () => openConnectPanel(),
    },
    icon('plus', { size: 15 }),
    'Add account',
  );

  // ---- connecting ----------------------------------------------------------------------------------------

  const labelBox = noSpell(el('input', { type: 'text', maxlength: 60, placeholder: 'For example: Main profile, Shop page…', 'aria-label': 'Name this account (optional)' }));
  const cookieBox = noSpell(el('textarea', {
    class: 'fb-area',
    rows: 4,
    placeholder: 'Paste the Cookie header from a browser that is signed in to Facebook…',
    'aria-label': 'Facebook cookies',
  }));
  const cookieHint = el('p', { class: 'hint hint--warn', hidden: true });
  cookieBox.addEventListener('input', () => {
    const v = cookieBox.value.trim();
    cookieHint.hidden = !v || looksLikeLogin(v);
    if (!cookieHint.hidden) cookieHint.textContent = 'That does not look like a Facebook login yet — the Cookie header from a signed-in browser starts with c_user= and xs=.';
  });
  const connectBtn = el('button', { class: 'btn btn--primary', type: 'button', onclick: () => connect() }, icon('link', { size: 16 }), 'Connect');
  const connectError = el('p', { class: 'err', role: 'alert', hidden: true });
  // Naming a new account. Hidden while the panel refreshes an existing account's cookies — that account keeps its name.
  const nameField = el(
    'label',
    { class: 'field' },
    el('span', { text: 'Name this account (optional)' }),
    labelBox,
    el('span', { class: 'hint', text: 'Your own name for it — shown instead of the profile name so several accounts can be told apart. Names must be different.' }),
  );

  const connectArea = el(
    'div',
    { class: 'stack' },
    el('p', { class: 'hint', text: 'Paste your Facebook cookies. They are stored encrypted on this server and used only to post as you — nobody else can see them.' }),
    nameField,
    el('label', { class: 'field' }, el('span', { text: 'Cookies' }), cookieBox, cookieHint),
    el('div', { class: 'az-actions' }, connectBtn),
    connectError,
  );
  const connectSummary = el('summary', { text: 'Connect another account' });
  const connectPanel = el('details', { class: 'fb-panel' }, connectSummary, connectArea);
  const summaryText = () => (s.replacing ? `Add fresh cookies for ${accountLabel(s.replacing)}` : s.accounts.length ? 'Connect another account' : 'Connect an account');
  /** Open the cookie panel. With an account: its cookies get refreshed in place — the same id, name and defaults, so
   *  routes naming it keep working. Without one: a new account is connected. */
  const openConnectPanel = (a = null) => {
    s.replacing = a;
    nameField.hidden = Boolean(a);
    connectSummary.textContent = summaryText();
    connectBtn.replaceChildren(icon('link', { size: 16 }), a ? 'Add fresh cookies' : 'Connect');
    connectPanel.open = true;
    connectPanel.scrollIntoView({ block: 'nearest' });
    cookieBox.focus();
  };

  // ---- the account list -----------------------------------------------------------------------------------

  const accountHint = el('p', { class: 'hint', text: 'Pick an account for the defaults and the test post; each route also names the account its forwarded messages go to. Facebook is asked whether each login still works when this page opens, and every five minutes after.' });
  const accountList = el('div', { class: 'fb-cards', role: 'radiogroup', 'aria-label': 'Connected Facebook accounts' });

  // ---- the composer for the picked account ----------------------------------------------------------------

  const compWho = el('span', { class: 'tag tag--plain' });
  const compHead = el('div', { class: 'fb-comp__head' }, icon('social', { size: 18 }), el('h3', { class: 'fb-comp__title', text: 'Post to Facebook' }), compWho);

  const postBox = noSpell(el('textarea', { class: 'fb-area', rows: 4, placeholder: 'Write something to put on the profile…', 'aria-label': 'Post text' }));
  const postExpired = el('p', { class: 'fb-warn', hidden: true });
  const postBtn = el('button', { class: 'btn btn--primary', type: 'button', onclick: () => post() }, icon('send', { size: 16 }), 'Post to Facebook');
  const postError = el('p', { class: 'err', role: 'alert', hidden: true });
  const postResult = el('p', { class: 'hint', hidden: true });

  // The composer's own options, saved as the picked account's defaults and used for every forwarded post to it.
  // Photos ride along with the test post only (a forwarded message brings its own).
  const audienceSel = el(
    'select',
    { 'aria-label': 'Audience for new posts', onchange: () => saveDefaults() },
    el('option', { value: '', text: 'Not set' }),
    el('option', { value: 'public', text: 'Public' }),
    el('option', { value: 'friends', text: 'Friends' }),
    el('option', { value: 'only-me', text: 'Only me' }),
  );
  const aiBox = el('input', { type: 'checkbox', 'aria-label': 'Mark new posts with the AI label', onchange: () => saveDefaults() });
  const aiSwitch = el(
    'label',
    { class: 'fb-switch' },
    aiBox,
    el('span', { class: 'fb-switch__track' }),
    el('span', { text: 'Mark posts as made with AI' }),
  );
  const fileBox = el('input', {
    class: 'fb-fileinput',
    type: 'file',
    multiple: true,
    accept: 'image/*,video/*',
    'aria-label': 'Photos or videos to attach',
    onchange: () => {
      // accumulate: picking again adds to what is already staged, so a chip can be removed without losing the rest
      const seen = new Set(s.files.map((f) => `${f.name}:${f.size}`));
      for (const f of [...fileBox.files]) if (!seen.has(`${f.name}:${f.size}`)) s.files.push(f);
      fileBox.value = '';
      showFiles();
    },
  });
  const fileChips = el('div', { class: 'fb-files' });
  const attachBtn = el('label', { class: 'btn btn--sm', tabindex: 0 }, icon('image', { size: 15 }), 'Attach photos or videos', fileBox);
  attachBtn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fileBox.click();
    }
  });

  const composerCard = el(
    'div',
    { class: 'fb-comp' },
    compHead,
    postExpired,
    postBox,
    el(
      'div',
      { class: 'fb-opt' },
      el('label', { class: 'field' }, el('span', { text: 'Audience' }), audienceSel, el('span', { class: 'hint', text: 'Who can see posts by this account. Forwarded messages use this too.' })),
      el('div', { class: 'field' }, el('span', { text: 'AI label' }), aiSwitch, el('span', { class: 'hint', text: 'Facebook puts an “made with AI” note on posts marked this way.' })),
    ),
    el('div', { class: 'stack' }, el('div', { class: 'row' }, attachBtn), fileChips, el('span', { class: 'hint', text: 'Photos or videos ride along with this post only. Big ones stream to the server first (up to 500MB each).' })),
    el('div', { class: 'az-actions' }, postBtn),
    postError,
    postResult,
  );

  const body = el('div', { class: 'fb-cols' }, el('div', { class: 'fb-col' }, el('div', { class: 'fb-toolbar' }, chips, addBtn), accountHint, accountList, connectPanel), el('div', { class: 'fb-col' }, composerCard));

  function showFiles() {
    fileChips.replaceChildren(
      ...s.files.map((f) =>
        el(
          'span',
          { class: 'fb-file', title: f.name },
          el('span', { text: `${f.name} · ${fmtSize(f.size)}` }),
          el(
            'button',
            {
              type: 'button',
              'aria-label': `Remove ${f.name}`,
              onclick: () => {
                s.files = s.files.filter((x) => x !== f);
                showFiles();
              },
            },
            icon('x', { size: 13 }),
          ),
        ),
      ),
    );
  }

  /** Point the defaults controls at the picked account. An unset default shows as "Not set", not as the last one. */
  function applyDefaults() {
    const d = current()?.defaults ?? {};
    audienceSel.value = d.privacy ?? '';
    aiBox.checked = d.aiLabel === true;
  }

  /** The composer header and its button follow whichever account is picked — including straight after a pick. */
  function syncComposer() {
    compWho.textContent = current() ? accountLabel(current()) : 'No account picked';
    compWho.className = current() ? 'tag tag--plain' : 'tag tag--skip';
    postBtn.disabled = !s.selected || s.postBusy; // a list refresh mid-post must not free the button
  }

  /** One connected account: a pickable card with its status and its own actions. */
  function accountCard(a) {
    const checkBtn = el('button', { class: 'btn btn--quiet btn--sm', type: 'button', onclick: (e) => check(a, e.currentTarget) }, 'Check login');
    return el(
      'label',
      { class: `fb-card${a.id === s.selected ? ' fb-card--sel' : ''}` },
      el('input', {
        class: 'fb-radio',
        type: 'radio',
        name: 'fb-account',
        checked: a.id === s.selected,
        'aria-label': `Use ${accountLabel(a)} for the defaults and the test post`,
        onchange: () => {
          s.selected = a.id;
          applyDefaults();
          syncExpired();
          syncComposer();
          drawAccounts();
          drawApi(); // the API samples follow the selected account
        },
      }),
      el(
        'div',
        { class: 'fb-card__head' },
        el('span', { class: 'fb-card__name', text: accountLabel(a) }),
        // green "Alive" beside the name while the login is connected and unmarked; the red box replaces it once gone
        a.expiredAt
          ? el('span', {
              class: 'tag tag--skip',
              title: `Facebook answered a post with this login gone on ${fmtTime(a.expiredAt)}. 'Add fresh cookies' on this card puts a fresh jar on the same account — its name, defaults and routes stay — or disconnect it.`,
              text: 'Login expired',
            })
          : el('span', {
              class: 'tag tag--ok',
              title: a.refreshedAt
                ? `Alive: Facebook last answered this login as good on ${fmtTime(a.refreshedAt)}. The server visits Facebook with its cookies on a schedule so the login stays alive, and keeps the tokens Facebook rotates along the way.`
                : 'Alive: this login is connected and not marked expired. The next keep-alive visit confirms it and stamps when Facebook last answered.',
              text: 'Alive',
            }),
        a.id === s.selected ? el('span', { class: 'tag', text: 'Picked' }) : null,
      ),
      el('div', { class: 'fb-card__ids', title: 'Unique identifiers: the Facebook user id, and this connection’s own id', text: uniqueIds(a) }),
      el('div', {
        class: 'fb-card__meta',
        text: `Defaults · ${PRIVACY_LABELS[a.defaults?.privacy] ?? 'not set'} · AI label ${a.defaults?.aiLabel === true ? 'on' : 'off'}`,
      }),
      tokenPanel(a),
      el(
        'div',
        { class: 'fb-card__actions' },
        // a gone login is refreshed in place: the same id, name and defaults, so routes naming it keep working
        ...(a.expiredAt ? [el('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: () => openConnectPanel(a) }, icon('link', { size: 15 }), 'Add fresh cookies')] : []),
        checkBtn,
        el('button', { class: 'btn btn--quiet btn--sm btn--danger', type: 'button', onclick: () => disconnect(a) }, icon('x', { size: 14 }), 'Disconnect'),
      ),
    );
  }

  /**
   * The optional Graph API token for this account. With a user token, profile posts — text and photos — go
   * straight through Facebook's own API: no composer contract to capture and no browser to run it in, which
   * is the only posting path a device without Chrome (the Android app) has. A page token posts to Pages.
   * Tokens are secrets: the server shows the last four digits and no more, so the inputs start empty and a
   * save replaces whatever is typed while empty inputs are left alone.
   */
  function tokenPanel(a) {
    const userIn = noSpell(el('input', { type: 'text', placeholder: 'User token — posts your profile through the Graph API', autocomplete: 'off', 'aria-label': 'Graph API user token' }));
    const pageIn = noSpell(el('input', { type: 'text', placeholder: 'Page token — posts to a Page', autocomplete: 'off', 'aria-label': 'Graph API page token' }));
    const idIn = noSpell(el('input', { type: 'text', placeholder: 'Page id — required with a page token', autocomplete: 'off', 'aria-label': 'Page id' }));
    const hintBox = el('p', { class: 'hint' });
    const saved = a.tokens
      ? [a.tokens.userToken ? `user ${a.tokens.userToken}` : null, a.tokens.pageToken ? `page ${a.tokens.pageToken}${a.tokens.pageName ? ` (${a.tokens.pageName})` : ''}` : null]
          .filter(Boolean)
          .join(' · ')
      : '';
    const sayWhere = () => {
      hintBox.textContent = saved
        ? `Saved: ${saved}. Paste a new value over the top to replace it; leaving an input empty leaves it alone.`
        : 'Where these come from: Meta for Developers → Graph Explorer → pick or create an app → generate a token with the user_posts permission (profile) or pages_manage_posts (Page). Without one here, posting needs the browser path — which a phone does not have.';
    };
    sayWhere();
    const send = (body) => async () => {
      hintBox.textContent = 'Saving…';
      try {
        await api('PUT', `/api/fb/accounts/${a.id}/tokens`, body);
        await load();
      } catch (e) {
        hintBox.textContent = `Could not save the token: ${e?.message ?? e}`;
      }
    };
    const saveClicked = () => {
      const b = {};
      for (const [key, inp] of [['userToken', userIn], ['pageToken', pageIn], ['pageId', idIn]]) {
        const v = inp.value.trim();
        if (v) b[key] = v;
      }
      if (!Object.keys(b).length) {
        hintBox.textContent = 'Type a token first — empty inputs are left alone.';
        return;
      }
      send(b)();
    };
    return el(
      'details',
      { class: 'fb-tok' }, // not .fb-panel: the page's tests (and any query) treat that class as "the connect panel"
      el('summary', { text: 'Graph API token (optional)' }),
      el(
        'div',
        { class: 'stack' },
        hintBox,
        userIn,
        pageIn,
        idIn,
        el(
          'div',
          { class: 'fb-card__actions' },
          el('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: saveClicked }, 'Save token'),
          el('button', { class: 'btn btn--quiet btn--sm', type: 'button', onclick: send({ userToken: '', pageToken: '', pageId: '' }) }, 'Remove tokens'),
        ),
      ),
    );
  }

  /** The invitation shown in place of the list when nothing is connected yet. */
  function emptyCard() {
    return el(
      'div',
      { class: 'fb-card fb-card--empty' },
      el('div', { class: 'fb-card__head' }, icon('social', { size: 20 }), el('span', { class: 'fb-card__name', text: 'No Facebook account connected' })),
      el('p', { class: 'hint', text: 'Paste the cookies from a browser that is signed in to Facebook and this server posts as you — as many accounts as you post to. As many routes can then point at as many of them as you like.' }),
      el('div', { class: 'fb-card__actions' }, el('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: () => openConnectPanel() }, icon('link', { size: 15 }), 'Connect your first account')),
    );
  }

  function drawAccounts() {
    accountList.replaceChildren(...(s.accounts.length ? s.accounts.map(accountCard) : [emptyCard()]));
  }

  /** Say, over the composer, when the picked account's login is known to be gone. */
  function syncExpired() {
    const a = current(); // the notice, and its button, are about the picked account — hold on to which one that is
    const at = a?.expiredAt;
    postExpired.hidden = !at;
    if (at)
      postExpired.replaceChildren(
        document.createTextNode('This account’s login is expired — Facebook answered a post with the login gone. A test post would fail the same way until fresh cookies are added. '),
        el('button', { class: 'btn btn--sm', type: 'button', onclick: () => openConnectPanel(a) }, 'Add fresh cookies'),
      );
  }

  function draw() {
    const n = s.accounts.length;
    const expired = s.accounts.filter((a) => a.expiredAt).length;
    // the newest "Facebook answered this jar as a live login" mark across accounts: proof the keep-alive is running
    const keptAlive = s.accounts.map((a) => a.refreshedAt).filter(Boolean).sort().at(-1) ?? null;
    chips.replaceChildren(
      el('span', { class: n ? 'tag' : 'tag tag--plain', text: `${n} account${n === 1 ? '' : 's'} connected` }),
      ...(expired
        ? [el('span', { class: 'tag tag--skip', title: 'Add the cookies again for these: a post to them would come back failed until then.', text: `${expired} login${expired === 1 ? '' : 's'} expired` })]
        : []),
      ...(keptAlive
        ? [
            el('span', {
              class: 'tag tag--plain',
              title: 'The server visits Facebook with each account’s cookies on a schedule so the login stays alive, and keeps the tokens Facebook rotates along the way. This is when a login last answered as good.',
              text: `kept alive · ${fmtTime(keptAlive)}`,
            }),
          ]
        : []),
    );
    syncComposer();
    connectSummary.textContent = summaryText();
    if (n && !current()) {
      s.selected = s.accounts[0].id;
      applyDefaults();
    }
    syncExpired();
    drawAccounts();
    drawApi(); // the samples carry the selected account's id once the list loads
  }

  async function load() {
    const gen = ++loadSeq;
    try {
      const st = await api('GET', '/api/fb/accounts');
      if (gen !== loadSeq) return; // a newer poll started while this one was in the air; its answer wins
      s.accounts = Array.isArray(st?.accounts) ? st.accounts : [];
      s.stale = false;
    } catch (err) {
      if (err instanceof AuthError) return; // the dashboard's lock flow takes over from here
      if (gen !== loadSeq) return;
      // A failed poll must not make the connected accounts disappear — the server still holds them. Keep what
      // is known on screen and say, once per failure spell, that it may not be the newest.
      if (!s.stale) toast('Could not reach the server — the accounts shown may not be the newest.', 'bad');
      s.stale = true;
    }
    if (!current()) {
      s.selected = s.accounts[0]?.id ?? null;
      applyDefaults();
    }
    draw();
  }

  async function saveDefaults() {
    if (!s.selected) return;
    const privacy = audienceSel.value || null;
    try {
      await api('PUT', `/api/fb/accounts/${s.selected}/defaults`, { privacy, aiLabel: aiBox.checked });
      // the card's "Defaults · …" line shows these; update it here rather than waiting for the next reload
      const c = current();
      if (c) c.defaults = { privacy, aiLabel: aiBox.checked };
      drawAccounts();
    } catch (err) {
      if (!(err instanceof AuthError)) toast(err.message, 'bad');
    }
  }

  async function connect() {
    const cookie = cookieBox.value.trim();
    const fail = (msg) => {
      connectError.hidden = false;
      connectError.textContent = msg;
    };
    if (!cookie) return fail('Paste your Facebook cookies first.');
    if (!looksLikeLogin(cookie)) return fail('That does not look like a Facebook login — the Cookie header from a signed-in browser starts with c_user= and xs=.');
    const replacing = s.replacing;
    const label = labelBox.value.trim();
    // the server refuses a repeated name too; saying so here saves a round trip
    if (!replacing && label && s.accounts.some((a) => (a.label ?? '').toLowerCase() === label.toLowerCase())) return fail('Another account already uses that name — pick a different one.');

    s.busy = true;
    connectBtn.disabled = true;
    connectBtn.replaceChildren(icon('link', { size: 16 }), 'Checking cookies…');
    connectError.hidden = true;
    try {
      // refreshing an expired account replaces its jar in place; otherwise this connects a new account
      const acc = replacing ? await api('POST', `/api/fb/accounts/${replacing.id}/cookies`, { cookie }) : await api('POST', '/api/fb/accounts', { cookie, label });
      cookieBox.value = '';
      labelBox.value = '';
      cookieHint.hidden = true;
      connectPanel.open = false;
      s.replacing = null;
      nameField.hidden = false;
      await load();
      if (acc?.id) {
        s.selected = acc.id;
        applyDefaults();
        draw();
      }
      if (replacing) toast(`Fresh cookies added for ${accountLabel(replacing)}`, 'ok');
      else toast(acc?.name ? `Facebook connected as ${acc.name}` : 'Facebook connected', 'ok');
    } catch (err) {
      if (!(err instanceof AuthError)) fail(err.message);
    } finally {
      s.busy = false;
      connectBtn.disabled = false;
      connectBtn.replaceChildren(icon('link', { size: 16 }), s.replacing ? 'Add fresh cookies' : 'Connect');
    }
  }

  /** Ask Facebook whether one account's saved login still works; the list then shows what it said. */
  async function check(a, btn) {
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Checking…';
    }
    try {
      const r = await api('POST', `/api/fb/accounts/${a.id}/check`);
      toast(r?.expiredAt ? `${accountLabel(a)}: that login has expired — add its cookies again` : `${accountLabel(a)}: Facebook says the login still works`, r?.expiredAt ? 'bad' : 'ok');
    } catch (err) {
      if (!(err instanceof AuthError)) toast(err.message, 'bad');
    } finally {
      await load();
    }
  }

  /** The same question for every account at once — silently, and at most once per CHECK_EVERY_MS, so opening the
   *  page, returning to the tab and navigating back all refresh what Facebook says without ever spamming it.
   *  Accounts already marked expired are left alone: only fresh cookies can revive those, and asking again would
   *  spend a visit to re-learn the same answer. */
  async function checkAll() {
    if (!isOnScreen()) return;
    if (Date.now() - s.lastCheckAt < CHECK_EVERY_MS) return;
    s.lastCheckAt = Date.now();
    for (const a of s.accounts.filter((x) => !x.expiredAt)) {
      await api('POST', `/api/fb/accounts/${a.id}/check`).catch(() => null); // one failing says nothing; the next check asks again
    }
    await load();
  }

  async function disconnect(a) {
    const ok = await confirmDialog({
      title: `Disconnect ${accountLabel(a)}?`,
      message: 'That account’s cookies are removed from this server. Routes pointing at it stop posting until you connect it again.',
      confirmText: 'Disconnect',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('DELETE', `/api/fb/accounts/${a.id}`);
      toast('Facebook account disconnected', 'ok');
    } catch (err) {
      if (!(err instanceof AuthError)) toast(err.message, 'bad');
    }
    await load();
  }

  async function post() {
    const text = postBox.value.trim();
    if (!text) {
      postError.hidden = false;
      postError.textContent = 'Write something to post.';
      return;
    }
    if (!s.selected) {
      postError.hidden = false;
      postError.textContent = 'Connect a Facebook account first.';
      return;
    }
    s.postBusy = true;
    postBtn.disabled = true;
    postBtn.replaceChildren(icon('send', { size: 16 }), 'Posting…');
    postError.hidden = true;
    postResult.hidden = true;
    try {
      const payload = { text, privacy: audienceSel.value || null, aiLabel: aiBox.checked, accountId: s.selected };
      if (s.files.length) {
        const small = s.files.filter((f) => f.size <= STREAM_OVER_BYTES);
        const big = s.files.filter((f) => f.size > STREAM_OVER_BYTES);
        if (small.length) payload.photos = await Promise.all(small.map(async (f) => ({ name: f.name, base64: await readAsBase64(f) })));
        const ids = [];
        for (const f of big) ids.push(await streamMedia(f)); // one at a time: two 300MB videos at once would saturate the line
        if (ids.length) payload.media = ids;
      }
      const r = await api('POST', '/api/fb/posts', payload);
      postBox.value = '';
      s.files = [];
      showFiles();
      s.posted = r;
      postResult.hidden = false;
      // an option the composer would not take is reported here rather than hidden behind a success message
      const missed = [];
      if (r.applied?.privacy === false) missed.push('audience');
      if (r.applied?.aiLabel === false) missed.push('AI label');
      postResult.replaceChildren(
        el('span', { class: 'amzn-sec__ok', text: `Posted to ${accountLabel(current())}.` }),
        ...(r.url ? [el('a', { href: r.url, target: '_blank', rel: 'noreferrer', text: ' View it' })] : []),
        ...(missed.length ? [el('span', { class: 'hint hint--warn', text: ` Facebook posted it with its own ${missed.join(' and ')} setting — the one you chose did not take.` })] : []),
      );
      toast('Posted to Facebook', 'ok');
    } catch (err) {
      if (!(err instanceof AuthError)) {
        postError.hidden = false;
        postError.textContent = err.message;
        await load(); // a post that came back with the login gone has marked the account: let the list show it
      }
    } finally {
      s.postBusy = false;
      postBtn.disabled = !s.selected;
      postBtn.replaceChildren(icon('send', { size: 16 }), 'Post to Facebook');
    }
  }

  // The page owns what the owner is typing in, so the dashboard's background refresh leaves it alone — but the
  // SERVER keeps changing underneath it (a keep-alive visit marks a login gone, a forwarded post succeeds or
  // fails somewhere else). So the list re-reads itself quietly while this page is the one on screen: only the
  // cards, the status chips and the composer header change — never the boxes being typed in.
  const isOnScreen = () => typeof location !== 'undefined' && location.hash.startsWith('#/social') && !document.hidden;
  const refresh = () => {
    if (!isOnScreen()) return;
    load();
    checkAll(); // throttled inside: asks Facebook only when the last ask is older than CHECK_EVERY_MS
  };
  const refreshTimer = setInterval(refresh, 30_000);
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('hashchange', refresh);
  teardownPage = () => {
    clearInterval(refreshTimer);
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('hashchange', refresh);
  };

  // ---- API access: the same endpoints this page uses, for other projects -----------------------------------------

  const TOKEN_PLACEHOLDER = '<the API token>';
  const ID_PLACEHOLDER = '<account id>';
  // The token is the server's, not something typed here: the first sign-in created it and GET /api/token hands it
  // to the page, so every sample below is copy-paste-ready from the moment the page loads. The field shows it,
  // copies it, and can make a fresh one when it leaks.
  let apiToken = '';
  const apiTokenBox = el('input', { type: 'text', readOnly: true, 'aria-label': 'API token', value: TOKEN_PLACEHOLDER });
  const showToken = () => {
    apiTokenBox.value = apiToken || TOKEN_PLACEHOLDER;
    drawApi();
  };
  api('GET', '/api/token')
    .then((r) => {
      apiToken = String(r?.token ?? '');
      showToken();
    })
    .catch(() => {
      /* the page still works; the samples keep the placeholder until a reload */
    });

  const copyTokenBtn = el(
    'button',
    { class: 'btn btn--sm', type: 'button', 'aria-label': 'Copy the API token', onclick: (e) => copy(apiToken || TOKEN_PLACEHOLDER, e.currentTarget, 'Token copied') },
    icon('copy', { size: 13 }),
    'Copy',
  );
  const regenTokenBtn = el('button', {
    class: 'btn btn--sm',
    type: 'button',
    'aria-label': 'Make a new API token',
    onclick: async () => {
      const ok = await confirmDialog({ title: 'Make a new API token?', message: 'Commands carrying the current token stop working the moment you do. The samples here switch to the new one.', confirmText: 'Make a new token', danger: true });
      if (!ok) return;
      try {
        const r = await api('POST', '/api/token/regenerate');
        apiToken = String(r?.token ?? apiToken);
        showToken();
        toast('New token made — copy it into your projects', 'ok');
      } catch {
        toast('Could not make a new token', 'bad');
      }
    },
    text: 'New token',
  });

  // A sample is built as coloured segments — the shell sees plain text to copy, the eye sees a syntax:
  // muted for the plumbing, mint for the names (keys, header names), sky for the target URL, amber for
  // the literals (methods, numbers, booleans), plain text for the values themselves.
  const seg = (cls, text) => ({ cls, text });
  const segText = (segs) => segs.map((s) => s.text).join('');

  const jsonSegs = (body) => {
    const out = [seg(null, '{')];
    Object.entries(body).forEach(([k, v], i) => {
      if (i) out.push(seg(null, ','));
      out.push(seg('name', `"${k}"`), seg(null, ':'));
      out.push(typeof v === 'string' ? seg(null, `"${v}"`) : seg('lit', JSON.stringify(v)));
    });
    out.push(seg(null, '}'));
    return out;
  };

  const curlSegs = (method, path, body, token, noAuth = false) => {
    const lines = [[seg('syn', 'curl -X '), seg('lit', method), seg('syn', ' '), seg('url', `${location.origin}${path}`)]];
    if (!noAuth) {
      lines.push([seg('syn', '     -H '), seg('name', '"Authorization:'), seg(null, ` Bearer ${token}"`)]);
      if (method !== 'GET') lines.push([seg('syn', '     -H '), seg('name', '"Content-Type:'), seg(null, ' application/json"')]);
    }
    if (body) lines.push([seg('syn', "     -d '"), ...jsonSegs(body), seg('syn', "'")]);
    // one argument per line, each continued with a backslash: the shape curl's own docs use, and the only
    // shape a long command stays readable in — a single line runs off the screen and off the eye
    return lines.map((line, i) => (i < lines.length - 1 ? [...line, seg('syn', ' \\\n')] : line));
  };

  const ENDPOINTS = [
    {
      method: 'GET',
      path: '/api/fb/accounts',
      body: null,
      what: 'Every connected Facebook account: its id, whose login it is, the name you gave it, its default audience and AI label, and whether the login is marked expired or was last confirmed alive. These ids are what the other endpoints take — in the path for the per-account calls, as accountId for a post.',
    },
    {
      method: 'POST',
      path: '/api/fb/accounts',
      body: { cookie: 'c_user=…; xs=…; …', label: 'Shop page' },
      what: 'Connect a Facebook login: the Cookie header from a signed-in browser, checked against Facebook before it is stored. Answers the account’s status plus its new id. The label is optional and must be different from every other account’s.',
      params: [
        { name: 'cookie', type: 'string · required', allowed: 'the Cookie header of a signed-in browser — must include c_user; a { name: value } object or a list of { name, value } works too', omitted: 'the call is refused (400)' },
        { name: 'label', type: 'string · optional', allowed: 'up to 60 characters, different from every other account’s', omitted: 'the account is named after its login, or its user id' },
      ],
    },
    {
      method: 'PUT',
      path: `/api/fb/accounts/${ID_PLACEHOLDER}/defaults`,
      body: { privacy: 'friends', aiLabel: false },
      what: 'How posts to the account in the path look by default — the audience (public, friends, only-me, everyone, or null for not set) and the AI label. Forwarded route posts and posts through the API both use them.',
      params: [
        { name: 'privacy', type: 'string · optional', allowed: 'public · friends · only-me · everyone · null', omitted: 'stored as not set — posts then go out with Facebook’s own audience' },
        { name: 'aiLabel', type: 'boolean · optional', allowed: 'true · false · null', omitted: 'left as it was; null clears it' },
      ],
    },
    {
      method: 'POST',
      path: `/api/fb/accounts/${ID_PLACEHOLDER}/cookies`,
      body: { cookie: 'c_user=…; xs=…; …' },
      what: 'Refresh that account’s cookies in place — the fix for a login that came back expired. The account keeps its id, name and defaults, so posts naming it keep working; the paste is verified against Facebook before it is stored.',
      params: [{ name: 'cookie', type: 'string · required', allowed: 'a fresh Cookie header — must include c_user; verified against Facebook before it is stored', omitted: 'the call is refused (400)' }],
    },
    {
      method: 'POST',
      path: `/api/fb/accounts/${ID_PLACEHOLDER}/check`,
      body: null,
      what: 'Ask Facebook right now whether that account’s login still works — no body needed, the id is in the path. A good check clears the expired mark and stamps when Facebook last answered; a gone one sets it.',
    },
    {
      method: 'DELETE',
      path: `/api/fb/accounts/${ID_PLACEHOLDER}`,
      body: null,
      what: 'Remove that account and its cookies from this server. Answers the same account list GET /api/fb/accounts does.',
    },
    {
      method: 'POST',
      path: '/api/fb/posts',
      body: { text: 'Hello from my other app', accountId: ID_PLACEHOLDER, privacy: 'friends', aiLabel: false },
      what: 'The post itself — to the profile for real. Up to 5000 characters, with optional privacy/aiLabel overrides for this one post, small photos as base64 ("photos"), or staged media ids ("media"). The accountId picks which connected profile gets it; with one account connected it may be left out, with several it is required — pass an account’s id from GET /api/fb/accounts.',
      params: [
        { name: 'text', type: 'string · optional', allowed: 'up to 5000 characters', omitted: 'a test sentence goes out instead' },
        { name: 'privacy', type: 'string · optional', allowed: 'public · friends · only-me · everyone · null', omitted: 'the account’s stored default applies — change it with PUT …/defaults' },
        { name: 'aiLabel', type: 'boolean · optional', allowed: 'true · false', omitted: 'the account’s stored default applies' },
        { name: 'photos', type: 'array · optional', allowed: 'up to 4 × { name, base64 } — photo or video formats, each file up to 8MB', omitted: 'the post carries no attachment' },
        { name: 'media', type: 'array · optional', allowed: 'ids returned by POST /api/fb/media — the way big files ride along', omitted: 'no staged files are attached' },
        { name: 'accountId', type: 'string · optional', allowed: 'an account id from GET /api/fb/accounts', omitted: 'your single connected account — required once more than one is connected' },
      ],
    },
    {
      method: 'POST',
      path: '/api/fb/media',
      body: null,
      codeSegs: (origin, token) => [
        [seg('syn', 'curl -X '), seg('lit', 'POST'), seg('syn', ' '), seg('url', `${origin}/api/fb/media`), seg('syn', ' \\\n')],
        [seg('syn', '     -H '), seg('name', '"Authorization:'), seg(null, ` Bearer ${token}"`), seg('syn', ' \\\n')],
        [seg('syn', '     -H '), seg('name', '"content-type:'), seg(null, ' application/octet-stream"'), seg('syn', ' \\\n')],
        [seg('syn', '     -H '), seg('name', '"x-fb-media-name:'), seg(null, ' clip.mp4"'), seg('syn', ' \\\n')],
        [seg('syn', '     --data-binary '), seg(null, '@clip.mp4')],
      ],
      what: 'Stage a big photo or video (up to 500MB) that is too large for base64 inside JSON: the file is the raw request body and its name rides in the x-fb-media-name header. The answer carries the id a post refers to in "media"; staged files are kept for 6 hours and belong to no account — one staged file can be posted to any connected account.',
      params: [
        { name: 'x-fb-media-name', type: 'header · required', allowed: 'a file name with a photo or video extension', omitted: 'the call is refused (400)' },
        { name: 'content-type', type: 'header · optional', allowed: 'application/octet-stream', omitted: 'ignored — the body is read as raw bytes either way' },
        { name: 'body', type: 'raw file · required', allowed: 'the file’s bytes, up to 500MB — not JSON, not base64', omitted: 'the call is refused (400)' },
      ],
    },
    { method: 'GET', path: '/healthz', body: null, noAuth: true, what: 'Server health check. No auth needed.' },
  ];

  async function copy(text, button, done) {
    const ok = await copyText(text);
    toast(ok ? done : 'Couldn’t copy. Select the text and copy it by hand.', ok ? 'ok' : 'bad');
    if (ok && button) {
      // the button's own first look, held once: a second click inside the restore delay must not
      // "remember" Copied as what to come back to
      if (!button.__copyFrom) button.__copyFrom = [...button.childNodes];
      button.replaceChildren(icon('check', { size: 16 }), 'Copied');
      setTimeout(() => button.replaceChildren(...button.__copyFrom), 1600);
    }
  }

  // The parameter reference under a sample: every field the endpoint reads, what it accepts, and what happens
  // when a caller leaves it out — the facts the server enforces, in one place, next to the command that sends them.
  function paramTable(params) {
    return el(
      'div',
      { class: 'az-api__scroll' },
      el(
        'table',
        { class: 'az-api__params' },
        el('thead', {}, el('tr', {}, ...['Parameter', 'Type', 'Allowed', 'If left out'].map((h) => el('th', { text: h })))),
        el(
          'tbody',
          {},
          ...params.map((p) =>
            el(
              'tr',
              {},
              el('td', {}, el('code', { text: p.name })),
              el('td', {}, p.type),
              el('td', {}, p.allowed),
              el('td', {}, p.omitted),
            ),
          ),
        ),
      ),
    );
  }

  function apiRow(ep, token, id) {
    // the picked account's id fills the placeholder wherever it sits — in a body value, or in the path itself
    const fill = (v) => String(v).split(ID_PLACEHOLDER).join(id);
    const path = fill(ep.path);
    const body = ep.body ? Object.fromEntries(Object.entries(ep.body).map(([k, v]) => [k, fill(v)])) : null;
    const lines = ep.codeSegs ? ep.codeSegs(location.origin, token) : curlSegs(ep.method, path, body, token, ep.noAuth);
    const code = lines.map(segText).join('');
    const copyBtn = el(
      'button',
      { class: 'btn btn--sm', type: 'button', 'aria-label': `Copy curl for ${ep.path}`, onclick: (e) => copy(code, e.currentTarget, 'cURL copied') },
      icon('copy', { size: 14 }),
      'cURL',
    );
    return el(
      'details',
      { class: 'az-api__row' },
      el('summary', {}, el('span', { class: `az-api__m az-api__m--${ep.method.toLowerCase()}`, text: ep.method }), el('code', { text: ep.path }), el('span', { class: 'az-api__what', text: ep.what })),
      el(
        'div',
        { class: 'az-api__code' },
        el(
          'pre',
          {},
          el(
            'code',
            {},
            ...lines.map((line) => el('span', {}, ...line.map((sg) => el('span', { class: sg.cls ? `az-api__${sg.cls}` : undefined, text: sg.text })))),
          ),
        ),
        copyBtn,
      ),
      ep.params ? paramTable(ep.params) : null,
    );
  }

  const apiIntro = (token, id) =>
    el(
      'p',
      { class: 'az-api__intro' },
      'Send your API token as a bearer header — ',
      el('code', { text: 'Authorization: Bearer ' + token }),
      ' — and the endpoints return JSON; the base URL is this page’s address, ',
      el('code', { text: location.origin }),
      '. Every call names the profile it is about: a post takes ',
      el('code', { text: 'accountId' }),
      ' in its body, the per-account calls carry the account’s id ',
      el('code', { text: 'in the path' }),
      ' — and one token covers every connected account. The samples below already carry ',
      id === ID_PLACEHOLDER ? 'the picked account’s id once you pick one above' : `the picked account’s id (${id})`,
      '; the buttons below copy the others. A staged media file belongs to no account: its id posts to any of them. Posts go out through a real browser on this server, so they take a few seconds.',
    );

  /** One button per connected account: its label, and its id on the clipboard. */
  const accountChips = () =>
    s.accounts.length
      ? el(
          'div',
          { class: 'row' },
          el('span', { class: 'hint', text: 'Accounts:' }),
          ...s.accounts.map((a) =>
            el(
              'button',
              { class: 'btn btn--sm', type: 'button', title: a.id, 'aria-label': `Copy the id of ${accountLabel(a)}`, onclick: (e) => copy(a.id, e.currentTarget, 'Account id copied') },
              el('span', { text: a.id === s.selected ? `${accountLabel(a)} · picked` : accountLabel(a) }),
              icon('copy', { size: 13 }),
            ),
          ),
          el('span', { class: 'hint', text: 'The picked account’s id is already in the samples; these copy the others, to hand to a post yourself.' }),
        )
      : null;

  const apiHost = el('div', {});

  let apiDrawnToken = null;
  let apiDrawnId = undefined;
  /** Refill the samples: the server's token (or its placeholder) and the selected account's real id. */
  function drawApi() {
    const token = apiToken || TOKEN_PLACEHOLDER;
    const id = current()?.id ?? ID_PLACEHOLDER;
    // the page re-reads itself every 30s: a refill that changes nothing must not collapse a row the owner has
    // open, or wipe text they are selecting out of a sample
    if (token === apiDrawnToken && id === apiDrawnId) return;
    apiDrawnToken = token;
    apiDrawnId = id;
    const chips = accountChips();
    apiHost.replaceChildren(apiIntro(token, id), ...(chips ? [chips] : []), ...ENDPOINTS.map((ep) => apiRow(ep, token, id)));
  }
  drawApi(); // never an empty panel: placeholders until a token and an account turn up

  function apiSection() {
    return el(
      'section',
      {},
      el('div', { class: 'head' }, el('h2', { class: 'head__title', text: 'API' }), el('span', { class: 'head__note', text: 'Call these from your own projects' })),
      el(
        'div',
        { class: 'az-api' },
        el(
          'div',
          { class: 'field' },
          el('span', { text: 'API token' }),
          el('div', { class: 'row row--token' }, apiTokenBox, copyTokenBtn, regenTokenBtn),
          el('span', { class: 'hint', text: 'Your other projects call the API with this token as "Authorization: Bearer …" — every sample below already carries it. It was created when you first signed in; "New token" replaces it at once if it ever leaks.' }),
        ),
        apiHost,
      ),
    );
  }

  load().then(() => checkAll()); // a page that just opened asks Facebook right away, not only on the next tick

  return el(
    'div',
    { class: 'stage social-page' },
    el(
      'section',
      { class: 'setup' },
      el('div', { class: 'setup__badge' }, icon('social', { size: 24 })),
      el('h2', { class: 'setup__title', text: 'Post to your Facebook profile' }),
      el('p', { class: 'setup__text', text: 'Connect Facebook accounts with the cookies from your browser — as many as you post to. Facebook has no official API for a post to a personal profile, so this posts as you, the way the Amazon short links use your Associates login.' }),
    ),
    el(
      'section',
      { class: 'rail', 'aria-label': 'Facebook' },
      el('div', { class: 'rail__sec' }, el('div', { class: 'rail__head' }, el('h2', { class: 'rail__title', text: 'Facebook accounts' })), body),
      el(
        'details',
        { class: 'rail__note' },
        el('summary', { text: 'How do I get my Facebook cookies?' }),
        el('p', { text: 'Sign in to facebook.com in your browser. Open the developer tools (F12), the Network tab, refresh the page, click the first request, and copy the whole value of the “Cookie” request header — it starts with c_user= and xs=.' }),
        el('p', { text: 'Those cookies are your login: treat them like a password. They are stored encrypted here and used only to post as you.' }),
      ),
    ),
    apiSection(),
  );
}