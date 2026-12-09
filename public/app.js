// Telegram Auto-Forward dashboard: screens. (API/state in core.js, helpers in ui.js, dialog flows in dialogs.js.)
import { AuthError, api, forceNextRender, refresh, setAuthLostHandler, setRenderer, startPolling, stopPolling, store } from './core.js';
import { amazonView, resetAmazon } from './amazon.js';
import { applyLive, noticeForwarded, startLive, stopLive } from './live.js';
import { socialView, resetSocial } from './social.js';
import { openAddAccount, openApiSetup, openManualApi, openProtectionSettings, openRouteEditor } from './dialogs.js';
import { openRelaySettings } from './relaySettings.js';
import { ago, avatar, clockTime, confirmDialog, el, fmtDuration, hue, icon, menu, num, plural, promptDialog, secs, themeSwitch, toast } from './ui.js';

const app = document.getElementById('app');

/** Run an action, say what happened, and catch up with the server. */
async function act(fn, success) {
  try {
    await fn();
    if (success) toast(success, 'ok');
  } catch (err) {
    if (!(err instanceof AuthError)) toast(err.message, 'bad');
  }
  refresh();
}

const kindOf = (a) => a.kind ?? (a.ok ? 'sent' : 'failed');

// ---------------------------------------------------------------------------------------------------------------------
// sign-in gate
// ---------------------------------------------------------------------------------------------------------------------

// What was being composed when the session slipped away: re-signing must not eat the message.
const DRAFT_KEY = 'autoforward.draft';
const POST_BOX = 'textarea[aria-label="Post text"]';
const AUTH_LOST_HINT =
  "The server did not accept this browser's session cookie — the sign-in it holds was issued by another browser or has lapsed. Sign in again; whatever you were composing is kept.";

function stashDraft() {
  try {
    const box = document.querySelector(POST_BOX);
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ route: location.hash || '#/', text: box ? box.value : null }));
  } catch {}
}

function restoreDraft() {
  let d = null;
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    sessionStorage.removeItem(DRAFT_KEY);
    d = raw ? JSON.parse(raw) : null;
  } catch {}
  if (!d || !d.text) return;
  if (d.route && d.route !== (location.hash || '#/')) location.hash = d.route;
  let tries = 0;
  const fill = () => {
    const box = document.querySelector(POST_BOX);
    if (box) {
      box.value = d.text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    } else if (tries++ < 40) requestAnimationFrame(fill);
  };
  fill();
}

function showLogin(message) {
  stopPolling();
  stopLive();
  signedIn = false;
  mounted = null;
  resetAmazon();
  resetSocial();
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  const userBox = el('input', { type: 'text', placeholder: 'User ID', autocomplete: 'username', autofocus: true, 'aria-label': 'User ID' });
  const passBox = el('input', { type: 'password', placeholder: 'Password', autocomplete: 'current-password', 'aria-label': 'Password' });
  const error = el('p', { class: 'err', role: 'alert', text: message ?? '' });
  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          await api('POST', '/api/session', { userId: userBox.value.trim(), password: passBox.value });
          await start();
          restoreDraft();
        } catch (err) {
          error.textContent = err.message;
        }
      },
    },
    userBox,
    passBox,
    error,
    el('button', { class: 'btn btn--primary', type: 'submit' }, icon('lock', { size: 17 }), 'Unlock'),
  );
  forceNextRender();
  app.replaceChildren(
    el(
      'main',
      { class: 'gate' },
      el(
        'div',
        { class: 'gate__card' },
        el('div', { class: 'brand__mark brand__mark--lg' }, icon('send', { size: 28 })),
        el('h1', { class: 'gate__title', text: 'Unlock your dashboard' }),
        el('p', { class: 'muted' }, 'Use the user ID and password the server was configured with: DASHBOARD_USER and DASHBOARD_PASSWORD in its ', el('code', { text: '.env' }), ' — on a dashboard served by the Android app that is the pair shown in the app’s settings (a build may bundle them). In development they are also printed in the terminal.'),
        form,
        el('div', { class: 'gate__theme' }, themeSwitch()),
      ),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// the page
// ---------------------------------------------------------------------------------------------------------------------

let held = false;
let signedIn = false;
let mounted = null; // which page is on screen: 'forward', 'amazon', or 'social'
const currentView = () => (location.hash === '#/amazon' ? 'amazon' : location.hash === '#/social' ? 'social' : 'forward');
const lastForwarded = new Map(); // route id → forwarded count at the previous render: a rise is a forward the live feed may have missed

function renderMain() {
  if (document.querySelector('.menu--open')) {
    held = true; // don't pull an open menu out from under the user; catch up when it closes
    return;
  }
  if (currentView() === 'amazon') {
    // This page owns its state (a half-typed message, the results) and doesn't depend on the polled data,
    // so once it's on screen the background refresh leaves it alone.
    if (mounted === 'amazon') return;
    mounted = 'amazon';
    app.replaceChildren(el('div', { class: 'app' }, topBar('amazon'), amazonView()));
    return;
  }
  if (currentView() === 'social') {
    // Same as above: the Social page keeps the cookies and the post result, so the background refresh leaves it alone.
    if (mounted === 'social') return;
    mounted = 'social';
    app.replaceChildren(el('div', { class: 'app' }, topBar('social'), socialView()));
    return;
  }
  mounted = 'forward';
  const key = document.activeElement?.dataset?.key;
  app.replaceChildren(page());
  if (key) app.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  applyLive(app); // the redraw starts every route from nothing: bring back what is busy or on its way
}

window.addEventListener('hashchange', () => {
  if (!signedIn) return;
  mounted = null;
  renderMain();
  window.scrollTo({ top: 0 });
});
window.addEventListener('tgfwd:menu-closed', () => {
  if (held) {
    held = false;
    renderMain();
  }
});

/** The brand, the sections, and the theme / lock controls. `view` is the section being shown. */
function topBar(view) {
  const tab = (id, href, ico, label) => el('a', { class: 'tab', href, 'aria-current': view === id ? 'page' : null }, icon(ico, { size: 17 }), el('span', { text: label }));
  return el(
    'header',
    { class: 'top' },
    el('div', { class: 'brand' }, el('span', { class: 'brand__mark' }, icon('send', { size: 19 })), el('span', { class: 'brand__name' }, el('span', { class: 'brand__tg', text: 'Telegram ' }), 'Auto-Forward')),
    el('nav', { class: 'tabs', 'aria-label': 'Sections' }, tab('forward', '#/', 'send', 'Forwarding'), tab('amazon', '#/amazon', 'tag', 'Amazon links'), tab('social', '#/social', 'social', 'Social')),
    el('span', { class: 'top__spacer' }),
    themeSwitch(),
    el(
      'button',
      {
        class: 'btn btn--sm',
        type: 'button',
        onclick: async () => {
          await api('DELETE', '/api/session').catch(() => {});
          showLogin();
        },
      },
      icon('lock', { size: 16 }),
      el('span', { class: 'btn__label', text: 'Lock' }),
    ),
  );
}

function page() {
  const { setup } = store.state;
  return el(
    'div',
    { class: 'app' },
    topBar('forward'),
    hero(),
    el('div', { class: 'layout' }, el('main', { class: 'stage' }, setup.apiConfigured ? null : setupCard(), routesSection(), activitySection()), rail()),
  );
}

// ---- hero: the status, in words -----------------------------------------------------------------------------------

function heroStatus() {
  const { setup, accounts, rules } = store.state;
  const lastSent = store.activity.find((a) => kindOf(a) === 'sent');

  if (!setup.apiConfigured) return { tone: 'idle', title: 'Connect this app to Telegram.', sub: 'It takes one quick setup. After that you can add your accounts.' };
  if (!accounts.length) return { tone: 'idle', title: 'Add your first Telegram account.', sub: 'Scan a QR code or sign in with a phone number. You can connect as many accounts as you like.' };

  const loggedOut = accounts.filter((a) => a.status.state === 'logged_out');
  if (loggedOut.length) {
    return { tone: 'bad', title: loggedOut.length === 1 ? `${loggedOut[0].label} needs to log in again.` : `${loggedOut.length} accounts need to log in again.`, sub: 'Telegram ended the session. Choose “Log in again” from the account’s menu.' };
  }
  const cooling = accounts.find((a) => a.antiban?.cooldownUntil);
  if (cooling) {
    return { tone: 'warn', title: `${cooling.label} is waiting out a Telegram limit.`, sub: `${cooling.antiban.cooldownReason}. Sending resumes in about ${fmtDuration(cooling.antiban.cooldownUntil - Date.now())}.` };
  }
  const down = accounts.find((a) => a.status.state === 'offline' || a.status.state === 'error');
  if (down) return { tone: 'bad', title: `${down.label} can’t reach Telegram.`, sub: down.status.error ?? 'It keeps retrying in the background.' };
  if (accounts.some((a) => a.status.state === 'connecting')) return { tone: 'idle', title: 'Connecting to Telegram…', sub: 'Accounts reconnect one after another, a few seconds apart.' };

  if (!rules.length) return { tone: 'ok', title: 'Your accounts are connected.', sub: 'Create a route to start forwarding messages.' };
  const active = rules.filter((r) => r.enabled);
  if (!active.length) return { tone: 'idle', title: 'All routes are switched off.', sub: 'Turn one on to start forwarding.' };
  if (!accounts.some((a) => a.status.state === 'online')) return { tone: 'idle', title: 'Nothing is running right now.', sub: 'Every account is paused.' };

  const owners = new Set(active.map((r) => r.accountId));
  return {
    tone: 'ok',
    title: `Forwarding on ${plural(active.length, 'route')} across ${plural(owners.size, 'account')}.`,
    sub: lastSent ? `The last message went out ${ago(lastSent.ts)}.` : 'Waiting for the first message.',
  };
}

function hero() {
  const h = heroStatus();
  return el('section', { class: 'hero', 'aria-live': 'polite' }, el('div', { class: 'hero__line' }, el('span', { class: `dot dot--${h.tone}`, 'aria-hidden': 'true' }), el('h1', { class: 'hero__title', text: h.title })), el('p', { class: 'hero__sub', text: h.sub }));
}

// ---- first-run setup ------------------------------------------------------------------------------------------------

function setupCard() {
  return el(
    'section',
    { class: 'setup' },
    el('div', { class: 'setup__badge' }, icon('link', { size: 24 })),
    el('h2', { class: 'setup__title', text: 'Register this app with Telegram' }),
    el('p', { class: 'setup__text', text: 'Telegram needs every app registered once, and that is where an “app ID and hash” come from. Sign in with your phone number and it is done for you, with nothing to copy or paste.' }),
    el(
      'div',
      { class: 'setup__actions' },
      el('button', { class: 'btn btn--primary', type: 'button', text: 'Set up automatically', onclick: openApiSetup }),
      el('button', { class: 'btn', type: 'button', text: 'Enter details manually', onclick: openManualApi }),
    ),
    el('p', { class: 'setup__fine', text: 'Only you, the person running this server, do this, and only once. Everyone who logs in afterwards uses a QR code or their phone number.' }),
  );
}

// ---- routes -------------------------------------------------------------------------------------------------------------

function routesSection() {
  const { rules, accounts } = store.state;
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const head = el(
    'div',
    { class: 'head' },
    el('h2', { class: 'head__title', text: 'Routes' }),
    el('button', { class: 'btn btn--primary', type: 'button', disabled: accounts.length === 0, onclick: () => openRouteEditor(), 'data-key': 'new-route' }, icon('plus', { size: 17 }), 'New route'),
  );

  let body;
  if (rules.length) body = el('div', { class: 'routes' }, rules.map((r) => routeCard(r, byId.get(r.accountId))));
  else if (accounts.length) {
    body = el(
      'div',
      { class: 'empty' },
      el('div', { class: 'empty__icon' }, icon('send', { size: 24 })),
      el('p', { class: 'empty__title', text: 'No routes yet' }),
      el('p', { class: 'empty__text', text: 'A route sends messages from the chats you pick to the chats you choose, using one of your accounts.' }),
      el('button', { class: 'btn btn--primary', type: 'button', onclick: () => openRouteEditor() }, icon('plus', { size: 17 }), 'Create a route'),
    );
  } else {
    body = el(
      'div',
      { class: 'empty' },
      el('div', { class: 'empty__icon' }, icon('user', { size: 24 })),
      el('p', { class: 'empty__title', text: 'Add an account first' }),
      el('p', { class: 'empty__text', text: store.state.setup.apiConfigured ? 'Routes belong to an account. Add one, then create your first route here.' : 'Finish connecting this app to Telegram above, then add an account.' }),
      el('button', { class: 'btn btn--primary', type: 'button', disabled: !store.state.setup.apiConfigured, onclick: openAddAccount }, icon('plus', { size: 17 }), 'Add account'),
    );
  }
  return el('section', {}, head, body);
}

function chipList(chats) {
  const shown = chats.slice(0, 3);
  const rest = chats.length - shown.length;
  return el(
    'div',
    { class: 'ends' },
    shown.map((c) => el('span', { class: 'chip', title: c.title }, avatar(c.id, c.title, 'sm'), el('span', { class: 'chip__t', text: c.title }))),
    rest > 0 ? el('span', { class: 'chip chip--more', title: chats.slice(3).map((c) => c.title).join(', '), text: `and ${rest} more` }) : null,
  );
}

/**
 * The route's account hears nothing from its source, but another account does: the chat (a bot, usually) was only ever
 * opened from that other account. Say so, and offer the fix. The server checks the other account can see every chat.
 */
function routeHint(r, account) {
  const h = r.hint;
  const here = account?.label ?? 'this account';
  const problem = el('p', { class: 'err', role: 'alert' });
  const buttons = [];
  const choose = (keepPosting, done) => async () => {
    buttons.forEach((b) => (b.disabled = true));
    problem.textContent = '';
    try {
      await api('POST', `/api/rules/${r.id}/move`, { accountId: h.accountId, keepPosting });
      toast(done, 'ok');
      refresh();
    } catch (err) {
      buttons.forEach((b) => (b.disabled = false));
      if (!(err instanceof AuthError)) problem.textContent = err.message;
    }
  };
  // Both choices keep the route working; they differ in which account posts. The first needs nothing new in Telegram.
  const split = el('button', { class: 'btn btn--sm btn--primary', type: 'button', text: `Read on ${h.label}, post with ${here}`, onclick: choose(true, `Now read on ${h.label}, posted by ${here}`) });
  const whole = el('button', { class: 'btn btn--sm', type: 'button', text: `Move the whole route to ${h.label}`, onclick: choose(false, `Route moved to ${h.label}`) });
  buttons.push(split, whole);
  return el(
    'div',
    { class: 'route__hint', role: 'note' },
    el('p', {}, el('strong', { text: h.chat.title || `chat ${h.chat.id}` }), ` is writing to ${h.label}, but this route reads on ${here}, which has received nothing from it. That is why nothing is forwarded.`),
    el('div', { class: 'route__hint-actions' }, split, whole),
    el('p', { class: 'route__hint-or', text: `The first keeps posting with ${here} (it copies each message across); the second needs ${h.label} to be able to see the destination chats too.` }),
    problem,
  );
}

/** The name a route's Facebook account is shown under: the owner's own name for it, else Facebook's. */
function fbAccountName(id) {
  const a = (store.state.facebook?.accounts ?? []).find((x) => x.id === id);
  return a?.label || a?.name || 'a Facebook account';
}

/** "→ Other account": the account that posts this route's copies, when it is not the one that reads. */
function poster(accountId) {
  const a = store.state.accounts.find((x) => x.id === accountId);
  return el('span', { class: 'route__via', title: `${a?.label ?? 'Another account'} posts the copies` }, icon('arrow', { size: 14 }), avatar(accountId, a?.label ?? '?', 'sm'), el('span', { text: a?.label ?? 'Unknown account' }));
}

function routeCard(r, account) {
  const f = r.filters;
  if (lastForwarded.has(r.id) && r.stats.forwarded > lastForwarded.get(r.id)) noticeForwarded(r.id); // only matters when the live feed is not connected
  lastForwarded.set(r.id, r.stats.forwarded);

  const names = (list) => list.map((c) => c.title).join(', ');
  const auto = `${names(r.sources)} → ${names(r.destinations)}`;
  const named = r.name.replace(/\s+/g, '') !== auto.replace(/\s+/g, '');

  const tags = [
    f.include.length ? el('span', { class: 'tag', title: f.include.join(', '), text: `Contains ${f.include.slice(0, 3).join(', ')}${f.include.length > 3 ? '…' : ''}` }) : null,
    f.exclude.length ? el('span', { class: 'tag tag--skip', title: f.exclude.join(', '), text: `Skips ${f.exclude.slice(0, 3).join(', ')}${f.exclude.length > 3 ? '…' : ''}` }) : null,
    f.content !== 'all' ? el('span', { class: 'tag tag--plain', text: f.content === 'text' ? 'Text only' : 'Media only' }) : null,
    r.convertAmazon
      ? el('span', { class: 'tag tag--amazon', title: r.linkStyle === 'short' ? 'Amazon links in these messages are replaced with short links (amzn.to) made with your Amazon account' : 'Amazon links in these messages are replaced with your affiliate links' }, icon('amazon', { size: 15 }), r.linkStyle === 'short' ? 'Amazon links → short links' : 'Amazon links → your tag')
      : null,
    r.facebookAccount
      ? el('span', { class: 'tag tag--plain', title: `The text of these messages is also posted to ${fbAccountName(r.facebookAccount)}` }, icon('social', { size: 15 }), '→ Facebook')
      : null,
  ].filter(Boolean);

  const toggle = el('input', {
    type: 'checkbox',
    checked: r.enabled,
    'aria-label': `Route ${r.name} is on`,
    'data-key': `route-on-${r.id}`,
    onchange: (e) => act(() => api('PATCH', `/api/rules/${r.id}`, { enabled: e.target.checked }), e.target.checked ? 'Route turned on' : 'Route turned off'),
  });

  return el(
    'article',
    { class: 'route', 'data-on': String(r.enabled), 'data-rule': r.id },
    el(
      'div',
      { class: 'route__top' },
      el(
        'span',
        { class: 'route__owner' },
        avatar(account?.id ?? r.accountId, account?.label ?? '?', 'sm'),
        el('span', { text: account?.label ?? 'Unknown account' }),
        r.destAccountId ? poster(r.destAccountId) : null,
      ),
      el('span', { class: 'tag tag--plain', text: r.mode === 'copy' ? 'Copy' : 'Forward' }),
      el('span', { class: 'route__spacer' }),
      el('label', { class: 'switch', title: r.enabled ? 'Turn this route off' : 'Turn this route on' }, toggle, el('span', { class: 'switch__track' })),
      menu({
        label: `Actions for route ${r.name}`,
        key: `route-menu-${r.id}`,
        items: [
          { icon: 'pencil', text: 'Edit route', onclick: () => openRouteEditor(r) },
          {
            icon: 'trash',
            text: 'Delete route',
            danger: true,
            onclick: async () => {
              const ok = await confirmDialog({ title: 'Delete this route?', message: `“${r.name}” stops forwarding straight away. Messages it already sent stay where they are.`, confirmText: 'Delete route', danger: true });
              if (ok) act(() => api('DELETE', `/api/rules/${r.id}`), 'Route deleted');
            },
          },
        ],
      }),
    ),
    named ? el('p', { class: 'route__name', text: r.name }) : null,
    el(
      'div',
      { class: `flow${r.convertAmazon ? ' flow--convert' : ''}` },
      chipList(r.sources),
      el(
        'div',
        { class: `wire${r.convertAmazon ? ' wire--convert' : ''}`, 'aria-hidden': 'true' },
        el('span', { class: 'wire__line' }),
        el('span', { class: 'wire__label', text: r.mode === 'copy' ? 'copy' : 'forward' }),
        // in the middle of the way between the chats: this is where the links change
        r.convertAmazon ? el('span', { class: 'wire__node', title: 'Amazon links are replaced with your affiliate links here' }, icon('amazon', { size: 28 })) : null,
        el('span', { class: 'wire__head' }, icon('arrow', { size: 16 })),
      ),
      chipList(r.destinations),
    ),
    tags.length ? el('div', { class: 'route__filters' }, tags) : null,
    r.hint ? routeHint(r, account) : null,
    el(
      'div',
      { class: 'route__stats' },
      el('span', {}, el('strong', { text: num(r.stats.forwarded) }), ' forwarded'),
      r.stats.failed ? el('span', { class: 'err' }, el('strong', { text: num(r.stats.failed) }), ' failed') : null,
      el('span', { text: r.stats.lastAt ? `Last message ${ago(r.stats.lastAt)}` : 'Nothing forwarded yet' }),
    ),
  );
}

// ---- activity: a chat ------------------------------------------------------------------------------------------------

function activitySection() {
  const accountLabel = (id) => store.state.accounts.find((a) => a.id === id)?.label ?? '';
  const who = (a) => (a.postedBy ? `${accountLabel(a.accountId)} → ${accountLabel(a.postedBy)}` : accountLabel(a.accountId));
  const head = el('div', { class: 'head' }, el('h2', { class: 'head__title', text: 'Recent activity' }), el('span', { class: 'head__note', text: 'Kept across restarts' }));
  if (!store.activity.length) {
    return el('section', {}, head, el('div', { class: 'empty' }, el('div', { class: 'empty__icon' }, icon('checks', { size: 24 })), el('p', { class: 'empty__title', text: 'Nothing forwarded yet' }), el('p', { class: 'empty__text', text: 'Messages show up here as soon as a route forwards one.' })));
  }
  return el('section', {}, head, el('ol', { class: 'feed' }, store.activity.map((a) => message(a, who(a)))));
}

/** What happened to the Amazon links of a message that went through a route that converts them. */
function amazonNote(amazon) {
  if (!amazon) return null;
  const short = amazon.shortened ?? 0;
  const done = !amazon.converted
    ? null
    : short === 0
      ? `${plural(amazon.converted, 'Amazon link')} converted.`
      : short === amazon.converted
        ? `${plural(amazon.converted, 'Amazon link')} converted to ${amazon.converted === 1 ? 'a short link' : 'short links'}.`
        : `${plural(amazon.converted, 'Amazon link')} converted, ${plural(short, 'as a short link', 'as short links')}.`;
  const left = (amazon.problems ?? []).map((p) => p.note);
  return [done, ...left].filter(Boolean).join(' ') || null;
}

const STATE = {
  sent: (a) => ({ ico: 'checks', text: a.count > 1 ? `${a.count} messages sent` : 'Sent', note: amazonNote(a.amazon) }),
  held: (a) => ({ ico: 'clock', text: 'Waiting', note: a.error }),
  dropped: (a) => ({ ico: 'ban', text: 'Dropped', note: a.error }),
  failed: (a) => ({ ico: 'alert', text: 'Failed', note: a.error }),
};

function message(a, account) {
  const kind = kindOf(a);
  const st = (STATE[kind] ?? STATE.failed)(a);
  const media = a.preview === '[media]';
  return el(
    'li',
    { class: 'msg' },
    avatar(a.source, a.source, 'md'),
    el(
      'div',
      { class: `bubble bubble--${kind}` },
      el('div', { class: 'bubble__who' }, el('span', { class: `hue-${hue(a.source)}`, text: a.source }), el('span', { class: 'bubble__to', text: ` to ${a.destination}` })),
      el('p', { class: `bubble__text${media ? ' bubble__text--media' : ''}`, text: media ? 'Photo or file' : a.preview || 'Message' }),
      st.note ? el('p', { class: 'bubble__note', text: st.note }) : null,
      el(
        'div',
        { class: 'bubble__foot' },
        el('span', { class: `bubble__state bubble__state--${kind}` }, icon(st.ico, { size: 15 }), st.text),
        el('span', {}, account ? `${account}, ` : '', el('time', { datetime: new Date(a.ts).toISOString(), title: new Date(a.ts).toLocaleString(), text: ago(a.ts) })),
      ),
    ),
  );
}

// ---- rail: accounts and protection -----------------------------------------------------------------------------------

function rail() {
  return el('aside', { class: 'rail', 'aria-label': 'Accounts and protection' }, accountsPanel(), protectionPanel());
}

const STATUS = {
  online: ['Online', 'ok'],
  connecting: ['Connecting', 'warn'],
  offline: ['Offline', 'bad'],
  error: ['Can’t connect', 'bad'],
  logged_out: ['Needs to log in', 'bad'],
  disabled: ['Paused', ''],
};

function accountsPanel() {
  const { accounts, setup } = store.state;
  return el(
    'section',
    { class: 'rail__sec' },
    el(
      'div',
      { class: 'rail__head' },
      el('h2', { class: 'rail__title', text: 'Accounts' }),
      el('button', { class: 'btn btn--sm', type: 'button', disabled: !setup.apiConfigured, onclick: openAddAccount, 'data-key': 'add-account' }, icon('plus', { size: 16 }), 'Add account'),
    ),
    accounts.length
      ? accounts.map(accountItem)
      : el('div', { class: 'rail__empty' }, el('p', { text: setup.apiConfigured ? 'No accounts yet. Add one with a QR code or a phone number.' : 'Finish connecting to Telegram first, then add your accounts here.' })),
  );
}

/**
 * Proof that Telegram is delivering messages to this account (and from which chat), so "nothing is forwarded"
 * can be told apart from "nothing is arriving" and from "it arrives from a chat no route watches".
 */
function heardLines(l) {
  if (!l) return null;
  const name = (c) => c.title || `chat ${c.id}`;
  const lines = [];
  if (!l.events) {
    lines.push(el('p', { class: 'acct__heard', title: 'Telegram has not delivered any new message to this account since the app started.', text: 'No new messages received yet.' }));
  } else {
    const c = l.lastChat;
    lines.push(
      el('p', { class: `acct__heard${c.routed ? '' : ' acct__heard--warn'}`, title: `${plural(l.events, 'message')} received since the app started.` }, `Last message ${ago(l.lastAt)} from `, el('strong', { text: name(c) }), c.routed ? '.' : ', which no route watches.'),
    );
  }
  // the latest chat is already called out above when it is unwatched; list only the others here
  const others = l.strangers.filter((s) => !(l.lastChat && !l.lastChat.routed && s.id === l.lastChat.id));
  if (others.length) {
    lines.push(el('p', { class: 'acct__heard', title: 'These chats sent messages to this account, but no route lists them as a source.' }, 'Also not watched by any route: ', others.slice(0, 3).map(name).join(', '), others.length > 3 ? '…' : '.'));
  }
  return el('div', { class: 'acct__heards' }, lines);
}

function accountItem(a) {
  const [label, tone] = STATUS[a.status.state] ?? [a.status.state, ''];
  const b = a.antiban;
  const pct = b ? Math.min(100, Math.round((b.sentDay / Math.max(1, b.dayCap)) * 100)) : 0;

  const pills = [];
  if (b && a.status.state !== 'logged_out') {
    if (b.cooldownUntil) pills.push(el('span', { class: 'pill pill--warn', title: b.cooldownReason }, icon('clock', { size: 14 }), `Paused ${fmtDuration(b.cooldownUntil - Date.now())}`));
    if (b.slowFactor > 1) pills.push(el('span', { class: 'pill pill--warn', title: 'Sending is deliberately slower for a few hours after Telegram pushed back.' }, `Slowed ×${b.slowFactor}`));
    if (b.warmup) pills.push(el('span', { class: 'pill', title: `New sessions start with a low daily cap that doubles each day, up to ${num(b.warmup.target)}.` }, `Warm-up day ${b.warmup.day}`));
    if (b.quietUntil) pills.push(el('span', { class: 'pill' }, icon('clock', { size: 14 }), `Quiet until ${clockTime(b.quietUntil)}`));
    if (b.mutedChats.length) pills.push(el('span', { class: 'pill pill--warn', title: 'Chats that rejected this account repeatedly, or are in slow mode, are left alone for a while.' }, plural(b.mutedChats.length, 'chat'), ' paused'));
    if (!b.proactive) pills.push(el('span', { class: 'pill pill--bad' }, 'Pacing off'));
  }

  const items = [
    {
      icon: 'pencil',
      text: 'Rename',
      onclick: async () => {
        const next = await promptDialog({ title: 'Rename account', label: 'Account name', value: a.label, confirmText: 'Rename' });
        if (next && next !== a.label) act(() => api('PATCH', `/api/accounts/${a.id}`, { label: next }), 'Account renamed');
      },
    },
  ];
  if (a.status.state === 'logged_out') items.push({ icon: 'qr', text: 'Log in again', onclick: openAddAccount });
  else {
    items.push({ icon: a.enabled ? 'pause' : 'play', text: a.enabled ? 'Pause' : 'Resume', onclick: () => act(() => api('PATCH', `/api/accounts/${a.id}`, { enabled: !a.enabled }), a.enabled ? 'Account paused' : 'Account resumed') });
    if (a.enabled) items.push({ icon: 'refresh', text: 'Reconnect', onclick: () => act(() => api('POST', `/api/accounts/${a.id}/reconnect`), 'Reconnecting') });
  }
  items.push({
    icon: 'trash',
    text: 'Remove account',
    danger: true,
    onclick: async () => {
      const n = store.state.rules.filter((r) => r.accountId === a.id || r.destAccountId === a.id).length;
      const ok = await confirmDialog({ title: `Remove ${a.label}?`, message: `This logs the session out of Telegram${n ? ` and deletes its ${plural(n, 'route')}` : ''}.`, confirmText: 'Remove account', danger: true });
      if (ok) act(() => api('DELETE', `/api/accounts/${a.id}`), 'Account removed');
    },
  });

  return el(
    'article',
    { class: 'acct' },
    avatar(a.id, a.label, 'lg'),
    el('div', {}, el('div', { class: 'acct__name', text: a.label }), el('div', { class: 'acct__who' }, a.username ? el('span', { text: `@${a.username}` }) : null, a.phone ? el('span', { text: a.phone }) : null)),
    el('div', { class: 'acct__menu' }, menu({ label: `Actions for ${a.label}`, key: `acct-menu-${a.id}`, items })),
    el(
      'div',
      { class: 'acct__body' },
      el('span', { class: `status${tone ? ` status--${tone}` : ''}`, text: label }),
      a.status.error ? el('p', { class: 'acct__err', text: a.status.error }) : null,
      a.status.state === 'online' ? heardLines(a.listening) : null,
      b && a.status.state !== 'logged_out'
        ? el(
            'div',
            { class: 'use' },
            el('div', { class: 'use__row' }, el('span', {}, 'Today ', el('strong', { text: num(b.sentDay) }), ` of ${num(b.dayCap)}`), b.queued ? el('span', { text: `${b.queued} waiting` }) : null),
            el('div', { class: `meter${pct >= 80 ? ' meter--hot' : ''}`, role: 'progressbar', 'aria-label': 'Messages sent today', 'aria-valuemin': 0, 'aria-valuemax': b.dayCap, 'aria-valuenow': b.sentDay, title: `This hour: ${b.sentHour} of ${b.perHour}` }, (() => { const bar = el('span'); bar.style.setProperty('--v', pct); return bar; })()),
          )
        : null,
      pills.length ? el('div', { class: 'pills' }, pills) : null,
    ),
  );
}

function protectionPanel() {
  const s = store.state.antiban.settings;
  const presetName = { safe: 'Safe', balanced: 'Balanced', fast: 'Fast', custom: 'Custom' }[s.preset];
  const tone = !s.enabled ? 'pill--bad' : s.preset === 'fast' ? 'pill--warn' : 'pill--ok';

  const facts = s.enabled
    ? [
        ['Pace', `${secs(s.minDelayMs)} to ${secs(s.maxDelayMs)} seconds between sends`],
        ['Limits', `${s.perMinute} a minute, ${s.perHour} an hour, ${num(s.perDay)} a day`],
        ['Per chat', `${s.perDestPerMinute} a minute`],
        ['New sessions', s.warmup ? `Start at ${s.warmupStartPerDay} a day, doubling daily` : 'No warm-up'],
        ['Quiet hours', s.quietHours.enabled ? `${s.quietHours.start} to ${s.quietHours.end}, ${s.quietHours.timezone}` : 'Off'],
      ]
    : [];

  return el(
    'section',
    { class: 'rail__sec' },
    el('div', { class: 'rail__head' }, el('h2', { class: 'rail__title', text: 'Protection' }), el('button', { class: 'btn btn--quiet btn--icon btn--sm', type: 'button', 'aria-label': 'Protection settings', title: 'Protection settings', onclick: openProtectionSettings, 'data-key': 'protection-settings' }, icon('sliders', { size: 18 })), el('button', { class: 'btn btn--quiet btn--icon btn--sm', type: 'button', 'aria-label': 'External access', title: 'External access (relay)', onclick: openRelaySettings, 'data-key': 'relay-settings' }, icon('globe', { size: 18 }))),
    el('div', { class: 'rail__empty' }, el('span', { class: `pill ${tone}` }, icon('shield', { size: 14 }), s.enabled ? `${presetName} preset` : 'Pacing is off')),
    s.enabled
      ? el('dl', { class: 'facts' }, facts.map(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]))
      : el('p', { class: 'rail__note', text: 'Only Telegram’s own flood signals will slow sending down.' }),
    el(
      'details',
      { class: 'rail__note' },
      el('summary', { text: 'What always protects your accounts' }),
      el('p', { text: 'Whatever you choose: pauses that grow when Telegram keeps pushing back, a temporary slow-down afterwards, slow-mode handling, and leaving alone any chat that keeps rejecting this account. Limits apply per account.' }),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------------------------------------------------

async function start() {
  try {
    const { authed } = await api('GET', '/api/session');
    if (!authed) return showLogin();
    signedIn = true;
    await refresh();
    startPolling();
    startLive(app);
  } catch (err) {
    app.replaceChildren(el('p', { class: 'boot err', text: `Can’t reach the server: ${err.message}` }));
  }
}

setAuthLostHandler(() => {
  stashDraft();
  showLogin(AUTH_LOST_HINT);
});
setRenderer(renderMain);
start();
