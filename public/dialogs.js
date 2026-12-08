// Dialog flows: connect to Telegram, add account, route editor, protection settings.
import { AuthError, api, refresh, store } from './core.js';
import { avatar, el, footer, icon, modal, toast } from './ui.js';

const spinnerLine = (text) => el('div', { class: 'status-line', role: 'status' }, el('span', { class: 'spinner' }), text);
const errorLine = (text) => (text ? el('p', { class: 'err', role: 'alert', text }) : null);
const detailLine = (detail) => (detail ? el('p', { class: 'detail' }, el('strong', { text: 'Details: ' }), detail) : null);

// ---------------------------------------------------------------------------------------------------------------------
// Connect to Telegram (the one-time app credentials)
// ---------------------------------------------------------------------------------------------------------------------

const SETUP_FINAL = new Set(['success', 'error', 'expired', 'cancelled']);

export function openApiSetup() {
  const ui = { attempt: null, error: null, phone: '', sig: null };
  let timer = null;
  const m = modal({
    title: 'Connect to Telegram',
    onClose: () => {
      clearInterval(timer);
      const a = ui.attempt;
      if (a && !SETUP_FINAL.has(a.status)) api('DELETE', `/api/setup/api/${a.id}`).catch(() => {});
      refresh();
    },
  });

  async function begin(phone) {
    ui.error = null;
    ui.sig = null;
    ui.phone = phone;
    try {
      ui.attempt = await api('POST', '/api/setup/api', { phone });
    } catch (err) {
      ui.error = err.message;
      ui.attempt = null;
    }
    render();
    if (ui.attempt) poll();
  }

  function poll() {
    clearInterval(timer);
    timer = setInterval(async () => {
      if (!ui.attempt) return;
      try {
        ui.attempt = await api('GET', `/api/setup/api/${ui.attempt.id}`);
        if (SETUP_FINAL.has(ui.attempt.status)) {
          clearInterval(timer);
          if (ui.attempt.status === 'success') await refresh();
        }
      } catch (err) {
        clearInterval(timer);
        ui.attempt = null;
        ui.error = err.message;
      }
      render();
    }, 1000);
  }

  const restart = () => {
    clearInterval(timer);
    Object.assign(ui, { attempt: null, error: null, sig: null });
    render();
  };
  const manual = () => (m.close(), openManualApi());

  function phoneForm() {
    const input = el('input', { type: 'tel', placeholder: '+14155550123', autocomplete: 'tel', autofocus: true, value: ui.phone });
    return el(
      'form',
      { class: 'form', onsubmit: (e) => (e.preventDefault(), begin(input.value)) },
      el('label', { class: 'field' }, 'Phone number of your Telegram account', el('span', { class: 'hint', text: 'International format, with the country code.' }), input),
      el('p', { class: 'modal__text small' }, 'Telegram sends a login code to your Telegram app. This server then signs in to ', el('code', { text: 'my.telegram.org' }), ' with it, as you would in a browser, and registers an app called “Telegram Auto-Forward” on your account. The code is used once and is not stored.'),
      errorLine(ui.error),
      footer(el('button', { class: 'btn', type: 'button', text: 'Enter details manually', onclick: manual }), el('button', { class: 'btn btn--primary', type: 'submit', text: 'Send login code' })),
    );
  }

  function codeForm(a) {
    const input = el('input', {
      type: 'text',
      placeholder: 'Login code from Telegram',
      autocomplete: 'off',
      autocapitalize: 'off',
      spellcheck: false,
      autofocus: true,
      // Pasting Telegram's whole message ("… This is your login code: AbCd1234 …") keeps just the code. Browsers differ in
      // what they do with line breaks pasted into a single-line field, so this doesn't rely on that.
      onpaste: (e) => {
        const text = (e.clipboardData?.getData('text') ?? '').replace(/\s+/g, ' ');
        const hit = /login code:\s*([A-Za-z0-9_-]{4,32})(?![\w-])/i.exec(text);
        if (hit) {
          e.preventDefault();
          input.value = hit[1];
        }
      },
    });
    return el(
      'form',
      {
        class: 'form',
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            ui.attempt = await api('POST', `/api/setup/api/${a.id}/code`, { code: input.value });
          } catch (err) {
            ui.error = err.message;
          }
          render();
        },
      },
      el('p', {}, `Telegram sent a message to the Telegram app of ${a.phone}. Copy the login code from it (letters and digits), or paste the whole message.`),
      input,
      errorLine(a.error),
      errorLine(ui.error),
      detailLine(a.detail),
      footer(el('button', { class: 'btn btn--primary', type: 'submit', text: 'Continue' })),
    );
  }

  function view() {
    const a = ui.attempt;
    if (!a) return phoneForm();
    switch (a.status) {
      case 'sending':
        return spinnerLine('Asking Telegram to send the login code…');
      case 'awaiting_code':
        return codeForm(a);
      case 'working':
        return spinnerLine('Signing in and registering the app…');
      case 'success':
        return el(
          'div',
          { class: 'success' },
          el('div', { class: 'success__tick' }, icon('check', { size: 28 })),
          el('p', { class: 'success__title', text: 'Telegram is connected' }),
          el('p', { class: 'modal__text', text: a.created ? 'A new app was registered on your account.' : 'Your existing app on my.telegram.org was used.' }),
          footer(el('button', { class: 'btn btn--primary', text: 'Add an account', onclick: () => m.close() })),
        );
      default:
        return [
          errorLine(a.error || 'The setup was cancelled.'),
          detailLine(a.detail),
          footer(el('button', { class: 'btn', text: 'Enter details manually', onclick: manual }), el('button', { class: 'btn btn--primary', text: 'Try again', onclick: restart })),
        ];
    }
  }

  function render() {
    const a = ui.attempt;
    const sig = JSON.stringify([ui.error, a?.status, a?.error, a?.detail, a?.created]);
    if (sig === ui.sig) return; // keep what the user is typing between polls
    ui.sig = sig;
    m.body.replaceChildren(...[view()].flat().filter(Boolean));
    m.body.querySelector('input')?.focus();
  }
  render();
}

export function openManualApi() {
  const id = el('input', { type: 'text', inputMode: 'numeric', placeholder: '1234567', autocomplete: 'off', autofocus: true });
  const hash = el('input', { type: 'text', placeholder: '32 hexadecimal characters', autocomplete: 'off', spellcheck: false });
  const error = el('p', { class: 'err', role: 'alert' });
  const m = modal({ title: 'Enter the app ID and hash', onClose: refresh });
  m.body.append(
    el(
      'form',
      {
        class: 'form',
        onsubmit: async (e) => {
          e.preventDefault();
          error.textContent = '';
          try {
            await api('POST', '/api/setup/api/manual', { apiId: id.value, apiHash: hash.value });
            toast('Telegram is connected', 'ok');
            m.close();
          } catch (err) {
            error.textContent = err.message;
          }
        },
      },
      el('p', { class: 'modal__text small' }, 'Find them at ', el('code', { text: 'my.telegram.org' }), ' under API development tools, labelled “App api_id” and “App api_hash”. Use this when the automatic setup does not work.'),
      el('label', { class: 'field' }, 'App api_id', id),
      el('label', { class: 'field' }, 'App api_hash', hash),
      error,
      footer(el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => m.close() }), el('button', { class: 'btn btn--primary', type: 'submit', text: 'Save' })),
    ),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Add account: QR code or phone number
// ---------------------------------------------------------------------------------------------------------------------

const FINAL = new Set(['success', 'error', 'expired', 'cancelled']);

export function openAddAccount() {
  const ui = { mode: 'qr', attempt: null, error: null, sig: null };
  let timer = null;

  const tabs = el('div', { class: 'seg seg--full', role: 'tablist' });
  const content = el('div', { class: 'stack' });
  const m = modal({ title: 'Add a Telegram account', onClose: () => (endAttempt(), refresh()) });
  m.body.append(tabs, content);

  function endAttempt() {
    clearInterval(timer);
    const a = ui.attempt;
    ui.attempt = null;
    if (a && !FINAL.has(a.status)) return api('DELETE', `/api/login/${a.id}`).catch(() => {});
    return Promise.resolve();
  }

  async function begin(method, payload) {
    await endAttempt();
    ui.error = null;
    ui.sig = null;
    try {
      ui.attempt = await api('POST', `/api/login/${method}`, payload ?? {});
    } catch (err) {
      ui.error = err.message;
    }
    render();
    if (ui.attempt) poll();
  }

  function poll() {
    clearInterval(timer);
    timer = setInterval(async () => {
      if (!ui.attempt) return;
      try {
        ui.attempt = await api('GET', `/api/login/${ui.attempt.id}`);
        if (FINAL.has(ui.attempt.status)) {
          clearInterval(timer);
          if (ui.attempt.status === 'success') await refresh(); // so the success view can show the account's name
        }
      } catch (err) {
        clearInterval(timer);
        ui.attempt = null;
        ui.error = err.message;
      }
      render();
    }, 1000);
  }

  function switchMode(mode) {
    if (ui.mode === mode) return;
    ui.mode = mode;
    endAttempt().then(() => {
      ui.error = null;
      ui.sig = null;
      if (mode === 'qr') begin('qr');
      else render();
    });
  }

  const tab = (mode, ico, text) => el('button', { class: 'seg__btn', type: 'button', role: 'tab', 'aria-selected': String(ui.mode === mode), onclick: () => switchMode(mode) }, icon(ico, { size: 17 }), text);
  const again = () => (ui.mode === 'qr' ? begin('qr') : endAttempt().then(() => ((ui.error = null), (ui.sig = null), render())));

  function passwordForm(a) {
    // No autofocus on purpose: a focused password input trips Android's sensitive-content protection,
    // which makes some devices refuse screenshots ("app privacy") while the dialog is open.
    const input = el('input', { type: 'password', placeholder: 'Two-step verification password', autocomplete: 'off' });
    return el(
      'form',
      {
        class: 'form',
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            ui.attempt = await api('POST', `/api/login/${a.id}/password`, { password: input.value });
          } catch (err) {
            ui.error = err.message;
          }
          render();
        },
      },
      el('p', {}, 'This account has two-step verification. Enter its cloud password.'),
      a.passwordHint ? el('p', { class: 'modal__text small', text: `Hint: ${a.passwordHint}` }) : null,
      input,
      errorLine(a.error),
      footer(el('button', { class: 'btn btn--primary', type: 'submit', text: 'Continue' })),
    );
  }

  function phoneForm() {
    const input = el('input', { type: 'tel', placeholder: '+14155550123', autocomplete: 'tel', autofocus: true, value: ui.phone ?? '' });
    return el(
      'form',
      { class: 'form', onsubmit: (e) => (e.preventDefault(), (ui.phone = input.value), begin('phone', { phone: input.value })) },
      el('label', { class: 'field' }, 'Phone number', el('span', { class: 'hint', text: 'International format, with the country code. Telegram sends you a login code.' }), input),
      errorLine(ui.error),
      footer(el('button', { class: 'btn btn--primary', type: 'submit', text: 'Send code' })),
    );
  }

  function codeForm(a) {
    const input = el('input', { type: 'text', class: 'code-input', inputMode: 'numeric', maxlength: 8, placeholder: '•••••', autocomplete: 'one-time-code', autofocus: true });
    return el(
      'form',
      {
        class: 'form',
        onsubmit: async (e) => {
          e.preventDefault();
          try {
            ui.attempt = await api('POST', `/api/login/${a.id}/code`, { code: input.value });
          } catch (err) {
            ui.error = err.message;
          }
          render();
        },
      },
      el('p', {}, a.codeViaApp ? `Telegram sent a code to your other Telegram app, in the chat named “Telegram”, for ${a.phone}.` : `Telegram sent the code by SMS to ${a.phone}.`),
      input,
      errorLine(a.error),
      footer(el('button', { class: 'btn btn--primary', type: 'submit', text: 'Log in' })),
    );
  }

  function view() {
    const a = ui.attempt;
    if (!a) {
      if (ui.mode === 'phone') return phoneForm();
      return ui.error ? [errorLine(ui.error), footer(el('button', { class: 'btn btn--primary', text: 'Try again', onclick: again }))] : spinnerLine('Starting…');
    }
    switch (a.status) {
      case 'starting':
        return spinnerLine(a.method === 'qr' ? 'Connecting to Telegram…' : 'Asking Telegram to send a code…');
      case 'qr':
        return el(
          'div',
          { class: 'qr' },
          el('div', { class: 'qr__frame' }, el('img', { src: a.qr, alt: 'Telegram login QR code' })),
          el('ol', { class: 'steps' }, el('li', { text: 'Open Telegram on your phone.' }), el('li', { text: 'Go to Settings, then Devices, then Link Desktop Device.' }), el('li', { text: 'Point the camera at this code.' })),
          el('p', { class: 'modal__text small', text: 'The code refreshes by itself.' }),
        );
      case 'awaiting_code':
        return codeForm(a);
      case 'awaiting_password':
        return passwordForm(a);
      case 'verifying':
        return spinnerLine('Checking…');
      case 'success': {
        const acc = store.state.accounts.find((x) => x.id === a.accountId);
        return el(
          'div',
          { class: 'success' },
          el('div', { class: 'success__tick' }, icon('check', { size: 28 })),
          el('p', { class: 'success__title', text: 'Account connected' }),
          acc ? el('p', { class: 'modal__text', text: acc.label }) : null,
          footer(el('button', { class: 'btn', text: 'Add another', onclick: again }), el('button', { class: 'btn btn--primary', text: 'Done', onclick: () => m.close() })),
        );
      }
      default:
        return [errorLine(a.error || 'The login was cancelled.'), footer(el('button', { class: 'btn btn--primary', text: 'Try again', onclick: again }))];
    }
  }

  function render() {
    const a = ui.attempt;
    const sig = JSON.stringify([ui.mode, ui.error, a?.status, a?.error, a?.qr, a?.codeViaApp, a?.accountId]);
    if (sig === ui.sig) return; // keep typed input intact between polls
    ui.sig = sig;
    tabs.replaceChildren(tab('qr', 'qr', 'QR code'), tab('phone', 'phone', 'Phone number'));
    content.replaceChildren(...[view()].flat().filter(Boolean));
    ui.error = null; // shown once
    content.querySelector('input')?.focus();
  }

  render();
  begin('qr');
}

// ---------------------------------------------------------------------------------------------------------------------
// Route editor
// ---------------------------------------------------------------------------------------------------------------------

const TYPE_LABEL = { channel: 'Channel', group: 'Group', user: 'Person', bot: 'Bot', saved: 'Saved', chat: 'Chat' };

function makePicker(label, selected, { warnReadOnly = false } = {}) {
  // `selected` is a Map(id → title) that this picker mutates.
  let items = [];
  const search = el('input', { type: 'text', placeholder: 'Search chats', 'aria-label': `Search ${label}`, oninput: () => paint() });
  const count = el('span', { class: 'picker__count' });
  const list = el('div', { class: 'picker__list', role: 'group', 'aria-label': label });

  function paint() {
    const q = search.value.trim().toLowerCase();
    const known = new Set(items.map((i) => i.id));
    // keep previously selected chats visible even if they are no longer in the dialog list
    const all = [...[...selected].filter(([id]) => !known.has(id)).map(([id, title]) => ({ id, title, type: 'chat', canPost: true })), ...items];
    const rows = all
      .filter((i) => !q || i.title.toLowerCase().includes(q) || (i.username || '').toLowerCase().includes(q))
      .map((i) =>
        el(
          'label',
          { class: 'pick' },
          el('input', {
            type: 'checkbox',
            checked: selected.has(i.id),
            onchange: (e) => {
              if (e.target.checked) selected.set(i.id, i.title);
              else selected.delete(i.id);
              count.textContent = `${selected.size} selected`;
            },
          }),
          avatar(i.id, i.title, 'sm'),
          el('span', { class: 'pick__name', text: i.title }),
          // most chats are channels, so only the exceptions are labelled
          i.type === 'channel' ? null : el('span', { class: 'tag tag--plain', text: TYPE_LABEL[i.type] ?? 'Chat' }),
          warnReadOnly && i.canPost === false ? el('span', { class: 'tag tag--plain', title: 'You may not be able to post here', text: 'Read-only?' }) : null,
        ),
      );
    list.replaceChildren(...(rows.length ? rows : [el('p', { class: 'picker__msg', text: items.length ? 'No chats match.' : 'Loading chats…' })]));
    count.textContent = `${selected.size} selected`;
  }
  paint();

  return {
    node: el('div', { class: 'picker' }, el('div', { class: 'picker__head' }, icon('search', { size: 16 }), search, count), list),
    setItems(next) {
      items = next;
      paint();
    },
    setMessage(msg) {
      list.replaceChildren(el('p', { class: 'picker__msg err', text: msg }));
    },
  };
}

export function openRouteEditor(rule) {
  const { accounts } = store.state;
  const sel = {
    sources: new Map((rule?.sources ?? []).map((c) => [c.id, c.title])),
    destinations: new Map((rule?.destinations ?? []).map((c) => [c.id, c.title])),
  };
  const accountName = (a) => `${a.label}${a.status.state === 'online' ? '' : ` (${a.status.state})`}`;
  const accountSelect = el(
    'select',
    {
      disabled: Boolean(rule),
      onchange: () => {
        fillPostOptions();
        syncMode();
        loadChats();
      },
    },
    accounts.map((a) => el('option', { value: a.id, text: accountName(a) })),
  );
  accountSelect.value = rule?.accountId ?? accounts.find((a) => a.status.state === 'online')?.id ?? accounts[0].id;

  // Optional: another account posts the copies (it reads here, posts there). Only offered when there is another account.
  const postSelect = el('select', {
    onchange: () => {
      sel.destinations.clear(); // the other account has different chats
      syncMode();
      loadChats('destinations');
    },
  });
  function fillPostOptions() {
    const keep = postSelect.value;
    postSelect.replaceChildren(el('option', { value: '', text: 'The same account' }), ...accounts.filter((a) => a.id !== accountSelect.value).map((a) => el('option', { value: a.id, text: accountName(a) })));
    postSelect.value = [...postSelect.options].some((o) => o.value === keep) ? keep : '';
  }
  fillPostOptions();
  postSelect.value = rule?.destAccountId ?? '';
  const crossNote = el('p', { class: 'hint', hidden: true }, `Between two accounts the message is copied, never forwarded: Telegram can’t show “Forwarded from” for a message the other account never received. Text keeps its formatting. Photos and files are downloaded by the first account and uploaded again by the second${store.state.limits?.copyMaxMb ? ` (up to ${store.state.limits.copyMaxMb} MB)` : ''}. Polls, locations and contacts can’t be copied.`);

  const nameInput = el('input', { type: 'text', maxlength: 80, placeholder: 'For example: News to my archive', value: rule?.name ?? '' });
  const sources = makePicker('Source chats', sel.sources);
  const dests = makePicker('Destination chats', sel.destinations, { warnReadOnly: true });
  const include = el('textarea', { placeholder: 'One per line, or separated by commas', value: (rule?.filters.include ?? []).join('\n') });
  const exclude = el('textarea', { placeholder: 'One per line, or separated by commas', value: (rule?.filters.exclude ?? []).join('\n') });
  const content = el('select', {}, el('option', { value: 'all', text: 'Everything' }), el('option', { value: 'text', text: 'Text only (no photos or files)' }), el('option', { value: 'media', text: 'Media only (photos, videos, files)' }));
  content.value = rule?.filters.content ?? 'all';
  const enabled = el('input', { type: 'checkbox', checked: rule ? rule.enabled : true, 'aria-label': 'Route is on' });
  const amazon = el('input', { type: 'checkbox', checked: rule?.convertAmazon === true, 'aria-label': 'Convert Amazon links to my affiliate links', onchange: () => syncMode() });
  const noTag = el('p', { class: 'hint hint--warn', hidden: true }, 'There is no Amazon tag yet, so links would go out unchanged. ', el('a', { href: '#/amazon', onclick: () => m.close(), text: 'Add your tag' }), '.');
  // which link goes out: the full one with your tag, or Amazon's short link for it
  const linkChoice = (value, title, hint) =>
    el('label', { class: 'choice' }, el('input', { type: 'radio', name: 'linkStyle', value, checked: (rule?.linkStyle ?? 'tag') === value, onchange: () => syncMode() }), el('span', {}, el('span', { class: 'choice__t', text: title }), el('span', { class: 'choice__d', text: hint })));
  const notConnected = el('p', { class: 'hint hint--warn', hidden: true }, 'Amazon is not connected, so short links can’t be made yet and the tagged link is sent instead. ', el('a', { href: '#/amazon', onclick: () => m.close(), text: 'Connect Amazon' }), ' on the Amazon links page.');
  const linkStyles = el(
    'div',
    { class: 'field', hidden: !amazon.checked },
    'Link to send',
    el(
      'div',
      { class: 'stack' },
      linkChoice('tag', 'Tagged link', 'The full link with your tag, like amazon.in/dp/…?tag=yourtag. Works straight away.'),
      linkChoice('short', 'Short link', 'Amazon’s short link, like amzn.to/…. Shorter and neater; it is made with your Amazon account, so Amazon must be connected.'),
      notConnected,
    ),
  );
  // Optional: also post the text to one of the connected Facebook profiles. Needs a Facebook connection (see the
  // Social page), and unlike the Amazon links it does not change how the message is sent through Telegram — it is
  // an extra stop. Several accounts can be connected, so the route names the one its posts go to.
  const fbLabel = (a) => a.name || (a.userId ? `Facebook user ${a.userId}` : 'Facebook account');
  const fbAccounts = store.state.facebook?.accounts ?? [];
  const fb = el(
    'select',
    { 'aria-label': 'Also post to Facebook', onchange: () => syncMode() },
    el('option', { value: '', text: 'Off' }),
    ...fbAccounts.map((a) => el('option', { value: a.id, text: a.label || fbLabel(a) })),
  );
  fb.value = rule?.facebookAccount ?? '';
  if (!fbAccounts.length) fb.disabled = true; // nothing to pick until an account is connected on the Social page
  const fbNotConnected = el('p', { class: 'hint hint--warn', hidden: true }, 'Facebook is not connected, so nothing would be posted. ', el('a', { href: '#/social', onclick: () => m.close(), text: 'Connect Facebook' }), ' on the Social page.');
  const fbExpired = el('p', { class: 'hint hint--warn', hidden: true }, 'That account’s login is expired — its forwarded posts would come back failed until its cookies are added again. ', el('a', { href: '#/social', onclick: () => m.close(), text: 'Add them on the Social page' }), '.');
  const error = el('p', { class: 'err', role: 'alert' });

  const choice = (value, title, hint) =>
    el('label', { class: 'choice' }, el('input', { type: 'radio', name: 'mode', value, checked: (rule?.mode ?? 'forward') === value }), el('span', {}, el('span', { class: 'choice__t', text: title }), el('span', { class: 'choice__d', text: hint })));

  // sources are chats of the account that reads; destinations are chats of the account that posts
  async function loadChats(which = 'both') {
    const load = async (picker, accountId) => {
      picker.setItems([]);
      try {
        picker.setItems((await api('GET', `/api/accounts/${accountId}/dialogs`)).items);
      } catch (err) {
        if (!(err instanceof AuthError)) picker.setMessage(err.message);
      }
    };
    if (which !== 'destinations') await load(sources, accountSelect.value);
    if (which !== 'sources') await load(dests, postSelect.value || accountSelect.value); // after the first: the server caches the list
  }

  function syncMode() {
    const cross = Boolean(postSelect.value);
    // changing the links changes the text, and only a copy can carry a different text
    const mustCopy = cross || amazon.checked;
    const forward = form.querySelector('input[name=mode][value=forward]');
    forward.disabled = mustCopy;
    if (mustCopy) form.querySelector('input[name=mode][value=copy]').checked = true;
    crossNote.hidden = !cross;
    noTag.hidden = !amazon.checked || store.state.amazon?.tagged !== false;
    linkStyles.hidden = !amazon.checked;
    notConnected.hidden = !amazon.checked || form.querySelector('input[name=linkStyle]:checked')?.value !== 'short' || store.state.amazon?.connected !== false;
    fbNotConnected.hidden = !fb.value || store.state.facebook?.connected === true;
    fbExpired.hidden = !fbAccounts.find((a) => a.id === fb.value)?.expired;
  }

  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const chats = (map) => [...map].map(([id, title]) => ({ id, title }));
        const payload = {
          accountId: accountSelect.value,
          destAccountId: postSelect.value,
          name: nameInput.value,
          enabled: enabled.checked,
          mode: form.querySelector('input[name=mode]:checked').value,
          convertAmazon: amazon.checked,
          linkStyle: form.querySelector('input[name=linkStyle]:checked').value,
          facebookAccount: fb.value || null,
          sources: chats(sel.sources),
          destinations: chats(sel.destinations),
          filters: { include: include.value, exclude: exclude.value, content: content.value },
        };
        try {
          await api(rule ? 'PATCH' : 'POST', rule ? `/api/rules/${rule.id}` : '/api/rules', payload);
          toast(rule ? 'Route saved' : 'Route created', 'ok');
          m.close();
        } catch (err) {
          error.textContent = err.message;
        }
      },
    },
    el('div', { class: 'two' }, el('label', { class: 'field' }, accounts.length > 1 ? 'Read messages on' : 'Account', accountSelect), el('label', { class: 'field' }, 'Name', nameInput)),
    accounts.length > 1 ? el('label', { class: 'field' }, 'Post with', el('span', { class: 'hint', text: 'Pick another account to copy the messages into chats that only that account can see.' }), postSelect) : null,
    el('div', { class: 'field' }, 'From these chats', sources.node),
    el('div', { class: 'field' }, 'To these chats', dests.node),
    el('div', { class: 'stack' }, choice('forward', 'Forward', 'Shows “Forwarded from …”, like a normal Telegram forward.'), choice('copy', 'Copy', 'The same content with the original sender hidden.'), crossNote),
    el('div', { class: 'two' }, el('label', { class: 'field' }, 'Only if it contains', el('span', { class: 'hint', text: 'Any one keyword is enough. Leave empty for all messages.' }), include), el('label', { class: 'field' }, 'Skip if it contains', el('span', { class: 'hint', text: 'Takes priority over the keywords on the left.' }), exclude)),
    el('label', { class: 'field' }, 'Content type', content),
    el(
      'div',
      { class: 'stack' },
      el('label', { class: 'row' }, el('span', { class: 'switch' }, amazon, el('span', { class: 'switch__track' })), el('strong', { text: 'Convert Amazon links to my affiliate links' })),
      el('p', { class: 'hint', text: 'Every Amazon link in a message gets your tag, in the text and behind link words, and amzn.to short links are opened first. Messages with such a link are posted as copies, because a forward can’t carry a changed text.' }),
      noTag,
    ),
    linkStyles,
    el(
      'div',
      { class: 'stack' },
      el('label', { class: 'field' }, 'Also post to Facebook', fb),
      el('p', { class: 'hint', text: 'The text of each forwarded message is also posted to the Facebook profile you pick here. Facebook has no official API for a personal post, so this uses the cookies you added on the Social page — forwarded posts are text only, and use that account’s audience and AI label.' }),
      fbNotConnected,
      fbExpired,
    ),
    el('label', { class: 'row' }, el('span', { class: 'switch' }, enabled, el('span', { class: 'switch__track' })), 'Route is on'),
    error,
    footer(el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => m.close() }), el('button', { class: 'btn btn--primary', type: 'submit', text: rule ? 'Save route' : 'Create route' })),
  );

  const m = modal({ title: rule ? 'Edit route' : 'New route', wide: true, onClose: refresh });
  m.body.append(form);
  syncMode();
  loadChats();
}

// ---------------------------------------------------------------------------------------------------------------------
// Protection settings
// ---------------------------------------------------------------------------------------------------------------------

export function openProtectionSettings() {
  const s = store.state.antiban.settings;
  const presets = store.state.antiban.presets;

  // [key, label, divisor, min, max, step]
  const defs = [
    ['minDelayMs', 'Shortest wait between sends (seconds)', 1000, 0, 60, 0.5],
    ['maxDelayMs', 'Longest wait between sends (seconds)', 1000, 0, 120, 0.5],
    ['perMinute', 'Messages per minute', 1, 1, 120, 1],
    ['perHour', 'Messages per hour', 1, 1, 5000, 1],
    ['perDay', 'Messages per day', 1, 1, 50000, 1],
    ['perDestPerMinute', 'Messages per minute to one chat', 1, 1, 60, 1],
    ['maxQueue', 'Queue size', 1, 10, 5000, 1],
    ['maxQueueAgeMin', 'Drop a message after waiting (minutes)', 1, 1, 1440, 1],
  ];
  const inputs = {};
  const toCustom = () => (presetSelect.value = 'custom');
  const numberField = ([key, label, div, min, max, step]) => {
    inputs[key] = el('input', { type: 'number', min, max, step, value: s[key] / div, oninput: toCustom });
    return el('label', { class: 'field' }, label, inputs[key]);
  };

  const sw = (input) => el('span', { class: 'switch' }, input, el('span', { class: 'switch__track' }));
  const enabled = el('input', { type: 'checkbox', checked: s.enabled, 'aria-label': 'Pace sends', onchange: () => (warning.hidden = enabled.checked) });
  const warning = el('div', { class: 'banner', role: 'note', hidden: s.enabled }, 'Without pacing, a burst of messages goes out as fast as Telegram allows. That is the most common way accounts get limited. Flood-wait protection stays on.');
  const warmup = el('input', { type: 'checkbox', checked: s.warmup, 'aria-label': 'Warm up new sessions', onchange: toCustom });
  const warmupStart = el('input', { type: 'number', min: 10, max: 5000, step: 1, value: s.warmupStartPerDay, oninput: toCustom });
  const qEnabled = el('input', { type: 'checkbox', checked: s.quietHours.enabled, 'aria-label': 'Quiet hours' });
  const qStart = el('input', { type: 'time', value: s.quietHours.start });
  const qEnd = el('input', { type: 'time', value: s.quietHours.end });
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const qZone = el('input', { type: 'text', value: s.quietHours.timezone, list: 'tz-list', autocomplete: 'off', spellcheck: false });
  const error = el('p', { class: 'err', role: 'alert' });

  const presetSelect = el(
    'select',
    {
      value: s.preset,
      onchange: () => {
        const p = presets[presetSelect.value];
        if (!p) return;
        for (const [key, , div] of defs) inputs[key].value = p[key] / div;
        warmup.checked = p.warmup;
        warmupStart.value = p.warmupStartPerDay;
      },
    },
    el('option', { value: 'safe', text: 'Safe (recommended)' }),
    el('option', { value: 'balanced', text: 'Balanced' }),
    el('option', { value: 'fast', text: 'Fast (higher risk)' }),
    el('option', { value: 'custom', text: 'Custom' }),
  );

  const form = el(
    'form',
    {
      class: 'form',
      onsubmit: async (e) => {
        e.preventDefault();
        error.textContent = '';
        const payload = {
          enabled: enabled.checked,
          preset: presetSelect.value,
          warmup: warmup.checked,
          warmupStartPerDay: Number(warmupStart.value),
          quietHours: { enabled: qEnabled.checked, start: qStart.value, end: qEnd.value, timezone: qZone.value.trim() },
        };
        for (const [key, , div] of defs) payload[key] = Math.round(Number(inputs[key].value) * div);
        try {
          await api('PUT', '/api/settings/antiban', payload);
          toast('Protection settings saved', 'ok');
          m.close();
        } catch (err) {
          error.textContent = err.message;
        }
      },
    },
    el('p', { class: 'modal__text small' }, 'Telegram does not publish limits for user accounts, so these are cautious defaults, not guarantees. Changes apply to every account straight away.'),
    el('label', { class: 'row' }, sw(enabled), el('strong', { text: 'Pace sends to protect accounts' })),
    warning,
    el('label', { class: 'field' }, 'Preset', presetSelect),
    el('div', { class: 'two' }, defs.map(numberField)),
    el('div', { class: 'stack' }, el('label', { class: 'row' }, sw(warmup), el('strong', { text: 'Warm up new sessions' })), el('label', { class: 'field' }, el('span', { class: 'hint', text: 'Messages allowed on the first day. The cap doubles each day until it reaches the daily limit above.' }), warmupStart)),
    el('div', { class: 'stack' }, el('label', { class: 'row' }, sw(qEnabled), el('strong', { text: 'Quiet hours: hold sending during this window' })), el('div', { class: 'two' }, el('label', { class: 'field' }, 'From', qStart), el('label', { class: 'field' }, 'Until', qEnd)), el('label', { class: 'field' }, 'Time zone', qZone), el('datalist', { id: 'tz-list' }, zones.map((z) => el('option', { value: z })))),
    error,
    footer(el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => m.close() }), el('button', { class: 'btn btn--primary', type: 'submit', text: 'Save settings' })),
  );

  const m = modal({
    title: 'Protection settings',
    wide: true,
    onClose: () => {
      document.getElementById('tz-list')?.remove();
      refresh();
    },
  });
  m.body.append(form);
}
