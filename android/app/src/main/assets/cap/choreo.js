// One composer run inside the app's WebView, choreographed the way the puppeteer capture does it:
// open the composer, type the capture text, press Post, then wait until the recorder sees the GraphQL
// call carrying that text. __TEXT__ is replaced with a JSON-quoted string by the Java side.
(function () {
  var rec = window.__fbcap || (window.__fbcap = { state: 'boot', calls: [] });
  var TEXT = __TEXT__;

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function wait(sel, ms) {
    return new Promise(function (resolve) {
      var t0 = Date.now();
      (function loop() {
        var el = document.querySelector(sel);
        if (el) return resolve(el);
        if (Date.now() - t0 > ms) return resolve(null);
        setTimeout(loop, 400);
      })();
    });
  }
  function findPostButton() {
    var nodes = document.querySelectorAll('[aria-label="Post"],[role="button"],div[tabindex="0"]');
    for (var i = 0; i < nodes.length; i++) {
      var t = (nodes[i].innerText || nodes[i].getAttribute('aria-label') || '').trim();
      if (t === 'Post' || t === 'post') return nodes[i];
    }
    return null;
  }
  function carriesText(c) {
    if (!c.postData) return false;
    if (c.postData.indexOf(TEXT) >= 0) return true;
    if (c.postData.indexOf('%') >= 0) {
      try { var v = new URLSearchParams(c.postData).get('variables') || ''; if (v.indexOf(TEXT) >= 0) return true; } catch (e) {}
    }
    return false;
  }

  console.log('choreo: start');
  rec.state = 'running';
  (async function () {
    try {
      var trig = await wait('[aria-label="Create a post"]', 45000) || (await wait('[aria-label="Write something"]', 5000));
      if (!trig) { rec.state = 'error'; rec.error = 'no composer trigger — the login may have expired or Facebook asked for a check'; return; }
      console.log('choreo: trigger found');
      trig.click();
      var ed = await wait('[contenteditable="true"],[role="textbox"]', 20000);
      if (!ed) { rec.state = 'error'; rec.error = 'the composer opened no editor'; return; }
      console.log('choreo: editor found');
      ed.click();
      await sleep(400);
      ed.focus();
      var typed = false;
      try { typed = document.execCommand('insertText', false, TEXT); } catch (e) {}
      if (!typed || (ed.innerText || '').indexOf(TEXT) < 0) {
        ed.innerText = TEXT;
        ed.dispatchEvent(new InputEvent('input', { bubbles: true }));
      }
      await sleep(1200);
      console.log('choreo: typed, looking for post button');
      var post = findPostButton();
      if (!post) { rec.state = 'error'; rec.error = 'the open composer holds no Post button'; return; }
      console.log('choreo: post clicked, waiting for the graphql call');
      post.click();
      var t0 = Date.now();
      while (Date.now() - t0 < 60000) {
        for (var i = 0; i < rec.calls.length; i++) if (carriesText(rec.calls[i])) { console.log('choreo: call recorded, done'); rec.state = 'done'; return; }
        await sleep(500);
      }
      rec.state = 'error';
      rec.error = 'the composer ran but no GraphQL call carrying the text was recorded';
    } catch (e) {
      rec.state = 'error';
      rec.error = String((e && e.message) || e);
    }
  })();
})();