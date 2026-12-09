package com.facebookbot.app;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.CookieManager;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * The phone's own browser, on demand: a loopback socket the embedded Node server talks to, behind a WebView
 * that performs one Facebook composer run and records the GraphQL calls it makes. A device without Chrome
 * has no other way to observe the composer's wire contract — this is that way: the app supplies the browser,
 * the saved cookie jar supplies the login, and the recording goes back to the server, which turns it into a
 * contract with the same extractor a puppeteer capture feeds.
 *
 * <p>The socket listener runs on a thread of its own; every WebView touch hops to the main thread through
 * {@link #main}, and the acceptor blocks on latches while the in-page scripts choreograph and settle.
 */
final class CaptureBridge {
    static final int PORT = 39401;
    private static final String TAG = "CaptureBridge";
    /** A desktop UA so Facebook serves the web composer the choreography knows, not the mobile one. */
    private static final String UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

    private final Context ctx;
    private final Handler main = new Handler(Looper.getMainLooper());
    private volatile ServerSocket socket;
    private volatile Thread acceptor;
    private volatile WebView web;

    private volatile CountDownLatch pageLoaded;
    private volatile String captureResult;
    private volatile boolean stopping;

    CaptureBridge(Context ctx) {
        this.ctx = ctx.getApplicationContext();
    }

    void start() {
        if (acceptor != null) return;
        stopping = false;
        final Thread t = new Thread(this::acceptLoop, "capture-bridge");
        t.setDaemon(true);
        acceptor = t;
        t.start();
        Log.i(TAG, "listening on 127.0.0.1:" + PORT);
    }

    void stop() {
        stopping = true;
        try { if (socket != null) socket.close(); } catch (Throwable ignored) {}
        main.post(this::destroyWeb);
        acceptor = null;
    }

    private void acceptLoop() {
        try {
            socket = new ServerSocket(PORT, 4, InetAddress.getByName("127.0.0.1"));
        } catch (Throwable t) {
            Log.w(TAG, "cannot listen on " + PORT + ": " + t);
            return;
        }
        while (!stopping) {
            final Socket client;
            try { client = socket.accept(); } catch (Throwable t) { if (!stopping) Log.w(TAG, "accept failed", t); return; }
            Thread h = new Thread(() -> {
                try { serve(client); } catch (Throwable t) { Log.w(TAG, "serve failed", t); }
                finally { try { client.close(); } catch (Throwable ignored) {} }
            });
            h.setDaemon(true);
            h.start();
        }
    }

    private void serve(Socket client) throws Exception {
        // Headers and body both read off the raw stream by byte: content-length counts bytes, and a Reader
        // would desync on any multi-byte character in the body (the capture text carries an em dash).
        InputStream raw = client.getInputStream();
        StringBuilder hs = new StringBuilder();
        int c;
        while ((c = raw.read()) != -1) {
            hs.append((char) c);
            if (hs.length() >= 4 && hs.substring(hs.length() - 4).equals("\r\n\r\n")) break;
        }
        String[] lines = hs.toString().split("\r\n");
        if (lines.length == 0 || lines[0].isEmpty()) return;
        String path = lines[0].split(" ").length > 1 ? lines[0].split(" ")[1] : "";
        int length = 0;
        for (int i = 1; i < lines.length; i++) {
            int eq = lines[i].indexOf(':');
            if (eq > 0 && lines[i].substring(0, eq).trim().equalsIgnoreCase("content-length")) length = Integer.parseInt(lines[i].substring(eq + 1).trim());
        }
        byte[] bodyBytes = new byte[length];
        int off = 0;
        while (off < length) {
            int r = raw.read(bodyBytes, off, length - off);
            if (r < 0) break;
            off += r;
        }
        String body = new String(bodyBytes, 0, off, StandardCharsets.UTF_8);

        String out;
        if (path.startsWith("/ping")) out = "{\"ok\":true}";
        else if (path.startsWith("/capture")) out = runCapture(new JSONObject(body.toString()));
        else out = "{\"ok\":false,\"error\":\"unknown route " + path + "\"}";
        byte[] bytes = out.getBytes(StandardCharsets.UTF_8);
        OutputStream os = client.getOutputStream();
        os.write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: " + bytes.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
        os.write(bytes);
        os.flush();
    }

    /** One composer run end to end: cookies in, WebView up, choreography running, recording out. */
    private String runCapture(JSONObject req) throws Exception {
        final String cookieHeader = req.optString("cookieHeader", "");
        final String text = req.optString("text", "post capture — safe to delete");
        pageLoaded = new CountDownLatch(1);
        captureResult = null;
        final long t0 = System.currentTimeMillis();
        main.post(() -> openWeb(cookieHeader));
        if (!pageLoaded.await(75, TimeUnit.SECONDS)) return result("error", "the WebView never finished loading Facebook", text, null);
        Log.i(TAG, "page loaded in " + (System.currentTimeMillis() - t0) + "ms");
        Thread.sleep(3500); // let the feed hydrate before the recorder and the choreography go in
        for (int i = 0; i < 6; i++) {
            // a redirect finishing after pageLoaded would swap the document out from under the recorder
            Object href = evalJs("location.href");
            if (href != null && href.toString().contains("facebook.com")) break;
            Log.i(TAG, "document not the feed yet (" + href + "), waiting");
            Thread.sleep(2000);
        }
        Object landed = evalJs("location.href");
        if (landed == null || !landed.toString().contains("facebook.com"))
            // a WebView whose network stack fails on this device (chrome-error) cannot choreograph anything:
            // say so plainly instead of running the composer against an error page
            return result("error", "the WebView could not load Facebook on this device (" + landed + ") — its browser is there but its network is not; post with a Graph token instead", text, null);
        onMain(() -> evalAsset("cap/patch.js"));
        Thread.sleep(400);
        onMain(() -> {
            try {
                String choreo = readAsset("cap/choreo.js").replace("__TEXT__", JSONObject.quote(text));
                web.evaluateJavascript(choreo, null);
                Log.i(TAG, "choreography injected");
            } catch (Throwable t) { Log.w(TAG, "choreo inject failed", t); }
        });
        long deadline = System.currentTimeMillis() + 150_000;
        String last = "";
        while (System.currentTimeMillis() < deadline && !stopping) {
            Thread.sleep(700);
            String snap = pollState();
            if (snap == null) continue;
            JSONObject o;
            try { o = new JSONObject(snap); } catch (Throwable t) { continue; }
            String state = o.optString("state", "running");
            if (!state.equals(last)) {
                last = state;
                Log.i(TAG, "capture state: " + state + (o.optString("error", "").isEmpty() ? "" : " — " + o.optString("error")));
            }
            if (state.equals("done") || state.equals("error")) {
                JSONArray calls = o.optJSONArray("calls");
                return result(state, o.optString("error", ""), text, calls == null ? new JSONArray() : calls);
            }
        }
        return result("error", "the capture run timed out", text, null);
    }

    private String result(String state, String error, String text, JSONArray calls) {
        JSONObject out = new JSONObject();
        try {
            out.put("state", state);
            out.put("error", error);
            out.put("text", text);
            out.put("requests", calls);
        } catch (Throwable ignored) {}
        return out.toString();
    }

    private void openWeb(String cookieHeader) {
        try {
            destroyWeb();
            final CookieManager cm = CookieManager.getInstance();
            cm.setAcceptCookie(true);
            cm.removeAllCookies(v -> main.post(() -> createWeb(cm, cookieHeader)));
        } catch (Throwable t) {
            Log.w(TAG, "cookie reset failed", t);
            main.post(() -> createWeb(CookieManager.getInstance(), cookieHeader));
        }
    }

    private void createWeb(CookieManager cm, String cookieHeader) {
        try {
            for (String pair : cookieHeader.split(";")) {
                String p = pair.trim();
                if (p.isEmpty()) continue;
                cm.setCookie("https://www.facebook.com", p + "; Path=/; Domain=.facebook.com; Secure");
            }
            cm.flush();
            WebView.setWebContentsDebuggingEnabled(true); // the in-page stage logs reach logcat through this
            WebView w = new WebView(ctx);
            w.getSettings().setJavaScriptEnabled(true);
            w.getSettings().setDomStorageEnabled(true);
            w.getSettings().setUserAgentString(UA);
            w.getSettings().setUseWideViewPort(true);
            w.getSettings().setLoadWithOverviewMode(true);
            w.setWebViewClient(new WebViewClient() {
                @Override public void onPageFinished(WebView view, String url) {
                    // about:blank finishes first the moment the WebView attaches; only a real Facebook
                    // document means the feed is there to choreograph
                    if (url != null && url.startsWith("https://") && url.contains("facebook.com") && pageLoaded != null) pageLoaded.countDown();
                }
            });
            web = w;
            w.loadUrl("https://www.facebook.com/");
        } catch (Throwable t) {
            Log.e(TAG, "webview setup failed", t);
            if (pageLoaded != null) pageLoaded.countDown();
        }
    }

    private void destroyWeb() {
        WebView w = web;
        web = null;
        if (w != null) {
            try { w.stopLoading(); w.destroy(); } catch (Throwable ignored) {}
        }
    }

    private void evalAsset(String name) {
        try { web.evaluateJavascript(readAsset(name), null); } catch (Throwable t) { Log.w(TAG, "inject " + name + " failed", t); }
    }

    private String readAsset(String name) throws Exception {
        InputStream is = ctx.getAssets().open(name);
        byte[] buf = new byte[is.available()];
        int n = 0;
        while (n < buf.length) {
            int r = is.read(buf, n, buf.length - n);
            if (r < 0) break;
            n += r;
        }
        is.close();
        return new String(buf, 0, n, StandardCharsets.UTF_8);
    }

    /** evaluateJavascript is async and main-thread only: hop, ask, and block the acceptor on the answer. */
    private Object evalJs(String expr) {
        WebView w = web;
        if (w == null) return null;
        final Object[] out = new Object[1];
        final CountDownLatch done = new CountDownLatch(1);
        onMain(() -> w.evaluateJavascript(expr, v -> {
            try { out[0] = new org.json.JSONTokener(v).nextValue(); } catch (Throwable t) { out[0] = v; }
            done.countDown();
        }));
        try { done.await(6, TimeUnit.SECONDS); } catch (InterruptedException e) { return null; }
        return out[0];
    }

    private String pollState() {
        Object val = evalJs("(window.__fbcap ? JSON.stringify(window.__fbcap) : 'null')");
        if (val == null) return null;
        String inner = String.valueOf(val);
        if (inner.equals("null") || inner.isEmpty()) return null;
        return inner;
    }

    private void onMain(Runnable r) {
        if (Looper.myLooper() == Looper.getMainLooper()) r.run();
        else main.post(r);
    }
}