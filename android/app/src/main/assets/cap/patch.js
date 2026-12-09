// In-page recorder the capture bridge injects before touching the composer: every GraphQL call the page
// makes is recorded with its posted body and (once it lands) its response body — the same shape the
// puppeteer collector hands parseCapture, so one extractor serves both browsers.
(function () {
  if (window.__fbcapPatched) return;
  window.__fbcapPatched = true;
  var rec = window.__fbcap || (window.__fbcap = { state: 'boot', calls: [] });

  function headerObject(init) {
    var out = {};
    try {
      var h = init && init.headers;
      if (!h) return out;
      if (typeof h.forEach === 'function') h.forEach(function (v, k) { out[k] = v; });
      else Object.keys(h).forEach(function (k) { out[k] = h[k]; });
    } catch (e) {}
    return out;
  }

  function record(url, postData, headers, promiseLike) {
    try {
      var u = String(url || '');
      if (u.indexOf('graphql') < 0) return;
      if (typeof postData !== 'string') return;
      var entry = { url: u, postData: postData, headers: headers || {}, response: { body: null } };
      rec.calls.push(entry);
      console.log('patch: recorded', u.slice(0, 80));
      if (promiseLike && promiseLike.then)
        promiseLike.then(
          function (r) {
            try { r.clone().text().then(function (t) { entry.response.body = t; }, function () {}); } catch (e) {}
          },
          function () {}
        );
    } catch (e) {}
  }

  var of = window.fetch ? window.fetch.bind(window) : null;
  if (of)
    window.fetch = function (input, init) {
      var p = of.apply(null, arguments);
      record((input && input.url) || input, init && init.body, headerObject(init), p);
      return p;
    };

  var oo = XMLHttpRequest.prototype.open;
  var os = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__u = u; return oo.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (b) {
    if (typeof b === 'string' && String(this.__u || '').indexOf('graphql') >= 0) {
      var xhr = this;
      var entry = { url: String(xhr.__u || ''), postData: b, headers: {}, response: { body: null } };
      rec.calls.push(entry);
      xhr.addEventListener('load', function () { try { entry.response.body = xhr.responseText; } catch (e) {} });
    }
    return os.apply(this, arguments);
  };
})();