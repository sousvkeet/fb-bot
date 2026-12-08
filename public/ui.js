// Shared UI helpers: DOM builder, icons, avatars, formatters, toasts, dialogs, menus, theme.
// No innerHTML anywhere: chat titles come from Telegram and must be treated as untrusted text.

export function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  const late = {};
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'selected') late[k] = v; // after children (selects/options)
    else if (k in node && k !== 'list') node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  Object.assign(node, late);
  return node;
}

// ---- icons (24×24, stroke) -----------------------------------------------------------------------------

const circle = (r, cx = 12, cy = 12) => `M${cx} ${cy - r}a${r} ${r} 0 1 0 0 ${2 * r}a${r} ${r} 0 1 0 0 ${-2 * r}`;
const PATHS = {
  send: ['M21.5 2.5 10.5 13.5', 'M21.5 2.5 14.5 21.5l-4-8-8-4z'],
  plus: ['M12 5v14', 'M5 12h14'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  pause: ['M8 5v14', 'M16 5v14'],
  play: ['M7 4.5v15l12-7.5z'],
  refresh: ['M20 11a8 8 0 1 0-2.4 6', 'M20 4v7h-7'],
  trash: ['M4 7h16', 'M9 7V4.5h6V7', 'M6 7l1 13h10l1-13', 'M10 11v5', 'M14 11v5'],
  pencil: ['M4 20h4L19.5 8.5a2.8 2.8 0 0 0-4-4L4 16z', 'M13.5 6.5l4 4'],
  sliders: ['M21 4h-7', 'M10 4H3', 'M21 12h-9', 'M8 12H3', 'M21 20h-5', 'M12 20H3', 'M14 2v4', 'M8 10v4', 'M16 18v4'],
  // a circle with two meridians: reaching the dashboard from outside the device
  globe: [circle(9), 'M3 12h18', 'M12 3c3.5 3.5 3.5 14.5 0 18', 'M12 3c-3.5 3.5-3.5 14.5 0 18'],
  shield: ['M12 3 4.5 6v6c0 4.5 3.2 7.8 7.5 9 4.3-1.2 7.5-4.5 7.5-9V6z', 'M9 12l2 2 4-4'],
  lock: ['M6 11h12v9H6z', 'M8.5 11V8a3.5 3.5 0 0 1 7 0v3'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  checks: ['M2 13l4.5 4.5L16 8', 'M12 16.5l1 1L22 8'],
  alert: ['M12 4 2.8 19.5h18.4z', 'M12 10v4', 'M12 17h.01'],
  clock: [circle(9), 'M12 7v5l3 2'],
  ban: [circle(9), 'M5.7 5.7l12.6 12.6'],
  arrow: ['M5 12h14', 'M13 6l6 6-6 6'],
  sun: [circle(4), 'M12 2v2', 'M12 20v2', 'M4.9 4.9l1.4 1.4', 'M17.7 17.7l1.4 1.4', 'M2 12h2', 'M20 12h2', 'M4.9 19.1l1.4-1.4', 'M17.7 6.3l1.4-1.4'],
  moon: ['M20.5 13.5A8.5 8.5 0 1 1 10.5 3.5a6.5 6.5 0 0 0 10 10z'],
  monitor: ['M3 4.5h18v12H3z', 'M8 20.5h8', 'M12 16.5v4'],
  qr: ['M3.5 3.5h7v7h-7z', 'M13.5 3.5h7v7h-7z', 'M3.5 13.5h7v7h-7z', 'M14 14h3v3h-3z', 'M20 14v3', 'M14 20h3', 'M20 20v.5'],
  phone: ['M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M11 18h2'],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
  search: [circle(7, 11, 11), 'M20 20l-4-4'],
  x: ['M6 6l12 12', 'M18 6 6 18'],
  user: [circle(4, 12, 8), 'M4.5 21a7.5 7.5 0 0 1 15 0'],
  copy: ['M11 9h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
  code: ['M8 8l-4 4 4 4', 'M16 8l4 4-4 4', 'M13.5 6l-3 12'],
  tag: ['M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L2 12V2h10l8.6 8.6a2 2 0 0 1 0 2.8z', 'M7 7h.01'],
  // an "a" over a smile that ends in an arrow: the Amazon link converter
  amazon: [circle(3.3, 10.3, 8.6), 'M13.6 5.2v6.9', 'M4.2 16c4.6 3.4 10.4 3.4 15.2-.2', 'M16.9 15.3l2.6.4-.5 2.6'],
  // three nodes joined by two lines: a social network / share
  social: [circle(2.6, 18, 12), circle(2.6, 6, 5.5), circle(2.6, 6, 18.5), 'M15.5 10.6 8.5 6.6', 'M15.5 13.4 8.5 17.4'],
  box: ['M3.5 7.5 12 3l8.5 4.5v9L12 21l-8.5-4.5z', 'M3.5 7.5 12 12l8.5-4.5', 'M12 12v9'],
  // a framed photo with a sun and a ridge: attachments on the Social page
  image: ['M3.5 5.5h17v13h-17z', circle(1.6, 8.6, 9.6), 'M4.5 17.5l5-5 3.5 3.5 3-3 4.5 4.5'],
};

const SVG_NS = 'http://www.w3.org/2000/svg';
export function icon(name, { size = 18, cls = '' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) {
    svg.setAttribute(k, v);
  }
  svg.setAttribute('class', `icon ${name === 'more' ? 'icon--dots ' : ''}${cls}`.trim());
  for (const d of PATHS[name] ?? []) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

// ---- avatars: Telegram's seven-gradient set, chosen by name so a chat always has the same colour ---------

const hash = (s) => {
  let h = 5381;
  for (const ch of String(s)) h = ((h << 5) + h + ch.codePointAt(0)) | 0;
  return Math.abs(h);
};
export const hue = (seed) => hash(seed) % 7;
export function avatar(seed, label, size = 'md') {
  const first = Array.from(String(label ?? '?').trim())[0] ?? '?';
  return el('span', { class: `av av-${hue(seed)} av--${size}`, 'aria-hidden': 'true', text: first.toUpperCase() });
}

/** Put text on the clipboard. Falls back to a hidden text box where the clipboard API is unavailable (plain http). */
export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const box = el('textarea', { class: 'az-offscreen', readOnly: true, 'aria-hidden': 'true', tabIndex: -1 });
    box.value = text;
    document.body.append(box);
    box.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      /* nothing more to try */
    }
    box.remove();
    return ok;
  }
}

// ---- formatters ---------------------------------------------------------------------------------------------

export function ago(ts) {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s} seconds ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
export function fmtDuration(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `${s} seconds`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
export const clockTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const secs = (ms) => `${+(ms / 1000).toFixed(1)}`;
export const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const num = (n) => Number(n).toLocaleString();

// ---- toasts (top layer, so they also show above an open dialog) --------------------------------------------------

let toastHost;
export function toast(message, tone = 'info') {
  if (!toastHost) {
    toastHost = el('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    if ('popover' in toastHost) toastHost.popover = 'manual';
    document.body.append(toastHost);
  }
  const t = el('div', { class: `toast toast--${tone}` }, icon(tone === 'bad' ? 'alert' : tone === 'ok' ? 'check' : 'send', { size: 18 }), el('span', { text: message }));
  toastHost.append(t);
  try {
    toastHost.hidePopover?.();
    toastHost.showPopover?.(); // re-open so it sits above any dialog opened since
  } catch {
    /* popover unsupported: plain fixed positioning */
  }
  setTimeout(() => {
    t.remove();
    if (!toastHost.children.length) try { toastHost.hidePopover?.(); } catch { /* ignore */ }
  }, tone === 'bad' ? 6500 : 3500);
}

// ---- dialogs ---------------------------------------------------------------------------------------------------------

/** A titled modal. Escape closes it natively. Returns { dlg, body, close }. */
export function modal({ title, wide = false, onClose } = {}) {
  const body = el('div', { class: 'modal__body' });
  const dlg = el(
    'dialog',
    { class: `modal${wide ? ' modal--wide' : ''}`, 'aria-label': title },
    el('div', { class: 'modal__head' }, el('h2', { class: 'modal__title', text: title }), el('button', { class: 'btn btn--quiet btn--icon', type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, icon('x'))),
    body,
  );
  dlg.addEventListener('close', () => {
    onClose?.();
    dlg.remove();
  });
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, body, close: () => dlg.close() };
}

export const footer = (...buttons) => el('div', { class: 'modal__foot' }, ...buttons);

export function confirmDialog({ title, message, confirmText = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    let result = false;
    const m = modal({ title, onClose: () => resolve(result) });
    m.body.append(
      el('p', { class: 'modal__text', text: message }),
      footer(
        el('button', { class: 'btn', type: 'button', text: 'Cancel', autofocus: true, onclick: () => m.close() }),
        el('button', {
          class: `btn ${danger ? 'btn--danger-solid' : 'btn--primary'}`,
          type: 'button',
          text: confirmText,
          onclick: () => {
            result = true;
            m.close();
          },
        }),
      ),
    );
  });
}

export function promptDialog({ title, label, value = '', confirmText = 'Save' }) {
  return new Promise((resolve) => {
    let result = null;
    const input = el('input', { type: 'text', value, maxlength: 60, autofocus: true, 'aria-label': label });
    const m = modal({ title, onClose: () => resolve(result) });
    m.body.append(
      el(
        'form',
        {
          class: 'form',
          onsubmit: (e) => {
            e.preventDefault();
            if (input.value.trim()) {
              result = input.value.trim();
              m.close();
            }
          },
        },
        el('label', { class: 'field' }, label, input),
        footer(el('button', { class: 'btn', type: 'button', text: 'Cancel', onclick: () => m.close() }), el('button', { class: 'btn btn--primary', type: 'submit', text: confirmText })),
      ),
    );
    input.select();
  });
}

// ---- actions menu ("⋯") -------------------------------------------------------------------------------------------------

/** items: [{ icon, text, onclick, danger }] */
export function menu({ label, items, key }) {
  const panel = el('div', { class: 'menu__panel', role: 'menu', hidden: true });
  const trigger = el('button', { class: 'btn btn--quiet btn--icon btn--sm', type: 'button', 'aria-label': label, 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'data-key': key }, icon('more', { size: 18 }));
  const root = el('div', { class: 'menu' }, trigger, panel);

  const buttons = items.map((it) =>
    el(
      'button',
      {
        class: `menu__item${it.danger ? ' menu__item--danger' : ''}`,
        type: 'button',
        role: 'menuitem',
        onclick: () => {
          close();
          it.onclick();
        },
      },
      icon(it.icon, { size: 17 }),
      it.text,
    ),
  );
  panel.append(...buttons);

  const onDocPointer = (e) => !root.contains(e.target) && close();
  const onKey = (e) => {
    if (e.key === 'Escape') {
      close();
      trigger.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const i = buttons.indexOf(document.activeElement);
      buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
    }
  };
  function open() {
    panel.hidden = false;
    root.classList.add('menu--open');
    trigger.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDocPointer);
    document.addEventListener('keydown', onKey);
    buttons[0]?.focus();
  }
  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    root.classList.remove('menu--open');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDocPointer);
    document.removeEventListener('keydown', onKey);
    window.dispatchEvent(new Event('tgfwd:menu-closed')); // lets the page catch up on any update it held back
  }
  trigger.addEventListener('click', () => (panel.hidden ? open() : close()));
  return root;
}

// ---- theme (system / light / dark) ------------------------------------------------------------------------------------------

export function getTheme() {
  try {
    const t = localStorage.getItem('tgfwd-theme');
    return t === 'light' || t === 'dark' ? t : 'system';
  } catch {
    return 'system';
  }
}
export function setTheme(mode) {
  if (mode === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = mode;
  try {
    if (mode === 'system') localStorage.removeItem('tgfwd-theme');
    else localStorage.setItem('tgfwd-theme', mode);
  } catch {
    /* storage blocked: applies for this visit only */
  }
}

export function themeSwitch() {
  const current = getTheme();
  const btn = (mode, ico, label) =>
    el('button', {
      class: 'seg__btn',
      type: 'button',
      'aria-label': `${label} theme`,
      title: `${label} theme`,
      'aria-pressed': String(current === mode),
      onclick: (e) => {
        setTheme(mode);
        for (const b of e.currentTarget.parentElement.children) b.setAttribute('aria-pressed', String(b === e.currentTarget));
      },
    }, icon(ico, { size: 16 }));
  return el('div', { class: 'seg', role: 'group', 'aria-label': 'Theme' }, btn('system', 'monitor', 'System'), btn('light', 'sun', 'Light'), btn('dark', 'moon', 'Dark'));
}
