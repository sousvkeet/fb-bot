import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, test } from 'node:test';
import {
  asinOf,
  classifyHost,
  cleanTag,
  convertMessage,
  convertText,
  findLinks,
  MAX_LINKS,
  normalizeAmazonSettings,
  pickTag,
  ResolveError,
  resolveShortLink,
  STORES,
  storeHost,
  withTag,
} from '../src/amazon.js';
import { ValidationError } from '../src/rules.js';
import { DASH_LOGIN, makeConfig, makeStack, makeStore, startServer } from './helpers.js';

const raws = (text) => findLinks(text).map((l) => l.raw);
const tagged = (href, tag = 'me-21', store) => {
  const url = new URL(href);
  return withTag(url, store ?? classifyHost(url.hostname).store, tag, classifyHost(url.hostname).direct).href;
};

// ---------------------------------------------------------------------------------------------------------------------
describe('tags and settings', () => {
  test('a tag is letters, numbers and dashes; a pasted link or "tag=…" is reduced to its tag', () => {
    assert.equal(cleanTag('  yourname-21 '), 'yourname-21');
    assert.equal(cleanTag(''), '');
    assert.equal(cleanTag(undefined), '');
    assert.equal(cleanTag('tag=shop-20'), 'shop-20');
    assert.equal(cleanTag('https://www.amazon.in/dp/B0C1234567?linkCode=ll1&tag=myshop-21&th=1'), 'myshop-21');
    assert.equal(cleanTag('https://www.amazon.in/dp/B0C1234567?tag=my%2Dshop-21'), 'my-shop-21');
    for (const bad of ['my shop', 'shop!', 'a', '-shop-21', 'x'.repeat(41), 'sh/op-21', 'shop-21&tag=evil']) {
      assert.throws(() => cleanTag(bad), (e) => e instanceof ValidationError && /isn't an Amazon tag/.test(e.message), bad);
    }
    assert.throws(() => cleanTag('my shop'), /“my shop”/, 'the message names what was typed');
  });

  test('a tag can never carry anything else into the link it is added to', () => {
    for (const evil of ['x-21&tag=other-21', 'x-21#frag', 'x-21?y=1', 'x 21', 'x-21\n']) {
      const out = (() => { try { return cleanTag(evil); } catch { return null; } })();
      assert.ok(out === null || /^[A-Za-z0-9_-]+$/.test(out), `${JSON.stringify(evil)} → ${JSON.stringify(out)}`);
    }
  });

  test('store names are understood however they are typed, and only real stores are accepted', () => {
    assert.equal(storeHost('amazon.in'), 'amazon.in');
    assert.equal(storeHost('www.Amazon.IN'), 'amazon.in');
    assert.equal(storeHost('https://www.amazon.co.uk/dp/x'), 'amazon.co.uk');
    assert.equal(storeHost('aws.amazon.com'), null);
    assert.equal(storeHost('amazon.cn'), null);
    assert.equal(storeHost('example.com'), null);
    assert.equal(new Set(STORES.map((s) => s.host)).size, STORES.length, 'no store listed twice');
    assert.ok(STORES.every((s) => s.name && /^amazon\./.test(s.host)));
  });

  test('settings update partially, tidy what was typed, and refuse nonsense', () => {
    const empty = normalizeAmazonSettings({});
    assert.deepEqual(empty, { tag: '', stores: {} });

    const a = normalizeAmazonSettings({ tag: 'main-21' });
    assert.deepEqual(a, { tag: 'main-21', stores: {} });
    const b = normalizeAmazonSettings({ stores: { 'www.Amazon.com': ' us-20 ', 'amazon.de': 'de-21', 'amazon.fr': '' } }, a);
    assert.deepEqual(b, { tag: 'main-21', stores: { 'amazon.com': 'us-20', 'amazon.de': 'de-21' } }, 'main tag kept; empty store tag dropped');
    const c = normalizeAmazonSettings({ tag: '' }, b);
    assert.deepEqual(c, { tag: '', stores: b.stores }, 'clearing one part leaves the other');
    assert.deepEqual(normalizeAmazonSettings({ stores: {} }, b).stores, {}, 'stores are replaced as a whole when given');
    assert.deepEqual(b.stores, { 'amazon.com': 'us-20', 'amazon.de': 'de-21' }, 'the previous settings are not modified');

    assert.throws(() => normalizeAmazonSettings({ stores: { 'amazon.cn': 'x-21' } }), /isn't an Amazon store/);
    assert.throws(() => normalizeAmazonSettings({ stores: { 'amazon.in': 'bad tag' } }), ValidationError);
    assert.throws(() => normalizeAmazonSettings({ stores: [['amazon.in', 'x-21']] }), ValidationError);
    assert.throws(() => normalizeAmazonSettings({ stores: null }), ValidationError);
    assert.throws(() => normalizeAmazonSettings('tag'), ValidationError);
    assert.throws(() => normalizeAmazonSettings([]), ValidationError);
  });

  test('a store\'s own tag wins over the main one; with neither there is no tag', () => {
    const s = { tag: 'main-21', stores: { 'amazon.com': 'us-20' } };
    assert.deepEqual(pickTag(s, 'amazon.com'), { tag: 'us-20', from: 'store' });
    assert.deepEqual(pickTag(s, 'amazon.in'), { tag: 'main-21', from: 'main' });
    assert.equal(pickTag({ tag: '', stores: { 'amazon.com': 'us-20' } }, 'amazon.in'), null);
    assert.equal(pickTag({ tag: '', stores: {} }, 'amazon.in'), null);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('finding Amazon links in text', () => {
  test('finds links of every kind, in order, with the words around them left out', () => {
    const text = 'Deal: https://www.amazon.in/dp/B0C1234567 and amazon.com/gp/product/B000000001?x=1 plus https://amzn.to/3xYz, https://a.co/d/abc123, link.amazon/B09auuE0w.';
    assert.deepEqual(raws(text), ['https://www.amazon.in/dp/B0C1234567', 'amazon.com/gp/product/B000000001?x=1', 'https://amzn.to/3xYz', 'https://a.co/d/abc123', 'link.amazon/B09auuE0w']);
    const found = findLinks(text);
    assert.deepEqual(found.map((l) => l.kind), ['store', 'store', 'short', 'short', 'short']);
    for (const l of found) assert.equal(text.slice(l.start, l.end), l.raw, 'positions point at the link');
  });

  test('sentence punctuation, markdown and unbalanced brackets are not part of the link', () => {
    assert.deepEqual(raws('(https://www.amazon.in/dp/B0C1234567).'), ['https://www.amazon.in/dp/B0C1234567']);
    assert.deepEqual(raws('[buy](https://amzn.to/abc)'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('see https://amzn.to/abc, then'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('*https://amzn.to/abc*'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('<https://amzn.to/abc>'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('"https://amzn.to/abc"'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('Link:https://amzn.to/abc'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('is this it? https://amzn.to/abc?'), ['https://amzn.to/abc']);
    assert.deepEqual(raws('https://www.amazon.com/Foo_(bar)/dp/B0C1234567'), ['https://www.amazon.com/Foo_(bar)/dp/B0C1234567'], 'balanced brackets belong to the link');
    assert.deepEqual(raws('https://www.amazon.in/s?k=a+b\nnext line'), ['https://www.amazon.in/s?k=a+b'], 'a line break ends it');
  });

  test('links without https:// are found when they have a path, and not when they are just a word', () => {
    assert.deepEqual(raws('amazon.in/dp/B0C1234567'), ['amazon.in/dp/B0C1234567']);
    assert.deepEqual(raws('www.amazon.in/dp/B0C1234567'), ['www.amazon.in/dp/B0C1234567']);
    assert.deepEqual(raws('amzn.to/3xYz'), ['amzn.to/3xYz']);
    assert.deepEqual(raws('I buy everything on amazon.in these days'), []);
    assert.deepEqual(raws('Shop at www.amazon.in.'), []);
    assert.deepEqual(raws('https://www.amazon.in'), ['https://www.amazon.in'], 'with a scheme it is clearly a link');
  });

  test('look-alikes, other Amazon services, addresses and ports are not Amazon store links', () => {
    for (const text of [
      'https://aws.amazon.com/ec2',
      'https://music.amazon.com/albums/x',
      'https://sellercentral.amazon.in/x',
      'https://amazon.in.evil.example/dp/B0C1234567',
      'https://notamazon.com/dp/B0C1234567',
      'https://evil.example/amazon.in/dp/B0C1234567',
      'https://evil.example/?u=https://amzn.to/abc',
      'mail me@amazon.com',
      'https://amazon.in@evil.example/dp/B0C1234567',
      'https://user:pw@www.amazon.in/dp/B0C1234567',
      'https://www.amazon.in:8443/dp/B0C1234567',
      'https://amazon.cn/dp/B0C1234567',
      'https://amzn.to.evil.example/x',
      'https://xn--amzon-gsa.in/dp/B0C1234567',
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
      'https://localhost/amzn.to/x',
    ]) {
      assert.deepEqual(raws(text), [], text);
    }
  });

  test('mobile and www hosts are the same store; other subdomains are not', () => {
    assert.deepEqual(classifyHost('m.amazon.in'), { kind: 'store', store: 'amazon.in' });
    assert.deepEqual(classifyHost('WWW.Amazon.CO.UK'), { kind: 'store', store: 'amazon.co.uk' });
    assert.deepEqual(classifyHost('amazon.in.'), { kind: 'store', store: 'amazon.in' });
    assert.deepEqual(classifyHost('amzn.com'), { kind: 'store', store: 'amazon.com', direct: true });
    for (const h of ['amzn.to', 'a.co', 'amzn.in', 'amzn.eu', 'amzn.asia', 'www.amzn.to', 'link.amazon', 'www.link.amazon', 'amzlinks.in']) assert.equal(classifyHost(h)?.kind, 'short', h);
    assert.equal(classifyHost('link.amazon.evil.example'), null, 'a lookalike of the short-link host is not one');
    for (const h of ['aws.amazon.com', 'amazon.in.evil.example', 'a.co.evil.example', 'bamzn.to', 'evil-a.co', 'example.com']) assert.equal(classifyHost(h), null, h);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('putting a tag on a link', () => {
  test('every way Amazon writes a product address becomes the same short, clean link', () => {
    const want = 'https://www.amazon.in/dp/B0C1234567?tag=me-21';
    for (const href of [
      'https://www.amazon.in/dp/B0C1234567',
      'https://www.amazon.in/dp/B0C1234567/',
      'http://amazon.in/dp/B0C1234567',
      'https://m.amazon.in/dp/B0C1234567',
      'https://www.amazon.in/Tenom-Heavy-Duty-Garlic-Press/dp/B0C1234567/ref=sr_1_3?crid=ABC&sprefix=garlic&th=1&psc=1',
      'https://www.amazon.in/gp/product/B0C1234567?smid=A1&psc=1',
      'https://www.amazon.in/gp/aw/d/B0C1234567',
      'https://www.amazon.in/gp/offer-listing/B0C1234567',
      'https://www.amazon.in/product/B0C1234567',
      'https://www.amazon.in/exec/obidos/ASIN/B0C1234567/other-21',
      'https://www.amazon.in/-/hi/%E0%A4%A8%E0%A4%BE%E0%A4%AE/dp/B0C1234567',
      'https://www.amazon.in/dp/b0c1234567',
      'https://www.amazon.in/dp/B0C1234567?pd_rd_i=B0C1234567&pf_rd_p=abc&linkCode=ll1&ascsubtag=x&creative=9325&camp=1789',
      'https://www.amazon.in/dp/B0C1234567#customerReviews',
    ]) {
      assert.equal(tagged(href), want, href);
    }
  });

  test('the link stays in the store it came from', () => {
    assert.equal(tagged('https://www.amazon.de/dp/B0C1234567'), 'https://www.amazon.de/dp/B0C1234567?tag=me-21');
    assert.equal(tagged('https://www.amazon.co.uk/dp/B0C1234567'), 'https://www.amazon.co.uk/dp/B0C1234567?tag=me-21');
    assert.equal(tagged('https://www.amazon.com/dp/B0C1234567'), 'https://www.amazon.com/dp/B0C1234567?tag=me-21');
  });

  test('amzn.com/CODE is a product in the US store', () => {
    assert.equal(tagged('https://amzn.com/B0C1234567'), 'https://www.amazon.com/dp/B0C1234567?tag=me-21');
    assert.equal(tagged('https://www.amzn.com/dp/B0C1234567'), 'https://www.amazon.com/dp/B0C1234567?tag=me-21');
    assert.equal(asinOf(new URL('https://www.amazon.in/B0C1234567'), false), null, 'only amzn.com uses the bare form');
  });

  test('somebody else\'s tag is replaced, and reported when it differed', () => {
    const own = withTag(new URL('https://www.amazon.in/dp/B0C1234567?tag=rival-21'), 'amazon.in', 'me-21');
    assert.equal(own.href, 'https://www.amazon.in/dp/B0C1234567?tag=me-21');
    assert.equal(own.replaced, 'rival-21');
    assert.equal(withTag(new URL('https://www.amazon.in/dp/B0C1234567?tag=me-21'), 'amazon.in', 'me-21').replaced, null, 'already yours: nothing replaced');
    assert.equal(withTag(new URL('https://www.amazon.in/dp/B0C1234567'), 'amazon.in', 'me-21').replaced, null);
    const search = withTag(new URL('https://www.amazon.in/s?k=garlic&tag=rival-21'), 'amazon.in', 'me-21');
    assert.equal(search.replaced, 'rival-21');
    assert.equal(search.asin, null);
    assert.equal(own.asin, 'B0C1234567');
  });

  test('searches, categories and deal pages keep what matters and lose the tracking', () => {
    assert.equal(tagged('https://www.amazon.in/s?k=garlic+press&ref=nb_sb_noss&qid=1700000000&crid=XYZ&sprefix=gar&rnid=123'), 'https://www.amazon.in/s?k=garlic+press&rnid=123&tag=me-21', 'the search words and the filter stay');
    assert.equal(tagged('https://www.amazon.in/gp/bestsellers/kitchen/ref=zg_bs_nav_kitchen_0'), 'https://www.amazon.in/gp/bestsellers/kitchen?tag=me-21', 'a trailing /ref=… is only tracking');
    assert.equal(tagged('https://www.amazon.in/deals?utm_source=x&fbclid=1&gclid=2#top'), 'https://www.amazon.in/deals?tag=me-21');
    assert.equal(tagged('https://www.amazon.in/b?node=1380072031&pf_rd_r=A&pf_rd_p=B'), 'https://www.amazon.in/b?node=1380072031&tag=me-21');
    assert.equal(tagged('https://www.amazon.in/stores/Brand/page/ABC-123?ref_=ast_bln'), 'https://www.amazon.in/stores/Brand/page/ABC-123?tag=me-21');
    assert.equal(tagged('http://m.amazon.in/s?k=a'), 'https://www.amazon.in/s?k=a&tag=me-21', 'https and the www host');
    assert.equal(tagged('https://www.amazon.in'), 'https://www.amazon.in/?tag=me-21');
  });

  test('a code that is not a product code is not mistaken for one', () => {
    assert.equal(asinOf(new URL('https://www.amazon.in/dp/B0C12345')), null, 'eight characters');
    assert.equal(asinOf(new URL('https://www.amazon.in/dp/B0C12345678')), null, 'eleven characters');
    assert.equal(asinOf(new URL('https://www.amazon.in/dp/B0C12345-7')), null);
    assert.equal(asinOf(new URL('https://www.amazon.in/dp/B0C1234567')), 'B0C1234567');
    assert.equal(asinOf(new URL('https://www.amazon.in/dp/B0DQPZ1T7')), 'B0DQPZ1T7', 'nine characters are a real ASIN length for older products');
  });

  test('a nine-character product address becomes the same short, clean link', () => {
    assert.equal(tagged('https://www.amazon.in/dp/B0DQPZ1T7?psc=1'), 'https://www.amazon.in/dp/B0DQPZ1T7?tag=me-21');
    assert.equal(tagged('https://amzn.com/B0DQPZ1T7'), 'https://www.amazon.com/dp/B0DQPZ1T7?tag=me-21');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('converting a text', () => {
  const settings = { tag: 'main-21', stores: { 'amazon.com': 'us-20' } };
  const noNetwork = async () => {
    throw new Error('this test must not open a short link');
  };

  test('the words around the links are left exactly as they were', async () => {
    const text = '🔥 Loot!! ₹399 only   \nBuy: https://www.amazon.in/dp/B0C1234567?tag=rival-21 now.\n\n\tHurry — limited stock!  ';
    const r = await convertText(text, settings, { resolve: noNetwork });
    assert.equal(r.text, '🔥 Loot!! ₹399 only   \nBuy: https://www.amazon.in/dp/B0C1234567?tag=main-21 now.\n\n\tHurry — limited stock!  ');
    assert.equal(r.converted, 1);
    assert.equal(r.links[0].status, 'ok');
  });

  test('every link is converted with the tag of its own store, else the main tag', async () => {
    const r = await convertText('https://www.amazon.com/dp/B000000001 https://www.amazon.in/dp/B000000002 https://www.amazon.de/dp/B000000003', settings, { resolve: noNetwork });
    assert.equal(r.text, 'https://www.amazon.com/dp/B000000001?tag=us-20 https://www.amazon.in/dp/B000000002?tag=main-21 https://www.amazon.de/dp/B000000003?tag=main-21');
    assert.deepEqual(r.links.map((l) => [l.store, l.tag, l.tagFrom]), [['amazon.com', 'us-20', 'store'], ['amazon.in', 'main-21', 'main'], ['amazon.de', 'main-21', 'main']]);
  });

  test('the parts rebuild the text, so a screen can show the links apart from the words', async () => {
    const text = 'a https://www.amazon.in/dp/B0C1234567 b https://www.amazon.in/cart c';
    const r = await convertText(text, settings, { resolve: noNetwork });
    assert.deepEqual(r.parts, [{ text: 'a ' }, { link: 0 }, { text: ' b ' }, { link: 1 }, { text: ' c' }]);
    const rebuilt = r.parts.map((p) => (p.text !== undefined ? p.text : r.links[p.link].status === 'ok' ? r.links[p.link].url : r.links[p.link].original)).join('');
    assert.equal(rebuilt, r.text);
  });

  test('a store with no tag, and nothing to fall back on, is reported and left as it was', async () => {
    const onlyUs = { tag: '', stores: { 'amazon.com': 'us-20' } };
    const r = await convertText('https://www.amazon.in/dp/B000000002 and https://www.amazon.com/dp/B000000001', onlyUs, { resolve: noNetwork });
    assert.equal(r.text, 'https://www.amazon.in/dp/B000000002 and https://www.amazon.com/dp/B000000001?tag=us-20');
    assert.equal(r.links[0].status, 'needs_tag');
    assert.equal(r.links[0].store, 'amazon.in');
    assert.match(r.links[0].note, /amazon\.in/);
    assert.equal(r.links[1].status, 'ok');
    assert.equal(r.converted, 1);

    const none = await convertText('https://www.amazon.in/dp/B000000002', { tag: '', stores: {} }, { resolve: noNetwork });
    assert.equal(none.text, 'https://www.amazon.in/dp/B000000002');
    assert.equal(none.links[0].status, 'needs_tag');
  });

  test('account, cart and checkout pages are left alone, as is everything that is not Amazon', async () => {
    const text = 'https://www.amazon.in/gp/cart/view.html https://www.amazon.in/ap/signin?x=1 https://www.amazon.in/gp/css/order-history https://www.amazon.in/gp/buy/spc/handlers/display.html https://example.com/dp/B0C1234567 https://aws.amazon.com/ec2';
    const r = await convertText(text, settings, { resolve: noNetwork });
    assert.equal(r.text, text);
    assert.equal(r.links.length, 4);
    assert.ok(r.links.every((l) => l.status === 'skipped'));
    assert.equal(r.converted, 0);
  });

  test('text without Amazon links comes back unchanged with no links', async () => {
    for (const text of ['hello', '', '   ', 'https://example.com/x', undefined]) {
      const r = await convertText(text, settings, { resolve: noNetwork });
      assert.equal(r.text, String(text ?? ''));
      assert.deepEqual(r.links, []);
      assert.equal(r.converted, 0);
    }
  });

  test('short links are opened and converted; a link pasted twice is opened once', async () => {
    const opened = [];
    const resolve = async (href, opts) => {
      opened.push(href);
      assert.equal(typeof opts.deadline, 'number', 'the resolver is told how long it has');
      return 'https://www.amazon.in/Some-Product/dp/B0CXYZ1234/ref=sr_1_1?tag=rival-21&linkCode=ll1&th=1';
    };
    const r = await convertText('One https://amzn.to/3Good two https://amzn.to/3Good', settings, { resolve });
    assert.deepEqual(opened, ['https://amzn.to/3Good']);
    assert.equal(r.text, 'One https://www.amazon.in/dp/B0CXYZ1234?tag=main-21 two https://www.amazon.in/dp/B0CXYZ1234?tag=main-21');
    assert.equal(r.links[0].viaShort, 'amzn.to');
    assert.equal(r.links[0].replaced, 'rival-21');
    assert.equal(r.links[0].original, 'https://amzn.to/3Good');
    assert.equal(r.links[0].asin, 'B0CXYZ1234');
  });

  test('the tag comes from the store the short link leads to', async () => {
    const r = await convertText('https://a.co/d/abc', settings, { resolve: async () => 'https://www.amazon.com/dp/B07ABCDEFG?tag=other-20' });
    assert.equal(r.text, 'https://www.amazon.com/dp/B07ABCDEFG?tag=us-20');
    assert.equal(r.links[0].tagFrom, 'store');
  });

  test('a short link that cannot be opened is reported with the reason and left as it was', async () => {
    const text = 'x https://amzn.to/dead y https://a.co/d/boom z';
    const resolve = async (href) => {
      if (href.includes('dead')) throw new ResolveError("Amazon doesn't know this short link. It may have expired or been mistyped.");
      throw new Error('ECONNRESET at 10.1.2.3:443 — internal detail');
    };
    const r = await convertText(text, settings, { resolve });
    assert.equal(r.text, text);
    assert.deepEqual(r.links.map((l) => l.status), ['failed', 'failed']);
    assert.match(r.links[0].note, /doesn't know this short link/);
    assert.equal(r.links[1].note, "Couldn't open this short link.", 'an unexpected error is not shown to the user');
    assert.ok(!JSON.stringify(r).includes('ECONNRESET'));
  });

  test('a short link that leads anywhere but an Amazon page is not converted', async () => {
    const cases = {
      'https://amzn.to/a': ['https://example.com/dp/B0C1234567', /doesn't lead to an Amazon store page/],
      'https://amzn.to/b': ['https://www.amazon.in/', /doesn't point to a page/],
      'https://amzn.to/c': ['not a url at all', /doesn't lead to an Amazon store page/],
      'https://amzn.to/d': ['https://amzn.to/e', /doesn't lead to an Amazon store page/],
    };
    for (const [short, [leadsTo, note]] of Object.entries(cases)) {
      const r = await convertText(short, settings, { resolve: async () => leadsTo });
      assert.equal(r.text, short, short);
      assert.equal(r.links[0].status, 'failed', short);
      assert.match(r.links[0].note, note, short);
    }
    const cart = await convertText('https://amzn.to/f', settings, { resolve: async () => 'https://www.amazon.in/gp/cart/view.html' });
    assert.equal(cart.links[0].status, 'skipped', 'a short link to a cart page is left alone like any other');
  });

  test('no more than four short links are opened at once, and every one of them is converted', async () => {
    let inFlight = 0;
    let peak = 0;
    const resolve = async (href) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return `https://www.amazon.in/dp/B0C12345${href.slice(-2)}`;
    };
    const text = Array.from({ length: 12 }, (_, i) => `https://amzn.to/x${String(i).padStart(2, '0')}`).join('\n');
    const r = await convertText(text, settings, { resolve });
    assert.equal(r.converted, 12);
    assert.ok(peak <= 4 && peak > 1, `peak ${peak}`);
    assert.deepEqual(r.links.map((l) => l.asin), Array.from({ length: 12 }, (_, i) => `B0C12345${String(i).padStart(2, '0')}`), 'results keep the order of the links');
  });

  test(`up to ${MAX_LINKS} links at a time`, async () => {
    const make = (n) => Array.from({ length: n }, (_, i) => `https://www.amazon.in/dp/B0C${String(1234000 + i)}`).join(' ');
    assert.equal((await convertText(make(MAX_LINKS), settings, { resolve: noNetwork })).converted, MAX_LINKS);
    await assert.rejects(convertText(make(MAX_LINKS + 1), settings, { resolve: noNetwork }), (e) => e instanceof ValidationError && new RegExp(`${MAX_LINKS + 1} Amazon links`).test(e.message));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('converting a Telegram message', () => {
  const SETTINGS = { tag: 'me-21', stores: {} };
  const NEW = 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=me-21';
  const LONG = 'https://www.amazon.in/dp/B0DQPPZ1T7?ref=sr_1_1&utm_source=telegram&th=1'; // longer than NEW: the text shrinks
  class Entity { constructor(className, offset, length, extra = {}) { Object.assign(this, { className, offset, length }, extra); } }
  const spans = (entities) => entities.map((e) => [e.className.replace('MessageEntity', ''), e.offset, e.length]);
  const never = () => { throw new Error('no short link should be opened'); };

  test('the link is swapped and what comes after it moves with it', async () => {
    const text = `Deal! ${LONG} only today`;
    const r = await convertMessage(text, [new Entity('MessageEntityBold', 0, 5), new Entity('MessageEntityItalic', text.indexOf('only'), 4)], SETTINGS, { resolve: never });
    assert.equal(r.text, `Deal! ${NEW} only today`);
    assert.equal(r.converted, 1);
    assert.deepEqual(spans(r.entities), [['Bold', 0, 5], ['Italic', `Deal! ${NEW} `.length, 4]]);
  });

  test('an entity that covers a link grows or shrinks with it, and the link entity follows the new link', async () => {
    const text = `Look: ${LONG}!`;
    const start = text.indexOf('https');
    const r = await convertMessage(text, [new Entity('MessageEntityBold', 0, text.length), new Entity('MessageEntityUrl', start, LONG.length)], SETTINGS, { resolve: never });
    assert.equal(r.text, `Look: ${NEW}!`);
    assert.deepEqual(spans(r.entities), [['Bold', 0, r.text.length], ['Url', start, NEW.length]]);
  });

  test('a link behind words keeps its words and gets the new address; the entity keeps its Telegram class', async () => {
    const hidden = new Entity('MessageEntityTextUrl', 4, 8, { url: LONG });
    const r = await convertMessage('Buy right now', [hidden], SETTINGS, { resolve: never });
    assert.equal(r.text, 'Buy right now');
    assert.equal(r.converted, 1);
    assert.equal(r.entities[0].url, NEW);
    assert.equal(r.entities[0] instanceof Entity, true);
    assert.deepEqual(spans(r.entities), [['TextUrl', 4, 8]]);
    assert.equal(hidden.url, LONG, 'the message that came in is not changed');
  });

  test('positions are counted the way Telegram counts them: emoji take two places', async () => {
    const text = `🔥🔥 ${LONG} 👍`;
    const r = await convertMessage(text, [new Entity('MessageEntityBold', 0, 4), new Entity('MessageEntityBold', text.length - 2, 2)], SETTINGS, { resolve: never });
    assert.equal(r.text, `🔥🔥 ${NEW} 👍`);
    assert.deepEqual(spans(r.entities), [['Bold', 0, 4], ['Bold', r.text.length - 2, 2]]);
  });

  test('two links are both swapped, each entity landing in the right place', async () => {
    const a = 'https://www.amazon.in/dp/B0DQPPZ1T7?ref=aa';
    const b = 'https://amazon.com/gp/product/B000000001/ref=x';
    const text = `${a} then ${b} end`;
    const r = await convertMessage(text, [new Entity('MessageEntityCode', text.indexOf('then'), 4), new Entity('MessageEntityBold', text.indexOf('end'), 3)], SETTINGS, { resolve: never });
    assert.equal(r.text, `${NEW} then https://www.amazon.com/dp/B000000001?tag=me-21 end`);
    assert.equal(r.text.slice(r.entities[0].offset, r.entities[0].offset + 4), 'then');
    assert.equal(r.text.slice(r.entities[1].offset, r.entities[1].offset + 3), 'end');
  });

  test('amzn.to short links are opened, once each, and the words and formatting around them stay', async () => {
    const opened = [];
    const resolve = async (href) => (opened.push(href), 'https://www.amazon.in/dp/B0DQPPZ1T7?psc=1');
    const text = 'a https://amzn.to/4Adtkbf b https://amzn.to/4Adtkbf c';
    const r = await convertMessage(text, [new Entity('MessageEntityBold', text.indexOf('c'), 1)], SETTINGS, { resolve });
    assert.deepEqual(opened, ['https://amzn.to/4Adtkbf']);
    assert.equal(r.text, `a ${NEW} b ${NEW} c`);
    assert.equal(r.text[r.entities[0].offset], 'c');
  });

  test('a link that cannot be converted is left alone and reported; carts and account pages are not a problem', async () => {
    const entities = [new Entity('MessageEntityBold', 0, 3)];
    const text = 'Hey https://www.amazon.in/dp/B0DQPPZ1T7 and https://www.amazon.in/gp/cart/view.html and https://amzn.to/dead';

    const noTag = await convertMessage(text, entities, { tag: '', stores: {} }, { resolve: async () => { throw new ResolveError("Amazon doesn't know this short link. It may have expired or been mistyped."); } });
    assert.equal(noTag.text, text);
    assert.equal(noTag.converted, 0);
    assert.equal(noTag.entities, entities, 'untouched entities are handed back as they were');
    assert.deepEqual(noTag.problems.map((p) => p.status), ['needs_tag', 'failed'], 'one note per reason, the cart page is not one');

    const half = await convertMessage(text, entities, SETTINGS, { resolve: async () => { throw new ResolveError('Amazon took too long to answer. Try again in a moment.'); } });
    assert.equal(half.text, text.replace('https://www.amazon.in/dp/B0DQPPZ1T7', NEW));
    assert.equal(half.converted, 1);
    assert.deepEqual(half.problems.map((p) => p.status), ['failed']);
  });

  test('with a short-link maker, each link goes out as its short link (made from the tagged link), and the formatting follows', async () => {
    const asked = [];
    const shorten = async (href) => (asked.push(href), `https://amzn.to/${asked.length}`);
    const text = `Deal! ${LONG} only today`;
    const hidden = new Entity('MessageEntityTextUrl', 0, 5, { url: 'https://www.amazon.in/dp/B000000001?ref=x' });
    const r = await convertMessage(text, [hidden, new Entity('MessageEntityItalic', text.indexOf('only'), 4)], SETTINGS, { resolve: never, shorten });
    assert.deepEqual(asked, [NEW, 'https://www.amazon.in/dp/B000000001?tag=me-21'], 'Amazon is given the link with your tag, never the original');
    assert.equal(r.text, 'Deal! https://amzn.to/1 only today', 'the link in the text was asked for first');
    assert.deepEqual([r.converted, r.shortened], [2, 2]);
    assert.equal(r.entities[0].url, 'https://amzn.to/2', 'a link behind words gets its short link too');
    assert.equal(r.text.slice(r.entities[1].offset, r.entities[1].offset + 4), 'only', 'what comes after the shorter link moved with it');
    assert.deepEqual(r.problems, []);
  });

  test('a link pasted twice is shortened once; links that were not converted are never sent to Amazon', async () => {
    const asked = [];
    const shorten = async (href) => (asked.push(href), 'https://amzn.to/x');
    const r = await convertMessage(`${LONG} and ${LONG} and https://www.amazon.in/gp/cart/view.html`, [], SETTINGS, { resolve: never, shorten });
    assert.equal(asked.length, 1);
    assert.equal(r.text, 'https://amzn.to/x and https://amzn.to/x and https://www.amazon.in/gp/cart/view.html');
    assert.equal(r.shortened, 2);

    const none = await convertMessage(LONG, [], { tag: '', stores: {} }, { resolve: never, shorten });
    assert.equal(asked.length, 1, 'with no tag nothing was converted, so there was nothing to shorten');
    assert.equal(none.shortened, 0);
  });

  test('a short link that cannot be made keeps the tagged link and says why; the others are still shortened', async () => {
    const other = 'https://www.amazon.in/dp/B000000002?ref=x';
    const shorten = async (href) => {
      if (href.includes('B000000002')) throw Object.assign(new Error('Connect Amazon first (the Amazon links page, side panel) to get short links.'), { status: 409 });
      return 'https://amzn.to/ok';
    };
    const r = await convertMessage(`${LONG} ${other}`, [], SETTINGS, { resolve: never, shorten });
    assert.equal(r.text, `https://amzn.to/ok https://www.amazon.in/dp/B000000002?tag=me-21`);
    assert.deepEqual([r.converted, r.shortened], [2, 1]);
    assert.deepEqual(r.problems.map((p) => [p.status, p.note]), [['short_failed', 'Connect Amazon first (the Amazon links page, side panel) to get short links. The tagged link was used instead.']]);

    const all = await convertMessage(`${LONG} ${other}`, [], SETTINGS, { resolve: never, shorten: async () => { throw new Error('Amazon asked to sign in again'); } });
    assert.equal(all.text, `${NEW} https://www.amazon.in/dp/B000000002?tag=me-21`);
    assert.equal(all.problems.length, 1, 'one note for one reason, however many links it affected');
    assert.match(all.problems[0].note, /^Amazon asked to sign in again\. The tagged link was used instead\.$/);
  });

  test('a short-link request that never answers does not hold the message: the tagged link is used after the time allowed', async () => {
    const t0 = Date.now();
    const r = await convertMessage(LONG, [], SETTINGS, { resolve: never, shorten: () => new Promise(() => {}), shortenTimeoutMs: 40 });
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(r.text, NEW);
    assert.match(r.problems[0].note, /took too long/);
  });

  test('only an address that is wholly an Amazon link is converted behind words; text without links is returned as it is', async () => {
    const wrapped = new Entity('MessageEntityTextUrl', 0, 4, { url: 'https://example.com/go?to=https://www.amazon.in/dp/B0DQPPZ1T7' });
    const other = new Entity('MessageEntityTextUrl', 0, 4, { url: 'https://example.com/' });
    const r = await convertMessage('Look', [wrapped, other], SETTINGS, { resolve: never });
    assert.equal(r.converted, 0);
    assert.equal(r.entities[0].url, wrapped.url);

    const entities = [new Entity('MessageEntityBold', 0, 2)];
    const plain = await convertMessage('Hi there', entities, SETTINGS, { resolve: never });
    assert.deepEqual([plain.text, plain.converted, plain.problems], ['Hi there', 0, []]);
    assert.equal(plain.entities, entities);
    assert.deepEqual(await convertMessage(undefined, undefined, SETTINGS, { resolve: never }), { text: '', entities: [], converted: 0, shortened: 0, problems: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('opening short links', () => {
  /** A fake network: `routes` maps a URL to a response. Records every request. */
  const net = (routes) => {
    const calls = [];
    const cancelled = [];
    const fetchFn = async (href, init) => {
      calls.push({ href, init });
      const r = routes[href];
      if (r instanceof Error) throw r;
      if (!r) throw new Error(`unexpected request to ${href}`);
      return { status: r.status, headers: new Headers(r.location ? { location: r.location } : {}), body: { cancel: async () => cancelled.push(href) } };
    };
    return { fetchFn, calls, cancelled };
  };

  test('follows the redirect to the Amazon store, upgrading http to https, without visiting the store', async () => {
    const n = net({ 'https://amzn.to/3Good': { status: 302, location: 'http://www.amazon.in/dp/B0C1234567?tag=rival-21' } });
    const out = await resolveShortLink('http://amzn.to/3Good', { fetchFn: n.fetchFn });
    assert.equal(out, 'http://www.amazon.in/dp/B0C1234567?tag=rival-21');
    assert.deepEqual(n.calls.map((c) => c.href), ['https://amzn.to/3Good'], 'only the short link was requested, and over https');
    assert.equal(n.calls[0].init.redirect, 'manual', 'redirects are followed by hand so each stop can be checked');
    assert.ok(n.calls[0].init.signal instanceof AbortSignal, 'with a time limit');
    assert.deepEqual(n.cancelled, ['https://amzn.to/3Good'], 'the page itself is never downloaded');
  });

  test('follows a chain of Amazon short links, resolving relative redirects', async () => {
    const n = net({
      'https://a.co/d/abc': { status: 301, location: 'https://amzn.to/second' },
      'https://amzn.to/second': { status: 301, location: '/third' },
      'https://amzn.to/third': { status: 302, location: 'https://www.amazon.com/dp/B07ABCDEFG' },
    });
    assert.equal(await resolveShortLink('https://a.co/d/abc', { fetchFn: n.fetchFn }), 'https://www.amazon.com/dp/B07ABCDEFG');
    assert.equal(n.calls.length, 3);
  });

  test('link.amazon goes through its amzlinks.in backend before reaching the store', async () => {
    const n = net({
      'https://link.amazon/B09auuE0w': { status: 302, location: 'https://amzlinks.in/B09auuE0w' },
      'https://amzlinks.in/B09auuE0w': { status: 302, location: 'https://www.amazon.in/Some-Product/dp/B0CXYZ1234?tag=other-21&psc=1' },
    });
    assert.equal(await resolveShortLink('https://link.amazon/B09auuE0w', { fetchFn: n.fetchFn }), 'https://www.amazon.in/Some-Product/dp/B0CXYZ1234?tag=other-21&psc=1');
    assert.deepEqual(n.calls.map((c) => c.href), ['https://link.amazon/B09auuE0w', 'https://amzlinks.in/B09auuE0w'], 'both stops are Amazon short-link hosts; the store is never requested');
  });

  test('a store link needs no request at all', async () => {
    const n = net({});
    assert.equal(await resolveShortLink('https://www.amazon.in/dp/B0C1234567', { fetchFn: n.fetchFn }), 'https://www.amazon.in/dp/B0C1234567');
    assert.equal(n.calls.length, 0);
  });

  test('a redirect to anywhere else is refused, and that place is never contacted', async () => {
    for (const where of ['https://evil.example/steal', 'http://169.254.169.254/latest/meta-data', 'https://amazon.in.evil.example/x', 'https://amzn.to.evil.example/x', 'ftp://amzn.to/x', 'https://user@amzn.to/x', 'https://amzn.to:8080/x']) {
      const n = net({ 'https://amzn.to/x': { status: 302, location: where } });
      await assert.rejects(resolveShortLink('https://amzn.to/x', { fetchFn: n.fetchFn }), (e) => e instanceof ResolveError && /leads outside Amazon|didn't say where/.test(e.message), where);
      assert.deepEqual(n.calls.map((c) => c.href), ['https://amzn.to/x'], `${where} must never be requested`);
    }
  });

  test('only the short-link hosts can be requested in the first place', async () => {
    for (const href of ['https://evil.example/x', 'http://127.0.0.1:8080/', 'https://aws.amazon.com/x', 'https://amazon.in.evil.example/x']) {
      const n = net({});
      await assert.rejects(resolveShortLink(href, { fetchFn: n.fetchFn }), ResolveError, href);
      assert.equal(n.calls.length, 0, href);
    }
  });

  test('says what went wrong in words', async () => {
    const run = (route) => resolveShortLink('https://amzn.to/x', { fetchFn: net({ 'https://amzn.to/x': route }).fetchFn });
    await assert.rejects(run({ status: 404 }), /doesn't know this short link/);
    await assert.rejects(run({ status: 410 }), /doesn't know this short link/);
    await assert.rejects(run({ status: 503 }), /unexpected answer \(HTTP 503\)/);
    await assert.rejects(run({ status: 200 }), /unexpected answer \(HTTP 200\)/);
    await assert.rejects(run({ status: 302 }), /didn't say where it leads/);
    await assert.rejects(run(Object.assign(new Error('x'), { name: 'TimeoutError' })), /took too long/);
    await assert.rejects(run(Object.assign(new Error('x'), { name: 'AbortError' })), /took too long/);
    await assert.rejects(run(new Error('getaddrinfo ENOTFOUND amzn.to')), (e) => e instanceof ResolveError && /Couldn't reach Amazon/.test(e.message) && !/ENOTFOUND/.test(e.message), 'network detail is not passed on');
  });

  test('a redirect loop ends', async () => {
    const n = net({ 'https://amzn.to/a': { status: 302, location: 'https://a.co/b' }, 'https://a.co/b': { status: 302, location: 'https://amzn.to/a' } });
    await assert.rejects(resolveShortLink('https://amzn.to/a', { fetchFn: n.fetchFn, maxHops: 4 }), /redirects too many times/);
    assert.equal(n.calls.length, 5);
  });

  test('stops asking once the overall time is up', async () => {
    const n = net({ 'https://amzn.to/a': { status: 302, location: 'https://a.co/b' }, 'https://a.co/b': { status: 302, location: 'https://www.amazon.in/dp/B0C1234567' } });
    await assert.rejects(resolveShortLink('https://amzn.to/a', { fetchFn: n.fetchFn, deadline: Date.now() - 1 }), /took too long/);
    assert.equal(n.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('saving the tags', () => {
  test('tags survive a restart, and a damaged settings block never stops the app starting', () => {
    const config = makeConfig();
    let store = makeStore(config);
    assert.deepEqual(store.getAmazon(), { tag: '', stores: {} });
    store.setAmazon({ tag: 'main-21', stores: { 'amazon.com': 'us-20' } });
    store.setAntiban({ preset: 'balanced' });

    store = makeStore(config);
    assert.deepEqual(store.getAmazon(), { tag: 'main-21', stores: { 'amazon.com': 'us-20' } });
    assert.equal(store.getAntiban().preset, 'balanced', 'the other settings are untouched');

    // a hand-edited / damaged block falls back to "no tags" and everything else loads
    const file = JSON.parse(fs.readFileSync(config.storeFile, 'utf8'));
    file.settings.amazon = { tag: 'bad tag!', stores: 7 };
    fs.writeFileSync(config.storeFile, JSON.stringify(file));
    store = makeStore(config);
    assert.deepEqual(store.getAmazon(), { tag: '', stores: {} });
    assert.equal(store.getAntiban().preset, 'balanced');

    // a store file written before this feature existed
    delete file.settings.amazon;
    fs.writeFileSync(config.storeFile, JSON.stringify(file));
    assert.deepEqual(makeStore(config).getAmazon(), { tag: '', stores: {} });
  });

  test('a rejected update changes nothing, in memory or on disk', () => {
    const config = makeConfig();
    const store = makeStore(config);
    store.setAmazon({ tag: 'main-21' });
    const before = fs.readFileSync(config.storeFile, 'utf8');
    assert.throws(() => store.setAmazon({ tag: 'bad tag' }), ValidationError);
    assert.throws(() => store.setAmazon({ stores: { 'amazon.cn': 'x-21' } }), ValidationError);
    assert.equal(store.getAmazon().tag, 'main-21');
    assert.equal(fs.readFileSync(config.storeFile, 'utf8'), before);
  });

  test('what is returned is a copy: changing it does not change the saved tags', () => {
    const store = makeStore(makeConfig());
    store.setAmazon({ stores: { 'amazon.in': 'in-21' } });
    store.getAmazon().stores['amazon.in'] = 'hacked';
    assert.equal(store.getAmazon().stores['amazon.in'], 'in-21');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('HTTP API', () => {
  let stack, srv, cookie;
  const opened = [];

  before(async () => {
    stack = makeStack();
    stack.resolveLink = async (href) => {
      opened.push(href);
      if (href.includes('dead')) throw new ResolveError("Amazon doesn't know this short link. It may have expired or been mistyped.");
      return 'https://www.amazon.in/Some-Product/dp/B0CXYZ1234/ref=sr_1_1?tag=rival-21';
    };
    srv = await startServer(stack);
    const login = await fetch(`${srv.base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
    cookie = login.headers.get('set-cookie').split(';')[0];
  });
  after(() => srv.close());

  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(srv.base + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  test('needs the dashboard token', async () => {
    const saved = cookie;
    cookie = null;
    try {
      assert.equal((await call('GET', '/api/settings/amazon')).status, 401);
      assert.equal((await call('PUT', '/api/settings/amazon', { tag: 'x-21' })).status, 401);
      assert.equal((await call('POST', '/api/amazon/convert', { text: 'https://amzn.to/x' })).status, 401);
    } finally {
      cookie = saved;
    }
    assert.deepEqual(opened, [], 'nothing was opened for someone who is not signed in');
  });

  test('cross-origin writes are blocked', async () => {
    assert.equal((await call('PUT', '/api/settings/amazon', { tag: 'x-21' }, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await call('POST', '/api/amazon/convert', { text: 'https://amzn.to/x' }, { Origin: 'https://evil.example' })).status, 403);
  });

  test('starts with no tags and lists the stores', async () => {
    const r = await call('GET', '/api/settings/amazon');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.settings, { tag: '', stores: {} });
    assert.equal(r.body.stores.length, STORES.length);
    assert.deepEqual(r.body.stores.find((s) => s.host === 'amazon.in'), { host: 'amazon.in', name: 'India' });
  });

  test('saves tags, tidying what was pasted, and keeps what is left out', async () => {
    const a = await call('PUT', '/api/settings/amazon', { tag: 'https://www.amazon.in/dp/B0C1234567?tag=myshop-21&linkCode=ll1' });
    assert.equal(a.status, 200);
    assert.equal(a.body.settings.tag, 'myshop-21');
    const b = await call('PUT', '/api/settings/amazon', { stores: { 'amazon.com': 'myshop-20' } });
    assert.deepEqual(b.body.settings, { tag: 'myshop-21', stores: { 'amazon.com': 'myshop-20' } });
    assert.deepEqual((await call('GET', '/api/settings/amazon')).body.settings, { tag: 'myshop-21', stores: { 'amazon.com': 'myshop-20' } });
    assert.deepEqual(stack.store.getAmazon(), { tag: 'myshop-21', stores: { 'amazon.com': 'myshop-20' } });
  });

  test('refuses a bad tag or store with a message, and saves nothing', async () => {
    const bad = await call('PUT', '/api/settings/amazon', { tag: 'my shop' });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /isn't an Amazon tag/);
    const store = await call('PUT', '/api/settings/amazon', { stores: { 'amazon.cn': 'x-21' } });
    assert.equal(store.status, 400);
    assert.match(store.body.error, /isn't an Amazon store/);
    assert.equal(stack.store.getAmazon().tag, 'myshop-21');
  });

  test('converts a message: words kept, links tagged, short links opened', async () => {
    opened.length = 0;
    const text = 'Deal! https://amzn.to/3Good and https://www.amazon.com/dp/B000000001?tag=rival-20 (hurry)';
    const r = await call('POST', '/api/amazon/convert', { text });
    assert.equal(r.status, 200);
    assert.equal(r.body.text, 'Deal! https://www.amazon.in/dp/B0CXYZ1234?tag=myshop-21 and https://www.amazon.com/dp/B000000001?tag=myshop-20 (hurry)');
    assert.equal(r.body.converted, 2);
    assert.deepEqual(r.body.links.map((l) => l.status), ['ok', 'ok']);
    assert.deepEqual(opened, ['https://amzn.to/3Good']);
    assert.ok(r.body.parts.some((p) => p.link === 0));
  });

  test('a short link that fails is a result, not an error', async () => {
    const r = await call('POST', '/api/amazon/convert', { text: 'https://a.co/d/dead' });
    assert.equal(r.status, 200);
    assert.equal(r.body.links[0].status, 'failed');
    assert.match(r.body.links[0].note, /doesn't know this short link/);
    assert.equal(r.body.text, 'https://a.co/d/dead');
  });

  test('says so when there are no tags to convert with', async () => {
    const saved = stack.store.getAmazon();
    stack.store.setAmazon({ tag: '', stores: {} });
    try {
      const r = await call('POST', '/api/amazon/convert', { text: 'https://www.amazon.in/dp/B0C1234567' });
      assert.equal(r.status, 200);
      assert.equal(r.body.links[0].status, 'needs_tag');
      assert.equal(r.body.text, 'https://www.amazon.in/dp/B0C1234567');
    } finally {
      stack.store.setAmazon(saved);
    }
  });

  test('rejects empty, oversized and over-long requests with a reason', async () => {
    for (const body of [{}, { text: '' }, { text: '   \n ' }, { text: 42 }, { text: ['https://amzn.to/x'] }]) {
      const r = await call('POST', '/api/amazon/convert', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.body.error, /Paste an Amazon link/);
    }
    const long = await call('POST', '/api/amazon/convert', { text: 'a'.repeat(20_001) });
    assert.equal(long.status, 400);
    assert.match(long.body.error, /too long/);
    const many = await call('POST', '/api/amazon/convert', { text: Array.from({ length: MAX_LINKS + 1 }, (_, i) => `https://www.amazon.in/dp/B0C${1234000 + i}`).join(' ') });
    assert.equal(many.status, 400);
    assert.match(many.body.error, /Convert up to/);
  });
});
