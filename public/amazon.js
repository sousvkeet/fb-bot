// The "Amazon links" page: your affiliate tag(s), a converter that puts them on any Amazon link, and a reader
// that pulls a whole product — photos, prices, features, description — from a product link.
// The page is built once and kept, so what you typed and what came back survive the dashboard's background refresh
// and switching to another tab and back.
import { AuthError, api } from './core.js';
import { buildPost, fits, percentOff, productFields } from './postText.js';
import { copyText, el, icon, modal, plural, toast } from './ui.js';

let page = null;
export const amazonView = () => (page ??= build());
/** Forget everything (when the dashboard locks), so the next person to unlock starts clean. */
export const resetAmazon = () => {
  page = null;
};

const noSpell = (node) => {
  node.spellcheck = false; // el() skips `false`, so it is set here
  return node;
};

function build() {
  const s = { saved: { tag: '', stores: {} }, stores: [], rows: [], loaded: false, saving: false, busy: false, result: null, error: '', pBusy: false, pError: '', product: null, mainImg: 0, amzn: { connected: false, at: null, email: null }, amznBusy: false, shorts: {}, productShort: null, productShortBusy: false };
  const hasTag = () => Boolean(s.saved.tag) || Object.keys(s.saved.stores).length > 0;
  const storeName = (host) => s.stores.find((x) => x.host === host)?.name ?? host;

  // ---- your tag(s) ----------------------------------------------------------------------------------------------

  const mainInput = noSpell(el('input', { type: 'text', placeholder: 'yourname-21', autocomplete: 'off', maxlength: 300, 'aria-label': 'Main Amazon tag', oninput: () => syncSave() }));
  const rowsHost = el('div', { class: 'az-stores' });
  const addBtn = el('button', { class: 'btn btn--sm', type: 'button', disabled: true, onclick: () => addRow() }, icon('plus', { size: 16 }), 'Add a store tag');
  const saveBtn = el('button', { class: 'btn btn--primary', type: 'submit', disabled: true, text: 'Save tags' });
  const saveError = el('p', { class: 'err', role: 'alert' });

  const draft = () => ({ tag: mainInput.value.trim(), stores: Object.fromEntries(s.rows.filter((r) => r.tag.trim()).map((r) => [r.host, r.tag.trim()])) });
  const same = (a, b) => a.tag === b.tag && JSON.stringify(Object.entries(a.stores).sort()) === JSON.stringify(Object.entries(b.stores).sort());

  function syncSave() {
    saveBtn.disabled = !s.loaded || s.saving || same(draft(), s.saved);
  }

  function drawRows() {
    rowsHost.replaceChildren(
      ...s.rows.map((row, i) => {
        const taken = new Set(s.rows.filter((_, j) => j !== i).map((r) => r.host));
        const select = el(
          'select',
          {
            'aria-label': `Amazon store for tag ${i + 1}`,
            value: row.host,
            onchange: (e) => {
              row.host = e.target.value;
              drawRows();
              syncSave();
            },
          },
          s.stores.filter((x) => !taken.has(x.host)).map((x) => el('option', { value: x.host, text: `${x.name} (${x.host})` })),
        );
        const tag = noSpell(
          el('input', {
            type: 'text',
            value: row.tag,
            placeholder: 'yourname-21',
            autocomplete: 'off',
            maxlength: 300,
            'aria-label': `Tag for ${row.host}`,
            oninput: (e) => {
              row.tag = e.target.value;
              syncSave();
            },
          }),
        );
        const remove = el(
          'button',
          {
            class: 'btn btn--quiet btn--icon btn--sm',
            type: 'button',
            'aria-label': `Remove the ${row.host} tag`,
            onclick: () => {
              s.rows.splice(i, 1);
              drawRows();
              syncSave();
            },
          },
          icon('x', { size: 16 }),
        );
        return el('div', { class: 'az-store' }, select, remove, tag);
      }),
    );
    addBtn.disabled = !s.loaded || s.rows.length >= s.stores.length;
  }

  function addRow() {
    const taken = new Set(s.rows.map((r) => r.host));
    const next = s.stores.find((x) => !taken.has(x.host));
    if (!next) return;
    s.rows.push({ host: next.host, tag: '' });
    drawRows();
    rowsHost.querySelector('.az-store:last-child input')?.focus();
  }

  /** Show what the server has: it may have tidied what was typed (a pasted link becomes just its tag). */
  function adopt(settings) {
    s.saved = settings;
    mainInput.value = settings.tag;
    s.rows = Object.entries(settings.stores).map(([host, tag]) => ({ host, tag }));
    drawRows();
    syncSave();
    syncGate();
  }

  async function save() {
    s.saving = true;
    saveError.textContent = '';
    syncSave();
    try {
      const res = await api('PUT', '/api/settings/amazon', draft());
      adopt(res.settings);
      toast('Tags saved', 'ok');
    } catch (err) {
      if (!(err instanceof AuthError)) saveError.textContent = err.message;
    } finally {
      s.saving = false;
      syncSave();
    }
  }

  const rail = el(
    'aside',
    { class: 'rail', 'aria-label': 'Your Amazon tags' },
    el(
      'section',
      { class: 'rail__sec' },
      el('div', { class: 'rail__head' }, el('h2', { class: 'rail__title', text: 'Your tags' })),
      el(
        'form',
        { class: 'az-form', onsubmit: (e) => (e.preventDefault(), save()) },
        el('label', { class: 'field' }, 'Main tag', mainInput, el('span', { class: 'hint', text: 'Used for every Amazon store that has no tag of its own below.' })),
        el('div', { class: 'field' }, el('span', { text: 'Tags for specific stores' }), el('span', { class: 'hint', text: 'Amazon pays only when a tag belongs to the same country’s store. Add one wherever yours differs.' }), rowsHost, el('div', {}, addBtn)),
        saveError,
        el('div', { class: 'az-form__foot' }, saveBtn),
      ),
      el(
        'details',
        { class: 'rail__note' },
        el('summary', { text: 'Where do I find my tag?' }),
        el('p', { text: 'Sign in to Amazon Associates. Your Store ID is shown at the top of the page, for example yourname-21.' }),
        el('p', { text: 'Each country’s Amazon store has its own Associates account and its own ID. If you earn in several countries, give each store its tag above.' }),
      ),
    ),
    amznSection(),
  );

  // ---- short links (needs the owner's Amazon login) ---------------------------------------------------------

  function amznSection() {
    const host = el('div', { class: 'amzn-sec' });
    const connectBtn = el('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: () => openAmznLogin() }, icon('link', { size: 16 }), 'Connect Amazon');
    const disconnectBtn = el('button', { class: 'btn btn--sm', type: 'button', onclick: () => dropAmzn() }, icon('x', { size: 16 }), 'Disconnect');
    const statusLine = el('p', { class: 'amzn-sec__status', role: 'status' });
    const connectedRow = el('div', { class: 'amzn-sec__row' }, statusLine, disconnectBtn);
    const notConnectedRow = el('div', { class: 'amzn-sec__row' }, statusLine, connectBtn);

    function draw() {
      const c = s.amzn?.connected;
      statusLine.replaceChildren(
        c
          ? el('span', { class: 'amzn-sec__ok', text: `Connected${s.amzn.email ? ` as ${s.amzn.email}` : ''}` })
          : el('span', { text: 'Not connected' }),
      );
      host.replaceChildren(
        el('div', { class: 'rail__head' }, el('h2', { class: 'rail__title', text: 'Short links' })),
        el('p', { class: 'hint', text: 'Connect once to have Amazon also make a short link (link.amazon/…) for every link you convert.' }),
        c ? connectedRow : notConnectedRow,
      );
    }

    async function load() {
      try {
        s.amzn = await api('GET', '/api/amzn/status');
      } catch (err) {
        if (!(err instanceof AuthError)) s.amzn = { connected: false };
      }
      draw();
    }

    async function dropAmzn() {
      s.amznBusy = true;
      disconnectBtn.disabled = true;
      try {
        s.amzn = await api('POST', '/api/amzn/logout');
        draw();
      } catch (err) {
        if (!(err instanceof AuthError)) toast(err.message, 'bad');
      } finally {
        s.amznBusy = false;
        disconnectBtn.disabled = false;
      }
    }

    function openAmznLogin() {
      const m = modal({ title: 'Connect Amazon', wide: true, onClose: () => load() });
      const note = el('p', { class: 'detail', text: 'Sign in to your Amazon account in the window below. When the dashboard loads, you are connected — you can close it.' });
      const frame = el('iframe', { class: 'amzn-frame', title: 'Amazon sign-in' });
      const status = el('p', { class: 'amzn-sec__status', role: 'status' });
      m.body.append(note, frame, status, el('div', { class: 'modal__foot' }, el('button', { class: 'btn', type: 'button', text: 'Close', autofocus: true, onclick: () => m.close() })));
      let timer = null;
      api('POST', '/api/amzn/login')
        .then((res) => {
          frame.src = res.url;
          status.replaceChildren(el('span', { class: 'spinner' }), 'Waiting for the sign-in…');
          timer = setInterval(async () => {
            try {
              const st = await api('GET', '/api/amzn/status');
              if (st.connected) {
                s.amzn = st;
                status.replaceChildren(el('span', { class: 'amzn-sec__ok', text: 'Connected — you can close this window.' }));
                clearInterval(timer);
              }
            } catch {
              /* the page redraws on its own; keep waiting */
            }
          }, 1500);
        })
        .catch((err) => {
          if (!(err instanceof AuthError)) status.replaceChildren(el('span', { class: 'err', text: err.message }));
        });
    }

    draw();
    load();
    return el('section', { class: 'rail__sec' }, host);
  }

  // ---- the converter -------------------------------------------------------------------------------------------------

  const source = noSpell(el('textarea', {
    class: 'az-source',
    rows: 6,
    placeholder: 'Paste an Amazon link, or a whole message with links in it.\n\nhttps://amzn.to/3xYzAbC\nhttps://www.amazon.in/dp/B0C1234567',
    'aria-label': 'Amazon links or a message to convert',
    oninput: () => {
      if (s.result || s.error) resultHost.dataset.stale = 'true'; // what's shown below belongs to the previous text
    },
    onkeydown: (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        convert();
      }
    },
    // pasting is the usual way in, so don't make people press a button after it
    onpaste: () => setTimeout(() => hasTag() && source.value.trim() && convert(), 0),
  }));
  const convertBtn = el('button', { class: 'btn btn--primary', type: 'button', onclick: () => convert() });
  const clearBtn = el('button', { class: 'btn btn--quiet', type: 'button', text: 'Clear', onclick: () => clear() });
  const resultHost = el('div', { class: 'az-result', 'aria-live': 'polite', 'data-stale': 'false' });

  const gate = el(
    'section',
    { class: 'setup', hidden: true },
    el('div', { class: 'setup__badge' }, icon('tag', { size: 24 })),
    el('h2', { class: 'setup__title', text: 'Add your Amazon tag first' }),
    el('p', { class: 'setup__text', text: 'Your tag is the Store ID from Amazon Associates, like yourname-21. Save it and every link you convert carries it.' }),
    el(
      'div',
      { class: 'setup__actions' },
      el('button', {
        class: 'btn btn--primary',
        type: 'button',
        text: 'Add my tag',
        onclick: () => {
          mainInput.scrollIntoView({ block: 'center', behavior: 'smooth' });
          mainInput.focus({ preventScroll: true });
        },
      }),
    ),
  );

  function syncGate() {
    gate.hidden = hasTag();
    syncBusy();
  }

  function syncBusy() {
    convertBtn.disabled = s.busy || !hasTag();
    convertBtn.title = hasTag() ? '' : 'Save your tag first';
    convertBtn.replaceChildren(...(s.busy ? [el('span', { class: 'spinner spinner--on-primary', 'aria-hidden': 'true' }), 'Converting…'] : [icon('tag', { size: 17 }), 'Convert']));
  }

  async function convert() {
    const text = source.value;
    if (s.busy) return;
    if (!text.trim()) {
      s.result = null;
      s.error = 'Paste an Amazon link, or a message with links in it.';
      drawResult();
      resetProduct();
      source.focus();
      return;
    }
    s.busy = true;
    syncBusy();
    s.shorts = {}; // the previous conversion's short links are stale
    const productLink = extractProductLink(text);
    if (productLink) scrapeLink(productLink); // the product is read alongside the conversion, no second box
    else resetProduct();
    if (hasTag()) {
      try {
        s.result = await api('POST', '/api/amazon/convert', { text });
        s.error = '';
      } catch (err) {
        if (!(err instanceof AuthError)) {
          s.result = null;
          s.error = err.message;
        }
      }
    } else {
      s.result = null;
      s.error = '';
    }
    s.busy = false;
    syncBusy();
    drawResult();
    // once the tagged links exist, ask Amazon to shorten the product ones (needs the owner's Amazon login)
    if (s.result && s.amzn?.connected) {
      s.result.links.forEach((l, i) => {
        if (l.status === 'ok' && l.asin) void shorten(i);
      });
    }
  }

  /** Ask Amazon (through the saved login) to make a short link for the converted product link at index i. */
  async function shorten(i) {
    const url = s.result?.links[i]?.url;
    if (!url) return;
    s.shorts[i] = { busy: true };
    drawResult();
    try {
      const res = await api('POST', '/api/amzn/shortlink', { link: url });
      s.shorts[i] = { url: res.url, via: res.via };
    } catch (err) {
      if (err instanceof AuthError) return;
      s.shorts[i] = { error: err.message };
    }
    // only redraw if this conversion is still the one on screen
    if (s.result?.links[i]?.url === url) drawResult();
  }

  function clear() {
    source.value = '';
    s.result = null;
    s.error = '';
    drawResult();
    resetProduct();
    source.focus();
  }

  async function copy(text, button, done) {
    const ok = await copyText(text);
    toast(ok ? done : 'Couldn’t copy. Select the text and copy it by hand.', ok ? 'ok' : 'bad');
    if (ok && button) {
      const before = [...button.childNodes];
      button.replaceChildren(icon('check', { size: 16 }), 'Copied');
      setTimeout(() => button.replaceChildren(...before), 1600);
    }
  }

  const STATUS = {
    ok: { ico: 'check', label: 'Converted' },
    needs_tag: { ico: 'tag', label: 'Needs a tag' },
    skipped: { ico: 'alert', label: 'Left as it was' },
    failed: { ico: 'x', label: 'Couldn’t convert' },
  };

  function linkRow(l, i) {
    const st = STATUS[l.status] ?? STATUS.failed;
    const ok = l.status === 'ok';
    const copyBtn = ok ? el('button', { class: 'btn btn--sm az-link__copy', type: 'button', 'aria-label': `Copy ${l.url}`, onclick: (e) => copy(l.url, e.currentTarget, 'Link copied') }, icon('copy', { size: 16 }), 'Copy') : null;
    const meta = ok
      ? [
          el('span', { class: 'tag tag--plain', title: l.store, text: storeName(l.store) }),
          el('span', { text: `${l.tagFrom === 'store' ? 'Your' : 'Main'} tag ${l.tag}` }),
          l.viaShort ? el('span', { text: `Opened the ${l.viaShort} short link` }) : null,
          l.replaced ? el('span', { class: 'pill pill--warn', title: 'The link carried this tag; it was replaced with yours.' }, `Replaced ${l.replaced}`) : null,
        ]
      : [l.store ? el('span', { class: 'tag tag--plain', title: l.store, text: storeName(l.store) }) : null];

    // the short link Amazon makes for a converted product, once the owner is connected
    let shortLine = null;
    if (ok && l.asin) {
      const sh = s.shorts[i];
      if (sh?.url) {
        shortLine = el('div', { class: 'az-link__short' }, el('span', { text: 'Short: ' }), el('code', { text: sh.url }), el('button', { class: 'btn btn--sm', type: 'button', 'aria-label': `Copy ${sh.url}`, onclick: (e) => copy(sh.url, e.currentTarget, 'Short link copied') }, icon('copy', { size: 15 }), 'Copy'));
      } else if (sh?.error) {
        shortLine = el('div', { class: 'az-link__short' }, el('span', { text: 'Short: ' }), el('span', { class: 'err', role: 'alert', text: sh.error }));
      } else if (sh?.busy) {
        shortLine = el('div', { class: 'az-link__short' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { class: 'detail', text: 'Short link…' }));
      }
    }

    return el(
      'li',
      { class: 'az-link', 'data-status': l.status },
      el('span', { class: 'az-link__mark', title: st.label }, icon(st.ico, { size: 16 })),
      el('div', { class: 'az-link__main' }, el('p', { class: `az-link__url${ok ? '' : ' az-link__url--left'}`, text: ok ? l.url : l.original }), shortLine, el('div', { class: 'az-link__meta' }, meta), ok ? null : el('p', { class: 'az-link__note', text: l.note })),
      copyBtn,
    );
  }

  /** The scraped product as plain JSON (what the Product details panel shows), or null. */
  function productJson() {
    const p = s.product;
    if (!p) return null;
    return {
      asin: p.asin ?? null,
      title: p.title ?? null,
      brand: p.brand ?? null,
      rating: p.rating ?? null,
      reviews: p.reviews ?? null,
      availability: p.availability ?? null,
      price: p.price ? { current: p.price.display || null, was: p.price.was || null, currency: p.currency || null } : null,
      country: p.country ?? null,
      store: p.store ?? null,
      features: p.features ?? [],
      description: p.description ?? null,
      images: p.images ?? [],
      url: p.url ?? null,
      affiliateUrl: p.affiliateUrl ?? null,
    };
  }

  /** The conversion as plain JSON: every link, its outcome, the short link Amazon made for it (when one exists),
   *  and — for a product link — the whole scraped product: title, brand, prices, currency, country, images, features, description. */
  function resultJson() {
    const r = s.result;
    if (!r) return null;
    const product = productJson();
    return {
      source: source.value,
      converted: r.converted,
      links: r.links.map((l, i) => {
        const out = { original: l.original, status: l.status };
        if (l.status === 'ok') {
          out.url = l.url;
          if (l.asin) out.asin = l.asin;
          if (l.store) out.store = l.store;
          if (l.tag) out.tag = l.tag;
          const sh = s.shorts[i];
          if (sh?.url) {
            out.shortUrl = sh.url;
            if (sh.via) out.shortVia = sh.via;
          }
          // the product a dp/ link points at, once it has been read (the details panel uses the same data)
          if (product && l.asin && product.asin === l.asin) out.product = product;
        } else if (l.note) out.note = l.note;
        return out;
      }),
    };
  }

  function jsonCopyBtn() {
    return el('button', {
      class: 'btn btn--sm',
      type: 'button',
      'aria-label': 'Copy results as JSON',
      onclick: (e) => {
        const data = resultJson();
        if (!data) return;
        void copy(JSON.stringify(data, null, 2), e.currentTarget, 'JSON copied');
      },
    }, icon('code', { size: 15 }), 'JSON');
  }

  function drawResult() {
    resultHost.dataset.stale = 'false';
    const r = s.result;
    if (s.error) return resultHost.replaceChildren(el('p', { class: 'err', role: 'alert', text: s.error }));
    if (!r) return resultHost.replaceChildren();
    if (!r.links.length) {
      return resultHost.replaceChildren(el('p', { class: 'detail', text: 'No Amazon links in that text. This converts links to Amazon stores (products, searches, categories, deals) and Amazon’s short links (amzn.to, a.co, link.amazon).' }));
    }

    const n = r.links.length;
    const around = r.parts.some((p) => p.text && p.text.trim());
    const title = r.converted === n ? (n === 1 ? 'Your link' : `Your ${n} links`) : `${r.converted} of ${plural(n, 'link')} converted`;
    const copyAll = r.converted
      ? el('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: (e) => copy(r.text, e.currentTarget, around ? 'Message copied' : n === 1 ? 'Link copied' : 'Links copied') }, icon('copy', { size: 16 }), around ? 'Copy message' : n === 1 ? 'Copy link' : 'Copy all')
      : null;

    // the message as it will look in Telegram, links picked out, so you can see the words around them were left alone
    const bubble = around
      ? el(
          'article',
          { class: 'bubble az-bubble' },
          el('div', { class: 'bubble__who' }, el('span', { class: 'hue-5', text: 'Your message, converted' })),
          el(
            'p',
            { class: 'bubble__text' },
            r.parts.map((p) => {
              if (p.text !== undefined) return p.text;
              const l = r.links[p.link];
              return el('span', { class: `az-bubble__link${l.status === 'ok' ? '' : ' az-bubble__link--left'}`, text: l.status === 'ok' ? l.url : l.original });
            }),
          ),
        )
      : null;

    // replaceChildren would turn a null child into the text "null", so empty ones are left out
    resultHost.replaceChildren(...[el('div', { class: 'head' }, el('h2', { class: 'head__title', text: title }), copyAll, jsonCopyBtn()), bubble, el('ul', { class: 'az-links' }, r.links.map(linkRow))].filter(Boolean));
  }

  const help = el(
    'details',
    { class: 'az-help' },
    el('summary', { text: 'What gets converted?' }),
    el(
      'ul',
      {},
      el('li', { text: 'Product links from any Amazon store become the short form, amazon.in/dp/CODE?tag=yours. Everything that tracked the old link is dropped.' }),
      el('li', { text: 'Search, category and deal pages keep their address and get your tag.' }),
      el('li', { text: 'Short links (amzn.to, a.co, link.amazon) are opened to see where they lead, then converted. The result is the full Amazon link, because Amazon only makes short links itself.' }),
      el('li', { text: 'Another affiliate’s tag on a link is replaced with yours.' }),
      el('li', { text: 'Account, cart and checkout pages can’t earn commission, so they are left alone. So is everything that isn’t Amazon.' }),
    ),
  );

  // ---- the product reader --------------------------------------------------------------------------------------------
  // The same paste box serves both jobs: when a link you paste (or convert) is a product page, the product is read
  // as well and appears below the converted links.

  const pError = el('p', { class: 'err', role: 'alert' });
  const productHost = el('div', { class: 'pz-result', 'aria-live': 'polite' });
  const SHORT_LINK = /amzn\.to|a\.co|amzn\.(in|eu|asia)|link\.amazon|amzlinks\.in/i;

  /** The product a paste points at: a dp/CODE link (ASINs are nine or ten characters), or a lone short link. */
  function extractProductLink(text) {
    const urls = [...String(text).matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0]);
    if (!urls.length) return null;
    const dp = urls.find((u) => /\/dp\/[A-Z0-9]{9,10}(?![A-Z0-9])/i.test(u));
    if (dp) return dp;
    return urls.length === 1 && SHORT_LINK.test(urls[0]) ? urls[0] : null;
  }

  async function scrapeLink(link) {
    if (s.pBusy) return;
    s.pBusy = true;
    s.pError = '';
    s.product = null;
    pError.textContent = '';
    productHost.replaceChildren(el('div', { class: 'pz-loading' }, el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { text: 'Reading the product page…' })));
    try {
      const res = await api('POST', '/api/amazon/product', { link });
      s.product = res;
      s.mainImg = 0;
      // the post's "Buy now" is more useful as a short link, so ask Amazon for one (needs the saved login)
      if (res.affiliateUrl && s.amzn?.connected) void shortenProduct();
    } catch (err) {
      if (err instanceof AuthError) return;
      s.pError = err.message;
    } finally {
      s.pBusy = false;
    }
    drawProduct();
  }

  async function shortenProduct() {
    s.productShort = null;
    s.productShortBusy = true;
    drawProduct();
    try {
      const res = await api('POST', '/api/amzn/shortlink', { link: s.product.affiliateUrl });
      s.productShort = { url: res.url, via: res.via };
    } catch (err) {
      if (!(err instanceof AuthError)) s.productShort = { error: err.message };
    } finally {
      s.productShortBusy = false;
    }
    if (s.product) drawProduct();
  }

  /** Back to the section's quiet state: no product shown, no error. */
  function resetProduct() {
    s.product = null;
    s.pError = '';
    s.productShort = null;
    s.productShortBusy = false;
    pError.textContent = '';
    drawProduct();
  }

  const mainImg = el('img', { class: 'pz-main', alt: '', loading: 'lazy', decoding: 'async', onerror: (e) => e.currentTarget.closest('.pz-media')?.classList.add('pz-media--empty') });
  const thumbHost = el('div', { class: 'pz-thumbs', role: 'group', 'aria-label': 'Product photos' });
  const factsHost = el('div', { class: 'pz-facts' });
  const priceHost = el('div', { class: 'pz-price' });
  const titleHost = el('h3', { class: 'pz-title' });
  const subHost = el('div', { class: 'pz-sub' });
  const moreHost = el('div', { class: 'pz-more' });

  const copyPostBtn = el('button', { class: 'btn btn--primary btn--sm', type: 'button', onclick: (e) => copy(post(), e.currentTarget, 'Post copied') }, icon('copy', { size: 16 }), 'Copy post');
  const copyLinkBtn = el('button', { class: 'btn btn--sm', type: 'button', onclick: (e) => copy(s.product.affiliateUrl ?? s.product.url, e.currentTarget, 'Link copied') }, icon('copy', { size: 16 }), 'Copy link');
  const openBtn = el('a', { class: 'btn btn--sm', href: '#', target: '_blank', rel: 'noopener' }, icon('arrow', { size: 16 }), 'Open');

  /** The post this product turns into: scraped values, your tag on the link, title in bold, and the short link when Amazon made one. */
  function post() {
    const p = s.product;
    if (!p) return '';
    return buildPost({ ...productFields(p), bold: true, link: s.productShort?.url ?? p.affiliateUrl ?? p.url });
  }

  const pill = (label, title) => el('span', { class: 'pill', title }, label);
  const FIT = { ok: 'Fits under a photo (caption)', caption: 'Fits as a plain message', message: 'Longer than one message — split it up' };

  /** The short link Amazon made for this product, or the state it is in. */
  function shortLinkRow(affiliateUrl) {
    const st = s.productShort;
    const line = el('div', { class: 'amzn-short' });
    if (s.productShortBusy && !st) {
      line.replaceChildren(el('span', { class: 'spinner', 'aria-hidden': 'true' }), el('span', { class: 'amzn-short__label', text: 'Short link' }), el('span', { class: 'detail', text: 'Amazon is making one…' }));
      return line;
    }
    if (st?.url) {
      line.replaceChildren(
        el('span', { class: 'amzn-short__label', text: 'Short link' }),
        el('code', { class: 'amzn-short__url', text: st.url }),
        el('button', { class: 'btn btn--sm', type: 'button', 'aria-label': `Copy ${st.url}`, onclick: (e) => copy(st.url, e.currentTarget, 'Short link copied') }, icon('copy', { size: 15 }), 'Copy'),
      );
    } else if (st?.error) {
      line.replaceChildren(el('span', { class: 'amzn-short__label', text: 'Short link' }), el('span', { class: 'err', role: 'alert', text: st.error }));
    } else if (!s.amzn?.connected) {
      line.replaceChildren(el('span', { class: 'amzn-short__label', text: 'Short link' }), el('span', { class: 'detail', text: 'Connect Amazon (right panel) and it appears here, and is used in the post.' }));
    }
    return line;
  }

  function drawProduct() {
    pError.textContent = s.pError;
    if (s.pError) return productHost.replaceChildren();
    const p = s.product;
    if (!p) {
      return productHost.replaceChildren(
        el('div', { class: 'empty pz-empty' }, el('div', { class: 'empty__icon' }, icon('box', { size: 24 })), el('p', { class: 'empty__title', text: 'Nothing to show yet' }), el('p', { class: 'empty__text', text: 'Paste a link to one product on Amazon above (like a dp/CODE link) and its whole product comes back here: the photos, the prices, the features, the description — and a post for it.' })),
      );
    }

    // photos: the first is the big one, the rest switch it on click
    mainImg.src = p.images[s.mainImg] ?? '';
    mainImg.alt = `${p.title} — photo ${s.mainImg + 1} of ${p.images.length}`;
    thumbHost.replaceChildren(
      ...p.images.map((u, i) =>
        el(
          'button',
          {
            class: `pz-thumb${i === s.mainImg ? ' pz-thumb--on' : ''}`,
            type: 'button',
            'aria-label': `Show photo ${i + 1}`,
            'aria-pressed': String(i === s.mainImg),
            onclick: () => {
              s.mainImg = i;
              drawProduct();
            },
          },
          el('img', { src: u, alt: '', loading: 'lazy', decoding: 'async', onerror: (e) => e.currentTarget.closest('.pz-thumb')?.remove() }),
        ),
      ),
    );

    // the headline facts
    titleHost.textContent = p.title;
    const subParts = [];
    if (p.brand) subParts.push(p.brand);
    if (p.rating != null) subParts.push(`${p.rating} out of 5 stars`);
    if (p.reviews != null) subParts.push(`${p.reviews.toLocaleString()} ratings`);
    subHost.replaceChildren(...(subParts.length ? [el('span', { text: subParts.join(' · ') })] : []));

    // the price, with the struck-through one and the cut, when there is one
    const off = p.price?.display && p.price?.was ? percentOff(p.price.display, p.price.was) : null;
    priceHost.replaceChildren(
      ...[
        p.price?.display ? el('div', { class: 'pz-now', text: p.price.display }) : null,
        p.price?.was
          ? el('div', { class: 'pz-was' }, el('s', { text: p.price.was }), off ? el('span', { class: 'pill pill--ok', text: `${off}% off` }) : null)
          : null,
        p.availability ? el('div', { class: 'pz-stock', text: p.availability }) : null,
      ].filter(Boolean),
    );

    // where it is from, and what it is
    factsHost.replaceChildren(
      ...[
        p.country ? pill(p.country, `Sold on ${p.store}`) : null,
        p.currency ? pill(p.currency, 'The currency the prices are in') : null,
        p.asin ? el('button', { class: 'pill', type: 'button', title: 'Copy the product code (ASIN)', onclick: (e) => copy(p.asin, e.currentTarget, 'ASIN copied') }, p.asin, icon('copy', { size: 13 })) : null,
      ].filter(Boolean),
    );

    openBtn.href = p.url;

    // the rest of the product, and the post it becomes
    const text = post();
    moreHost.replaceChildren(
      ...[
        p.features?.length
          ? el(
              'details',
              { class: 'pz-block', open: true },
              el('summary', { text: `Key features (${p.features.length})` }),
              el('ul', { class: 'pz-feats' }, p.features.map((f) => el('li', { text: f }))),
            )
          : null,
        p.description ? el('details', { class: 'pz-block' }, el('summary', { text: 'Description' }), el('p', { class: 'pz-desc', text: p.description })) : null,
        p.affiliateUrl ? shortLinkRow(p.affiliateUrl) : null,
        text
          ? el(
              'div',
              { class: 'pz-post' },
              el('div', { class: 'head' }, el('h3', { class: 'head__title', text: 'As a Telegram post' }), el('span', { class: 'head__note', text: FIT[fits(text)] ?? '' })),
              el('article', { class: 'bubble' }, el('div', { class: 'bubble__who' }, el('span', { class: 'hue-5', text: 'How it will look' })), el('p', { class: 'bubble__text pz-post__text', text: text })),
              el('div', { class: 'pz-post__row' }, copyPostBtn, copyLinkBtn, openBtn, p.tag ? null : el('span', { class: 'pz-post__hint', text: 'The link has no tag yet — add one in “Your tags”.' })),
            )
          : null,
      ].filter(Boolean),
    );

    productHost.replaceChildren(el('article', { class: 'pz' }, el('div', { class: 'pz__grid' }, el('div', { class: 'pz-media' }, mainImg, p.images.length > 1 ? thumbHost : null), el('div', { class: 'pz__body' }, titleHost, subHost, priceHost, factsHost)), moreHost));
  }

  // ---- API access: the same endpoints this page uses, for other projects -----------------------------------------

  // The token is the server's (created at the first sign-in, not set in .env): samples start on the placeholder
  // and refill themselves with the real one once GET /api/token answers.
  let TOKEN = '<the API token>';
  const curl = (method, path, body) =>
    `curl -X ${method} ${location.origin}${path}` +
    (method === 'GET' ? '' : ` -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json"`) +
    (body ? ` -d '${JSON.stringify(body)}'` : '');

  const ENDPOINTS = [
    {
      method: 'POST',
      path: '/api/amazon/result',
      body: { text: 'https://www.amazon.in/dp/B0DQPPZ1T7' },
      what: 'JSON output — everything in one call: the converted link(s), the Amazon short link, and the scraped product (title, brand, price, was-price, currency, country, rating, images, features, description). Same shape as the JSON button on the result card.',
    },
    {
      method: 'POST',
      path: '/api/amazon/convert',
      body: { text: 'https://www.amazon.in/dp/B0DQPPZ1T7' },
      what: 'Convert any Amazon link (or a whole message) to your affiliate tag. Returns the links and the converted message.',
    },
    {
      method: 'POST',
      path: '/api/amazon/product',
      body: { link: 'https://www.amazon.in/dp/B0DQPPZ1T7' },
      what: 'Scrape a product: title, brand, price, was-price, currency, country, rating, images, features, description and the tagged link.',
    },
    {
      method: 'POST',
      path: '/api/amzn/shortlink',
      body: { link: 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=your-tag-21' },
      what: 'Ask Amazon to make a short link (amzn.to/…). Needs Amazon connected in the panel above; 409 until then.',
    },
    { method: 'GET', path: '/api/amzn/status', body: null, what: 'Whether the Amazon login for short links is connected.' },
    { method: 'GET', path: '/healthz', body: null, what: 'Server health check. No auth needed.' },
  ];

  function apiRow(ep) {
    const code = curl(ep.method, ep.path, ep.body);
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
      el('div', { class: 'az-api__code' }, el('pre', {}, el('code', { text: code })), copyBtn),
    );
  }

  function apiSection() {
    const host = el('div', { class: 'az-api' });
    const fill = () =>
      host.replaceChildren(
        el(
          'p',
          { class: 'az-api__intro' },
          'Send your API token as a bearer header — ',
          el('code', { text: 'Authorization: Bearer ' + TOKEN }),
          ' — and the endpoints return JSON. The base URL is this page’s address, ',
          el('code', { text: location.origin }),
          '.',
        ),
        ...ENDPOINTS.map(apiRow),
      );
    fill();
    api('GET', '/api/token')
      .then((r) => {
        if (r?.token && r.token !== TOKEN) {
          TOKEN = r.token;
          fill();
        }
      })
      .catch(() => {
        /* the samples keep the placeholder; everything else on the page still works */
      });
    return el(
      'section',
      {},
      el('div', { class: 'head' }, el('h2', { class: 'head__title', text: 'API' }), el('span', { class: 'head__note', text: 'Call these from your own projects' })),
      host,
    );
  }

  const stage = el(
    'main',
    { class: 'stage' },
    gate,
    el(
      'section',
      {},
      el('div', { class: 'head' }, el('h2', { class: 'head__title', text: 'Amazon links' }), el('span', { class: 'head__note', text: 'Up to 25 links at a time' })),
      el('div', { class: 'az-conv' }, source, el('div', { class: 'az-actions' }, convertBtn, clearBtn, el('span', { class: 'az-actions__hint', text: 'Ctrl + Enter' })), resultHost, help),
    ),
    el(
      'section',
      {},
      el('div', { class: 'head' }, el('h2', { class: 'head__title', text: 'Product details' }), el('span', { class: 'head__note', text: 'Read from a product link you paste above' })),
      el('div', { class: 'az-conv' }, pError, productHost),
    ),
    apiSection(),
  );

  const root = el(
    'div',
    {},
    el('section', { class: 'hero hero--plain' }, el('h1', { class: 'hero__title', text: 'Turn any Amazon link into yours.' }), el('p', { class: 'hero__sub', text: 'Paste a link, or a whole message with links in it. Every Amazon link comes back with your affiliate tag — and a product link reads back the whole product: photos, prices, features and a post for it.' })),
    el('div', { class: 'layout' }, stage, rail),
  );

  syncBusy();
  drawRows();
  api('GET', '/api/settings/amazon')
    .then((res) => {
      s.stores = res.stores;
      s.loaded = true;
      adopt(res.settings);
    })
    .catch((err) => {
      if (!(err instanceof AuthError)) saveError.textContent = `Can’t load your tags: ${err.message}`;
    });

  return root;
}
