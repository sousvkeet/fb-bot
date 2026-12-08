/** Scraping an Amazon product page (src/product.js): the parser on fixture pages, and the scrape against a fake network. */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ResolveError } from '../src/amazon.js';
import { clearProductCache, CURRENCY, parseProductPage, scrapeProduct } from '../src/product.js';
import { DASH_LOGIN, makeStack, startServer } from './helpers.js';

// A product page the way Amazon writes one: the ids and classes the parser reads.
const PAGE = `
<html><head><title>Tenom Heavy Duty Garlic Press : Buy Online at Best Prices</title></head>
<body>
<h1 class="a-size-large"><span id="productTitle" class="a-size-large product-title-word-break">Tenom Heavy Duty Garlic Press, Stainless Steel Garlic Press &amp; Ginger Grinder</span></h1>
<span id="bylineInfo" class="a-size-base">Visit the Tenom Store</span>
<span id="acrPopover" title="4.2 out of 5 stars" class="a-icon-alt">4.2 out of 5 stars</span>
<a id="acrCustomerReviewLink" href="/reviews"><span id="acrCustomerReviewText" class="a-size-base">2,345</span> ratings</a>
<div id="availability" class="section"><span class="a-list-item">In stock</span></div>
<div id="corePriceDisplay_desktop_feature_div" class="doH">
  <span class="a-price a-text-price"><span class="a-offscreen">&#8377;799.00</span><span class="a-price-whole">799</span></span>
  <span class="a-price"><span class="a-offscreen">&#8377;399.00</span><span class="a-price-symbol">&#8377;</span><span class="a-price-whole">399</span><span class="a-price-fraction">.00</span></span>
</div>
<ul id="feature-bullets">
  <li> <span class="a-list-item">&#8226; Rustproof stainless steel body</span></li>
  <li><span class="a-list-item">&#8226; Easy to clean in seconds</span></li>
  <li><span class="a-list-item">Fits most garlic cloves</span></li>
</ul>
<div id="productDescription" class="celwidget"><div class="a-section"><p>Makes mincing garlic quick and clean. </p><span>Heavy duty spring mechanism.</span></div></div>
<ul id="altImages" class="a-unordered-list">
  <li class="a-spacing-small"><img src="https://m.media-amazon.com/images/I/1front._AC_UL320_.jpg" data-old-hires="https://m.media-amazon.com/images/I/1front._AC_SL1500_.jpg"></li>
  <li class="a-spacing-small"><img src="https://m.media-amazon.com/images/I/2side._AC_UL320_.jpg" data-old-hires="https://m.media-amazon.com/images/I/2side._AC_SL1500_.jpg"></li>
  <li class="a-spacing-small"><img src="https://example.com/not-amazon.jpg"></li>
</ul>
<img id="landingImage" src="https://m.media-amazon.com/images/I/1front._AC_UL320_.jpg" data-old-hires="https://m.media-amazon.com/images/I/1front._AC_SL1500_.jpg">
</body></html>`;

// The layout Amazon serves today (checked against a live amazon.in page): the chrome carries a bare
// `<div>EN</div>` language widget, the byline is a link, the availability hides JSON in a script,
// the current price is split into parts with its hidden text empty, the features list is wrapped in a div,
// and the photos live in a `hiRes` gallery list.
const PAGE_NEW = `
<html><head>
<script type="application/json">{"averageCustomerReviews":{"reviewCount":360,"displayString":"4.0 out of 5 stars","value":"4.0"}}</script>
</head>
<body>
<div>EN</div>
<div id="titleSection"><h1 id="title"><span id="productTitle" class="a-size-large">The Indus Valley Pre-Seasoned Iron Fry Pan &#124; Medium, 24.7cm &#124; Induction Friendly, No Chemical Coating</span></h1></div>
<div id="bylineInfo_feature_div" class="celwidget"><div class="a-section"><a id="bylineInfo" class="a-link-normal" href="/stores/TheIndusValley/page/x">Visit the The Indus Valley Store</a></div></div>
<a id="acrCustomerReviewLink"><span id="acrPopover" class="reviewCountTextLinkedHistogram" title="3.5 out of 5 stars"><span class="a-icon-alt">3.5 out of 5 stars</span></span><span id="acrCustomerReviewText" class="a-size-small">(709)</span></a>
<div id="availability" class="a-section">
  <span class="primary-availability-message"> In stock </span>
  <script type="a-state">{"isInternal":false,"showInsightsHub":false,"isRobot":false,"asin":"B084ST6XG2"}</script>
  <br/>
</div>
<div id="corePriceDisplay_desktop_feature_div" class="celwidget">
  <style>#corePriceDisplay_desktop_feature_div { --deal-savings-color: #CC0C39; }</style>
  <span id="apex-pricetopay-accessibility-label" class="aok-offscreen"> &#8377;833.00 with 33 percent savings </span>
  <span class="a-price priceToPay apex-pricetopay-value"><span class="a-offscreen"> </span><span aria-hidden="true"><span class="a-price-symbol">&#8377;</span><span class="a-price-whole">833</span></span></span>
  <span class="apex-basisprice-feature"><span data-basisprice-label="{label} {price}" class="aok-offscreen apex-basisprice-offscreen-label">M.R.P.: &#8377;1,249.00</span>
    <span class="a-price a-text-price apex-basisprice-value"><span class="a-offscreen">&#8377;1,249</span><span aria-hidden="true">&#8377;1,249</span></span>
  </span>
</div>
<div id="feature-bullets" class="a-section a-spacing-medium">
  <hr aria-hidden="true"/>
  <h1 class="a-text-bold">About this item</h1>
  <ul class="a-unordered-list a-vertical">
    <li class="a-spacing-mini"><span class="a-list-item"> &#127807; 100% NATURAL COOKWARE - No harmful chemical coatings. Food-safe. </span></li>
    <li class="a-spacing-mini"><span class="a-list-item"> &#128138; ENRICHES FOOD WITH IRON - Fights iron deficiency. </span></li>
    <li class="a-spacing-mini"><span class="a-list-item"> &#128586;&#8205;&#127860; NATURALLY NON-STICK - Pre-seasoned with 100% vegetable oil </span></li>
  </ul>
  <div data-csa-c-content-id="voyager-product-details-jumplink" class="aok-hidden"><a id="seeMoreDetailsLink" href="#productDetails">See more product details</a></div>
</div>
<img id="landingImage" data-a-dynamic-image="{&quot;https://m.media-amazon.com/images/I/61gCJ-1W-XL._SY355_.jpg&quot;:[355,355],&quot;https://m.media-amazon.com/images/I/61gCJ-1W-XL._SX679_.jpg&quot;:[679,679]}" fetchpriority="high"/>
<div id="altImages" class="a-row">
  <ul role="radiogroup">
    <li class="item itemNo0"><img src="https://m.media-amazon.com/images/I/41QTwskJ0zL._SS100_.jpg" alt="1"/></li>
  </ul>
</div>
<div id="aplus_feature_div" class="celwidget">
  <style>.aplus-v2 .container { width: 100%; }</style>
  <script>aplusBoilerplate()</script>
  Product Description
  <p>Easy Care for Best Performance.</p>
  <p>The video showcases the product in use. The video guides you through product setup. The video compares multiple products. The video shows the product being unpacked. aplus content video</p>
  <p>Season once, use for decades.</p>
</div>
<script>var gallery = {"images":[{"hiRes":"https://m.media-amazon.com/images/I/61gCJ-1W-XL._SL1080_.jpg"},{"hiRes":"https://m.media-amazon.com/images/I/71xsMalvsdL._SL1500_.jpg"},{"hiRes":"https://m.media-amazon.com/images/I/61gCJ-1W-XL._SL1080_.jpg"},{"hiRes":"https://example.com/nope.jpg"}]};</script>
</body></html>`;

const PAGE_WHOLE_FRACTION = PAGE.replace(
  '<span class="a-price"><span class="a-offscreen">&#8377;399.00</span><span class="a-price-symbol">&#8377;</span><span class="a-price-whole">399</span><span class="a-price-fraction">.00</span></span>',
  '<span class="a-price"><span class="a-price-symbol">&#8377;</span><span class="a-price-whole">399</span><span class="a-price-fraction">.00</span></span>',
);

/** A fake network: routes maps a URL to { status, body } or an Error. Records every request. */
const net = (routes) => {
  const calls = [];
  const fetchFn = async (href, init) => {
    calls.push({ href, init });
    const r = routes[href];
    if (r instanceof Error) throw r;
    if (!r) throw new Error(`unexpected request to ${href}`);
    return { status: r.status ?? 200, text: async () => r.body ?? '' };
  };
  return { fetchFn, calls };
};

const ok = (body = PAGE, status) => ({ body, status });
const NO_SETTINGS = { tag: '', stores: {} };

// ---------------------------------------------------------------------------------------------------------------------
describe('reading a product page', () => {
  test('every fact the page has is found: title, brand, rating, prices, features, description, photos', () => {
    const p = parseProductPage(PAGE);
    assert.equal(p.title, 'Tenom Heavy Duty Garlic Press, Stainless Steel Garlic Press & Ginger Grinder');
    assert.equal(p.brand, 'Tenom', 'the "Visit the … Store" framing is not the brand');
    assert.equal(p.rating, 4.2);
    assert.equal(p.reviews, 2345);
    assert.equal(p.availability, 'In stock');
    assert.deepEqual(p.price, { display: '₹399.00', was: '₹799.00' });
    assert.deepEqual(p.features, ['Rustproof stainless steel body', 'Easy to clean in seconds', 'Fits most garlic cloves']);
    assert.equal(p.description, 'Makes mincing garlic quick and clean. Heavy duty spring mechanism.');
    assert.deepEqual(p.images, ['https://m.media-amazon.com/images/I/1front._AC_SL1500_.jpg', 'https://m.media-amazon.com/images/I/2side._AC_SL1500_.jpg'], 'the full-size photos, without duplicates, and never another host');
  });

  test('a price without the hidden text is still read, from the parts Amazon shows', () => {
    const p = parseProductPage(PAGE_WHOLE_FRACTION);
    assert.equal(p.price.display, '₹399.00');
    assert.equal(p.price.was, '₹799.00');
  });

  test('a page with no struck-through price has no second price, and a bare page has nothing', () => {
    const p = parseProductPage(PAGE.replace('<span class="a-price a-text-price"><span class="a-offscreen">&#8377;799.00</span><span class="a-price-whole">799</span></span>\n  ', ''));
    assert.deepEqual(p.price, { display: '₹399.00', was: '' });
    const bare = parseProductPage('<html><body><p>hello</p></body></html>');
    assert.deepEqual(bare, { title: '', brand: '', rating: null, reviews: null, availability: '', price: { display: '', was: '' }, features: [], description: '', images: [] });
  });

  test('nested blocks are read to their real end, not cut at the first inner tag', () => {
    const html = '<div id="productDescription" class="x"><div class="inner"><p>One sentence. </p><span>Two sentences.</span></div></div>';
    assert.equal(parseProductPage(html).description, 'One sentence. Two sentences.');
  });

  test('the layout Amazon serves today is read the same way: chrome divs, link byline, split price, wrapped list, gallery photos', () => {
    const p = parseProductPage(PAGE_NEW);
    assert.equal(p.title, 'The Indus Valley Pre-Seasoned Iron Fry Pan | Medium, 24.7cm | Induction Friendly, No Chemical Coating');
    assert.equal(p.brand, 'The Indus Valley', 'the byline is a link on current pages, and "Visit the … Store" is not the brand');
    assert.equal(p.rating, 3.5, 'the rating comes from the rating widget, not from page data that carries other scores');
    assert.equal(p.reviews, 709);
    assert.equal(p.availability, 'In stock', 'the JSON hidden in a script inside the block is not availability');
    assert.deepEqual(p.price, { display: '₹833.00', was: '₹1,249.00' }, 'the current price has no hidden text on current pages: the screen-reader label carries it, and the MRP label the struck price');
    assert.equal(p.features.length, 3, 'only the product list is read, not whatever else the wrapper holds');
    assert.match(p.features[0], /100% NATURAL COOKWARE/);
    assert.ok(!/See more product details/.test(p.features.join(' ')));
    assert.equal(p.description, 'Easy Care for Best Performance. Season once, use for decades.', 'the video-module boilerplate is not the product’s words');
    assert.deepEqual(p.images, ['https://m.media-amazon.com/images/I/61gCJ-1W-XL._SL1080_.jpg', 'https://m.media-amazon.com/images/I/71xsMalvsdL._SL1500_.jpg'], 'the gallery list, deduped, other hosts out');
  });

  test('a bare div in the chrome never wins over the element that actually carries the id', () => {
    const html = '<div>EN</div><div id="availability">Back in stock</div>';
    assert.equal(parseProductPage(html).availability, 'Back in stock');
  });

  test('entities become the characters they stand for', () => {
    assert.equal(parseProductPage('<span id="productTitle">A &#233;clat &#9733; &amp; <i>B</i></span>').title, 'A éclat ★ & B');
    assert.equal(parseProductPage('<span id="productTitle">&#x20AC; &#8377;</span>').title, '€ ₹');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('the scrape', () => {
  const settings = { tag: 'main-21', stores: { 'amazon.com': 'us-20' } };

  before(clearProductCache);

  test('a product link is read from its own store, with the country, the currency and the tag on the link', async () => {
    const n = net({ 'https://www.amazon.in/dp/B0C1234567': ok() });
    const p = await scrapeProduct('https://www.amazon.in/Tenom-Press/dp/B0C1234567?tag=rival-21&psc=1', { settings, fetchFn: n.fetchFn });
    assert.deepEqual(n.calls.map((c) => c.href), ['https://www.amazon.in/dp/B0C1234567'], 'the canonical page is the one requested');
    assert.ok(n.calls[0].init.signal instanceof AbortSignal, 'with a time limit');
    assert.equal(p.asin, 'B0C1234567');
    assert.equal(p.store, 'amazon.in');
    assert.equal(p.country, 'India');
    assert.equal(p.currency, 'INR');
    assert.equal(p.url, 'https://www.amazon.in/dp/B0C1234567');
    assert.equal(p.affiliateUrl, 'https://www.amazon.in/dp/B0C1234567?tag=main-21');
    assert.equal(p.tag, 'main-21');
    assert.equal(p.title, 'Tenom Heavy Duty Garlic Press, Stainless Steel Garlic Press & Ginger Grinder');
    assert.equal(p.fromCache, false);
    assert.equal(typeof p.fetchedAt, 'number');
  });

  test('a store’s own tag wins over the main one, and without a tag the link is plain', async () => {
    clearProductCache();
    const n = net({ 'https://www.amazon.com/dp/B0AAAAAAAA': ok() });
    const p = await scrapeProduct('https://www.amazon.com/dp/B0AAAAAAAA', { settings, fetchFn: n.fetchFn });
    assert.equal(p.affiliateUrl, 'https://www.amazon.com/dp/B0AAAAAAAA?tag=us-20');
    assert.equal(p.currency, 'USD');
    const none = net({ 'https://www.amazon.de/dp/B0BBBBBBBB': ok() });
    const q = await scrapeProduct('https://www.amazon.de/dp/B0BBBBBBBB', { settings: NO_SETTINGS, fetchFn: none.fetchFn });
    assert.equal(q.tag, null);
    assert.equal(q.affiliateUrl, null);
    assert.equal(q.country, 'Germany');
  });

  test('every store has a currency', () => {
    assert.equal(Object.keys(CURRENCY).length, 23);
    assert.ok(Object.values(CURRENCY).every((c) => /^[A-Z]{3}$/.test(c)));
  });

  test('a short link is opened first, and the store comes from where it leads', async () => {
    clearProductCache();
    const resolve = async (href) => {
      assert.equal(href, 'https://amzn.to/3Good');
      return 'https://www.amazon.co.uk/dp/B0CXYZ1234/ref=sr_1_1';
    };
    const n = net({ 'https://www.amazon.co.uk/dp/B0CXYZ1234': ok() });
    const p = await scrapeProduct('https://amzn.to/3Good', { settings, fetchFn: n.fetchFn, resolve });
    assert.equal(p.store, 'amazon.co.uk');
    assert.equal(p.currency, 'GBP');
    assert.equal(p.affiliateUrl, 'https://www.amazon.co.uk/dp/B0CXYZ1234?tag=main-21');
  });

  test('a link that is not a product page is said so, before any request is made', async () => {
    for (const link of ['https://www.amazon.in/s?k=garlic', 'https://www.amazon.in/gp/bestsellers/kitchen', 'https://example.com/dp/B0C1234567', 'not a link at all', '']) {
      const n = net({});
      await assert.rejects(scrapeProduct(link, { settings, fetchFn: n.fetchFn }), (e) => e.message.includes('product'), link);
      assert.equal(n.calls.length, 0, link);
    }
  });

  test('a short link that fails says what went wrong, in words', async () => {
    await assert.rejects(
      scrapeProduct('https://amzn.to/dead', { settings, fetchFn: net({}).fetchFn, resolve: async () => { throw new ResolveError("Amazon doesn't know this short link. It may have expired or been mistyped."); } }),
      /doesn't know this short link/,
    );
    await assert.rejects(
      scrapeProduct('https://a.co/x', { settings, fetchFn: net({}).fetchFn, resolve: async () => 'https://example.com/dp/B0C1234567' }),
      /doesn't lead to an Amazon store page/,
    );
  });

  test('Amazon’s own problems are turned into things a person can act on', async () => {
    const busy = net({ 'https://www.amazon.in/dp/B0C1234567': { status: 503 } });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: busy.fetchFn }), /Amazon is busy right now/);
    const gone = net({ 'https://www.amazon.in/dp/B0C1234567': { status: 404 } });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: gone.fetchFn }), /does not know this product/);
    const weird = net({ 'https://www.amazon.in/dp/B0C1234567': { status: 500 } });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: weird.fetchFn }), /unexpected answer \(HTTP 500\)/);
    const silent = net({ 'https://www.amazon.in/dp/B0C1234567': Object.assign(new Error('ECONNRESET'), { name: 'TimeoutError' }) });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: silent.fetchFn }), /took too long/);
    const down = net({ 'https://www.amazon.in/dp/B0C1234567': Object.assign(new Error('getaddrinfo ENOTFOUND'), { name: 'TypeError' }) });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: down.fetchFn }), (e) => /Couldn't reach Amazon/.test(e.message) && !/ENOTFOUND/.test(e.message), 'network detail is not passed on');
  });

  test('a page without a product is a bot check or a mistake, not a product with no title', async () => {
    const robot = net({ 'https://www.amazon.in/dp/B0C1234567': ok('<html><body><h4>Robot Check</h4><form action="/errors/validateCaptcha"></form></body></html>') });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: robot.fetchFn }), /captcha/i);
    const blank = net({ 'https://www.amazon.in/dp/B0C1234567': ok('<html><body><div id="sp-cc">cookie banner</div></body></html>') });
    await assert.rejects(scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: blank.fetchFn }), /doesn't look like a product page/);
  });

  test('the same product is read once: again from the cache, and a tag change needs no new request', async () => {
    clearProductCache();
    const n = net({ 'https://www.amazon.in/dp/B0C1234567': ok() });
    const a = await scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings, fetchFn: n.fetchFn });
    const b = await scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings, fetchFn: n.fetchFn });
    assert.equal(n.calls.length, 1);
    assert.equal(b.fromCache, true);
    assert.equal(b.fetchedAt, a.fetchedAt, 'the cache is the same read, not a newer one');
    const c = await scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: { tag: 'new-21', stores: {} }, fetchFn: n.fetchFn });
    assert.equal(n.calls.length, 1, 'changing the tag is not a new read');
    assert.equal(c.affiliateUrl, 'https://www.amazon.in/dp/B0C1234567?tag=new-21');
    assert.equal(c.fromCache, true);
  });

  test('two people asking at the same moment get one request', async () => {
    clearProductCache();
    let release;
    const gate = new Promise((r) => (release = r));
    let count = 0;
    const fetchFn = async () => {
      count += 1;
      await gate;
      return { status: 200, text: async () => PAGE };
    };
    const both = [scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn }), scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn })];
    setTimeout(release, 30);
    const [a, b] = await Promise.all(both);
    assert.equal(a.asin, b.asin);
    assert.equal(count, 1, 'the page was read once, for both');
  });

  test('what is returned is a copy: scribbling on it does not touch the cache', async () => {
    clearProductCache();
    const n = net({ 'https://www.amazon.in/dp/B0C1234567': ok() });
    const a = await scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: n.fetchFn });
    a.title = 'hacked';
    a.features.push('fake');
    const b = await scrapeProduct('https://www.amazon.in/dp/B0C1234567', { settings: NO_SETTINGS, fetchFn: n.fetchFn });
    assert.notEqual(b.title, 'hacked');
    assert.ok(!b.features.includes('fake'));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('HTTP API', () => {
  let stack, srv, cookie;
  const routes = { 'https://www.amazon.in/dp/B0C1234567': ok() }; // the fake network the server reads from

  before(async () => {
    clearProductCache();
    stack = makeStack();
    stack.fetchFn = net(routes).fetchFn;
    stack.resolveLink = async () => 'https://www.amazon.in/dp/B0C1234567';
    srv = await startServer(stack);
    stack.store.setAmazon({ tag: 'myshop-21' });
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
    return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
  };

  test('needs the dashboard token, and refuses a cross-origin write', async () => {
    const saved = cookie;
    cookie = null;
    try {
      assert.equal((await call('POST', '/api/amazon/product', { link: 'https://www.amazon.in/dp/B0C1234567' })).status, 401);
    } finally {
      cookie = saved;
    }
    assert.equal((await call('POST', '/api/amazon/product', { link: 'https://www.amazon.in/dp/B0C1234567' }, { Origin: 'https://evil.example' })).status, 403);
  });

  test('an empty or missing link is a 400 with a reason', async () => {
    for (const body of [{}, { link: '' }, { link: '   ' }, { link: 42 }, { link: ['x'] }]) {
      const r = await call('POST', '/api/amazon/product', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.body.error, /Paste an Amazon product link/);
    }
  });

  test('a product comes back with its facts and the tag on the link', async () => {
    const r = await call('POST', '/api/amazon/product', { link: 'https://www.amazon.in/dp/B0C1234567' });
    assert.equal(r.status, 200);
    assert.equal(r.body.asin, 'B0C1234567');
    assert.equal(r.body.country, 'India');
    assert.equal(r.body.currency, 'INR');
    assert.equal(r.body.price.display, '₹399.00');
    assert.equal(r.body.affiliateUrl, 'https://www.amazon.in/dp/B0C1234567?tag=myshop-21');
    assert.equal(r.body.images.length, 2);
    // the product photos may be shown: the content policy allows Amazon's image host and nothing wider
    assert.match(r.headers.get('content-security-policy'), /img-src 'self' data: https:\/\/m\.media-amazon\.com/);
  });

  test('a scrape that fails is a 400 with the reason, not a 500', async () => {
    clearProductCache(); // the last test's product is still fresh in the cache, and a cache hit would be a 200
    routes['https://www.amazon.in/dp/B0C1234567'] = { status: 503 };
    try {
      const r = await call('POST', '/api/amazon/product', { link: 'https://www.amazon.in/dp/B0C1234567' });
      assert.equal(r.status, 400);
      assert.match(r.body.error, /Amazon is busy right now/);
    } finally {
      routes['https://www.amazon.in/dp/B0C1234567'] = ok();
    }
  });
});
