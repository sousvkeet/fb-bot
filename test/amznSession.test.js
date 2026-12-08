import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { AmazonSession, CONNECTED_PAGE, SIGNIN_URL, classifyAmznHost, proxiedUrl, rewriteCss, rewriteHtml } from '../src/amznSession.js';

describe('classifyAmznHost', () => {
  test('accepts the web, dashboard, media and captcha hosts', () => {
    assert.equal(classifyAmznHost('www.amazon.in'), 'web');
    assert.equal(classifyAmznHost('amazon.com'), 'web');
    assert.equal(classifyAmznHost('m.amazon.co.uk'), 'web');
    assert.equal(classifyAmznHost('affiliate-program.amazon.in'), 'dashboard');
    assert.equal(classifyAmznHost('affiliate-program.amazon.com'), 'dashboard');
    assert.equal(classifyAmznHost('m.media-amazon.com'), 'media');
    assert.equal(classifyAmznHost('ssl-images-amazon.com'), 'media');
    assert.equal(classifyAmznHost('images-na.ssl-images-amazon.com'), 'media');
    assert.equal(classifyAmznHost('www.google.com', '/recaptcha/api2/aframe'), 'captcha');
    assert.equal(classifyAmznHost('fls-eu.amazon.in'), 'media');
    assert.equal(classifyAmznHost('fls.amazon.com'), 'media');
    assert.equal(classifyAmznHost('fls-na.amazon.com.au'), 'media');
  });

  test('refuses lookalikes, other TLDs and non-recaptcha Google paths', () => {
    for (const host of ['amazon.in.evil.example', 'www.amazon.evil.com', 'amzn.to', 'a.co', 'evil.amazon.in', 'www.amazon.xyz', 'amazon.com.evil.example', 'fls-eu.amazon.xyz', 'fls-eu.amazon.in.evil.example', 'xfls-eu.amazon.in']) {
      assert.equal(classifyAmznHost(host), null, host);
    }
    assert.equal(classifyAmznHost('www.google.com', '/maps'), null, 'Google is only allowed for its recaptcha assets');
    assert.equal(classifyAmznHost('www.gstatic.com', '/fonts/roboto.css'), null);
  });
});

describe('proxiedUrl', () => {
  test('encodes the target so it round-trips through the query string', () => {
    const p = proxiedUrl('https://www.amazon.in/ap/signin?a=1&b=2');
    assert.equal(p, `/api/amzn/proxy?u=${encodeURIComponent('https://www.amazon.in/ap/signin?a=1&b=2')}`);
    assert.equal(new URL(p, 'http://x').searchParams.get('u'), 'https://www.amazon.in/ap/signin?a=1&b=2');
  });
});

describe('rewriteHtml', () => {
  const page = 'https://www.amazon.in/ap/signin';
  test('rewrites href, src, action and srcset through the proxy, leaving others alone', () => {
    const html = `<html><head><link rel="stylesheet" href="/css/login.css"></head>
      <body onload="x()">
      <a href="https://www.amazon.in/gp/help">help</a>
      <a href="data:image/png;base64,AAA">d</a>
      <img src="https://m.media-amazon.com/images/logo.png" alt="">
      <img srcset="https://m.media-amazon.com/images/a.png 1x, https://m.media-amazon.com/images/b.png 2x">
      <form action="/ap/redir">x</form>
      </body></html>`;
    const out = rewriteHtml(html, page);
    assert.ok(out.includes(`href="${proxiedUrl('https://www.amazon.in/css/login.css')}"`), 'relative href');
    assert.ok(out.includes(`href="${proxiedUrl('https://www.amazon.in/gp/help')}"`), 'absolute href');
    assert.ok(out.includes('href="data:image/png;base64,AAA"'), 'data: left alone');
    assert.ok(out.includes(`src="${proxiedUrl('https://m.media-amazon.com/images/logo.png')}"`), 'img src');
    assert.ok(out.includes(`srcset="${proxiedUrl('https://m.media-amazon.com/images/a.png')} 1x, ${proxiedUrl('https://m.media-amazon.com/images/b.png')} 2x"`), 'srcset');
    assert.ok(out.includes(`action="${proxiedUrl('https://www.amazon.in/ap/redir')}"`), 'form action');
    assert.ok(out.includes('onload="x()"'), 'inline handlers are not our concern');
  });

  test('resolves against a <base> when one is present', () => {
    const out = rewriteHtml('<base href="/gp/"><a href="help">x</a>', 'https://www.amazon.in/anything');
    assert.ok(out.includes(`href="${proxiedUrl('https://www.amazon.in/gp/help')}"`));
  });

  test('rewrites meta refresh targets', () => {
    const out = rewriteHtml('<meta http-equiv="refresh" content="0;url=https://affiliate-program.amazon.in/home">', 'https://www.amazon.in/ap/signin');
    assert.ok(out.includes(proxiedUrl('https://affiliate-program.amazon.in/home')));
  });

  test('decodes the HTML entities Amazon writes into attributes, so query strings survive the proxy', () => {
    const out = rewriteHtml('<form action="/ax/claim?openid.ns=http://specs.openid.net/auth/2.0&amp;openid.return_to=https://affiliate-program.amazon.in/home&amp;openid.mode=checkid_setup">x</form>', 'https://www.amazon.in/ap/signin');
    const u = new URL(out.match(/action="([^"]+)"/)[1], 'http://x').searchParams.get('u');
    assert.equal(u, 'https://www.amazon.in/ax/claim?openid.ns=http://specs.openid.net/auth/2.0&openid.return_to=https://affiliate-program.amazon.in/home&openid.mode=checkid_setup');
    // numeric entities and the &amp;lt; double-encoding survive correctly
    const num = rewriteHtml('<a href="/a?x=1&#38;y=2">t</a>', 'https://www.amazon.in/');
    assert.ok(num.includes(proxiedUrl('https://www.amazon.in/a?x=1&y=2')));
  });
});

describe('rewriteCss', () => {
  test('rewrites url() and @import, leaving data: alone', () => {
    const css = `@import "https://www.amazon.in/css/other.css"; .a{background:url(https://m.media-amazon.com/images/x.png)} .b{background:url(data:image/gif;base64,R0lG)}`;
    const out = rewriteCss(css, 'https://www.amazon.in/css/main.css');
    assert.ok(out.includes(`@import "${proxiedUrl('https://www.amazon.in/css/other.css')}"`));
    assert.ok(out.includes(`url(${proxiedUrl('https://m.media-amazon.com/images/x.png')})`));
    assert.ok(out.includes('url(data:image/gif;base64,R0lG)'));
  });
});

describe('AmazonSession cookie jar', () => {
  test('absorbs, merges by name+domain+path, and drops expired cookies', () => {
    const s = new AmazonSession();
    s.absorbSetCookies(['sid=abc; Domain=.amazon.in; Path=/; Secure; HttpOnly', 'tmp=1; Path=/ap'], 'www.amazon.in', '/ap/signin');
    assert.equal(s.cookieHeader('www.amazon.in', '/ap/signin'), 'sid=abc; tmp=1');
    assert.equal(s.cookieHeader('affiliate-program.amazon.in', '/home'), 'sid=abc', 'domain-scoped cookie follows to the dashboard; path-scoped one does not');
    // a later Set-Cookie with the same name+domain+path replaces the value
    s.absorbSetCookies(['sid=rotated; Domain=.amazon.in; Path=/'], 'www.amazon.in', '/');
    assert.equal(s.cookieHeader('www.amazon.in', '/'), 'sid=rotated');
    // an expiry in the past removes it
    s.absorbSetCookies(['tmp=; Path=/ap; Expires=Thu, 01 Jan 1970 00:00:00 GMT'], 'www.amazon.in', '/ap');
    assert.equal(s.cookieHeader('www.amazon.in', '/ap'), 'sid=rotated');
  });

  test('serialize/load round-trips, and a connection without cookies is not a connection', () => {
    const s = new AmazonSession();
    s.absorbSetCookies(['sid=abc; Domain=.amazon.in'], 'www.amazon.in', '/');
    s.markConnected('owner@example.com');
    const back = AmazonSession.load(s.serialize());
    assert.deepEqual(back.status, { connected: true, at: s.status.at, email: 'owner@example.com' });
    assert.equal(back.cookieHeader('www.amazon.in', '/'), 'sid=abc');
    assert.equal(AmazonSession.load({ connected: true, at: 'x', email: null, cookies: [] }).status.connected, false);
    assert.equal(AmazonSession.load(null).status.connected, false);
  });
});

describe('SIGNIN_URL', () => {
  test('targets the Indian Associates dashboard', () => {
    const u = new URL(SIGNIN_URL);
    assert.equal(u.hostname, 'www.amazon.in');
    assert.equal(u.searchParams.get('openid.return_to'), 'https://affiliate-program.amazon.in/home');
    assert.ok(classifyAmznHost(u.hostname, u.pathname) === 'web');
  });
});

describe('CONNECTED_PAGE', () => {
  test('carries the marker the UI and the server both rely on', () => {
    assert.ok(CONNECTED_PAGE.includes('id="amzn-connected"'));
    assert.ok(!/ap_login_form/i.test(CONNECTED_PAGE));
  });
});
