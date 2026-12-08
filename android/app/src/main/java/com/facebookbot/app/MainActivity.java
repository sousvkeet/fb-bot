package com.facebookbot.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.view.Gravity;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.util.Log;
import android.view.View;
import android.widget.ImageView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * The app's screen: the server's own dashboard, in a WebView pointed at the Node server running in
 * {@link NodeService} on 127.0.0.1:3000.
 *
 * <p>Three things happen around the dashboard, none of which the web app knows about:
 * <ul>
 *   <li>the page waits (with a status overlay) until the server answers /healthz — on a cold start that
 *       includes copying the bundled files out of the APK, which can take a minute;</li>
 *   <li>the generated development sign-in (user {@code admin} + the password in the data directory) is
 *       shown once, and then filled into the dashboard's sign-in form automatically;</li>
 *   <li>the bot is asked, once, to be exempt from battery optimization — a forwarding bot that Android
 *       throttles is a forwarding bot that misses messages.</li>
 * </ul>
 */
public final class MainActivity extends Activity {

    private static final String BASE_URL = "http://127.0.0.1:3000";
    private static final String HEALTH_URL = BASE_URL + "/healthz";
    private static final int POLL_ATTEMPTS = 160; // ~2 minutes at 750 ms apart
    private static final long POLL_INTERVAL_MS = 750;

    private WebView web;
    private FrameLayout statusOverlay;
    private TextView statusText;
    private View statusDot;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final AtomicBoolean polling = new AtomicBoolean(false);
    private volatile boolean serverReady = false;
    private boolean dashboardLoaded = false;

    // ---------------------------------------------------------------------------------------------------------------------
    // lifecycle

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(buildUi());
        configureWebView();
        NodeService.start(this); // idempotent: the service keeps running after this activity goes away
        requestNotificationPermissionIfNeeded();
        pollServerUntilReady();
        pollStatus();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) {
            web.onResume();
            web.resumeTimers();
        }
    }

    @Override
    protected void onPause() {
        if (web != null) {
            web.onPause();
            web.pauseTimers();
        }
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
            return;
        }
        super.onBackPressed(); // the service keeps the bot running when the screen closes
    }

    // ---------------------------------------------------------------------------------------------------------------------
    // UI

    private View buildUi() {
        // The screen is the dashboard plus a slim native status bar: one glance at the bot's state, one tap
        // to the app's own settings. Both use the dashboard's palette so the shell reads as one product.
        final LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(0xFF101418);

        final FrameLayout content = new FrameLayout(this);
        content.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        web = new WebView(this);
        content.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        statusOverlay = new FrameLayout(this);
        statusOverlay.setBackgroundColor(0xFF101418);
        statusOverlay.setClickable(true); // swallow touches while the server is not up

        final LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        final int pad = dp(24);
        box.setPadding(pad, pad, pad, pad);

        final ProgressBar spinner = new ProgressBar(this);
        box.addView(spinner, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        statusText = new TextView(this);
        statusText.setTextColor(0xFFE6E6E6);
        statusText.setGravity(Gravity.CENTER);
        statusText.setTextSize(15f);
        final LinearLayout.LayoutParams textLp =
                new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        textLp.topMargin = dp(16);
        box.addView(statusText, textLp);

        final Button retry = new Button(this);
        retry.setText("Retry");
        retry.setVisibility(Button.GONE);
        retry.setOnClickListener(v -> {
            showOverlay("Starting the server…", false);
            pollServerUntilReady();
        });
        final LinearLayout.LayoutParams retryLp =
                new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        retryLp.topMargin = dp(16);
        box.addView(retry, retryLp);
        retry.setTag("retry");

        statusOverlay.addView(box);
        content.addView(statusOverlay, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        root.addView(content);
        root.addView(buildStatusBar());
        showOverlay("Starting the server…", false);
        return root;
    }

    private View buildStatusBar() {
        final LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(0xFF16212B);
        bar.setPadding(dp(12), dp(6), dp(12), dp(6));
        bar.setOnClickListener(v -> startActivity(new Intent(this, SettingsActivity.class)));

        statusDot = new View(this);
        final LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(9), dp(9));
        dotLp.rightMargin = dp(8);
        statusDot.setLayoutParams(dotLp);
        statusText = new TextView(this);
        statusText.setTextSize(12f);
        statusText.setTextColor(0xFF9FB0BC);
        statusText.setText("starting…");
        statusText.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        final ImageView gear = new ImageView(this);
        gear.setImageResource(R.drawable.ic_gear);
        gear.setPadding(dp(8), dp(6), dp(8), dp(6));

        bar.addView(statusDot);
        bar.addView(statusText);
        bar.addView(gear);
        return bar;
    }

    /** Keeps the status bar honest: polls the unauthenticated /healthz every five seconds. */
    private void pollStatus() {
        final Thread t = new Thread(() -> {
            while (!isFinishing() && !isDestroyed()) {
                boolean ok = false;
                JSONObject health = null;
                HttpURLConnection con = null;
                try {
                    con = (HttpURLConnection) new URL(HEALTH_URL).openConnection(Proxy.NO_PROXY);
                    con.setConnectTimeout(2500);
                    con.setReadTimeout(2500);
                    if (con.getResponseCode() == 200) {
                        health = new JSONObject(readBody(con));
                        ok = "ok".equals(health.optString("status"));
                    }
                } catch (Exception ignored) {
                    /* the bar simply shows "stopped" */
                } finally {
                    if (con != null) con.disconnect();
                }
                final boolean ready = ok;
                final JSONObject snapshot = health;
                main.post(() -> renderStatus(ready, snapshot));
                try {
                    Thread.sleep(5000);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }, "status-poll");
        t.setDaemon(true);
        t.start();
    }

    private void renderStatus(boolean ok, JSONObject health) {
        if (statusDot == null) return;
        final android.graphics.drawable.GradientDrawable dot = new android.graphics.drawable.GradientDrawable();
        dot.setShape(android.graphics.drawable.GradientDrawable.OVAL);
        dot.setColor(ok ? 0xFF35D07F : 0xFFE5534B);
        statusDot.setBackground(dot);
        if (!ok) {
            statusText.setText("server stopped · tap for options");
            return;
        }
        final StringBuilder sb = new StringBuilder("running · up ").append(humanize(health.optLong("uptime")));
        if (health.optBoolean("tunnel")) sb.append(" · via relay");
        final String tailnetServing = health.optString("tailnetServing", null);
        final String sidecarAddr = TailscaleBridge.status(); // embedded client, when the APK carries one
        if ((tailnetServing != null && !tailnetServing.isEmpty())
                || (sidecarAddr != null && !sidecarAddr.isEmpty())) sb.append(" · tailnet");
        statusText.setText(sb.toString());
    }

    private static String readBody(HttpURLConnection con) throws Exception {
        final StringBuilder sb = new StringBuilder();
        try (java.io.BufferedReader r = new java.io.BufferedReader(new java.io.InputStreamReader(con.getInputStream(), java.nio.charset.StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    private static String humanize(long seconds) {
        if (seconds < 60) return seconds + "s";
        if (seconds < 3600) return (seconds / 60) + "m " + (seconds % 60) + "s";
        return (seconds / 3600) + "h " + ((seconds % 3600) / 60) + "m";
    }

    private void configureWebView() {
        final WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " AutoForwardApp/1.0");
        web.setBackgroundColor(0xFF101418); // no white flash before the dashboard paints its own theme
        web.addJavascriptInterface(new DashboardBridge(), "AndroidBot");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null && url.startsWith(BASE_URL) && !dashboardLoaded) {
                    dashboardLoaded = true;
                    autofillSignIn();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (Build.VERSION.SDK_INT >= 23 && !request.isForMainFrame()) return;
                if (serverReady) showOverlay("The dashboard did not load (" + error.getDescription() + "). The server may be restarting.", true);
            }
        });
        if (Build.VERSION.SDK_INT >= 19) WebView.setWebContentsDebuggingEnabled(true);
    }

    private void showOverlay(String text, boolean withRetry) {
        main.post(() -> {
            if (statusText == null) return;
            statusText.setText(text);
            statusOverlay.setVisibility(FrameLayout.VISIBLE);
            final Button retry = findRetryButton();
            if (retry != null) retry.setVisibility(withRetry ? Button.VISIBLE : Button.GONE);
        });
    }

    private Button findRetryButton() {
        // the retry button is the only Button in the overlay; walking is simpler than keeping a field around
        if (statusOverlay == null) return null;
        for (int i = 0; i < ((ViewGroup) statusOverlay).getChildCount(); i++) {
            if (((ViewGroup) statusOverlay).getChildAt(i) instanceof LinearLayout box) {
                for (int j = 0; j < box.getChildCount(); j++) if (box.getChildAt(j) instanceof Button b) return b;
            }
        }
        return null;
    }

    private void hideOverlay() {
        main.post(() -> {
            if (statusOverlay != null) statusOverlay.setVisibility(FrameLayout.GONE);
        });
    }

    private static int dp(int value) {
        return Math.round(value * android.content.res.Resources.getSystem().getDisplayMetrics().density);
    }

    // ---------------------------------------------------------------------------------------------------------------------
    // waiting for the server

    private void pollServerUntilReady() {
        if (!polling.compareAndSet(false, true)) return;
        final Thread t = new Thread(() -> {
            try {
                for (int i = 0; i < POLL_ATTEMPTS && !isFinishing() && !serverReady; i++) {
                    if (pingHealth()) {
                        serverReady = true;
                        main.post(() -> {
                            hideOverlay();
                            web.loadUrl(BASE_URL + "/");
                            showCredentialsDialogOnce();
                        });
                        return;
                    }
                    Thread.sleep(POLL_INTERVAL_MS);
                }
                if (!serverReady)
                    main.post(() -> showOverlay(
                            "The server did not come up within two minutes.\nCheck the notification shade for its state (it may still be extracting files on the first run), then tap Retry.",
                            true));
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            } finally {
                polling.set(false);
            }
        }, "server-poll");
        t.setDaemon(true);
        t.start();
    }

    private volatile String lastPingError = null;

    private boolean pingHealth() {
        HttpURLConnection con = null;
        try {
            // NO_PROXY on purpose: some devices (MuMu among them) set a system-wide HTTP proxy, and the
            // health endpoint is loopback — sending it through a proxy makes readiness detection fail
            // forever even though the server is right there on 127.0.0.1.
            con = (HttpURLConnection) new URL(HEALTH_URL).openConnection(Proxy.NO_PROXY);
            con.setConnectTimeout(2000);
            con.setReadTimeout(2000);
            con.setRequestMethod("GET");
            final int code = con.getResponseCode();
            if (code != 200) Log.w("AppPoll", "healthz answered " + code);
            return code == 200;
        } catch (Exception e) {
            // log each distinct failure once — a poll loop that never succeeds needs to say why
            if (!e.toString().equals(lastPingError)) {
                lastPingError = e.toString();
                Log.w("AppPoll", "healthz attempt failed: " + e);
            }
            return false;
        } finally {
            if (con != null) con.disconnect();
        }
    }

    // ---------------------------------------------------------------------------------------------------------------------
    // sign-in handoff

    /** The bridge the dashboard page talks to: where it gets the generated development sign-in from. */
    private final class DashboardBridge {
        @JavascriptInterface
        public String dashboardCredentials() {
            try {
                final String password = readDashboardPassword();
                if (password == null) return null;
                final JSONObject o = new JSONObject();
                o.put("user", "admin"); // development mode: DASHBOARD_USER defaults to admin (the server prints it too)
                o.put("password", password);
                return o.toString();
            } catch (Exception e) {
                return null;
            }
        }
    }

    private String readDashboardPassword() {
        try (FileInputStream in = new FileInputStream(new File(getFilesDir(), "data/.dashboard-password"))) {
            final byte[] buf = new byte[256];
            final int n = in.read(buf);
            if (n <= 0) return null;
            final String value = new String(buf, 0, n, StandardCharsets.UTF_8).trim();
            return value.isEmpty() ? null : value;
        } catch (Exception e) {
            return null;
        }
    }

    /** Fills the dashboard's sign-in form once it appears (the page renders it client-side after loading). */
    private void autofillSignIn() {
        web.evaluateJavascript(
                "(function poll(tries){" +
                "  try {" +
                "    if (window.__autofillDone) return;" +
                "    var creds = null;" +
                "    try { creds = JSON.parse(window.AndroidBot.dashboardCredentials() || 'null'); } catch (e) {}" +
                "    var u = document.querySelector('input[placeholder=\"User ID\"]');" +
                "    var p = document.querySelector('input[placeholder=\"Password\"]');" +
                "    if (creds && creds.password && u && p && !u.value && !p.value) {" +
                "      window.__autofillDone = true;" +
                "      u.value = creds.user || 'admin';" +
                "      p.value = creds.password;" +
                "      var f = u.form;" +
                "      if (f) { if (f.requestSubmit) f.requestSubmit(); else f.dispatchEvent(new Event('submit', {cancelable: true})); }" +
                "      return;" +
                "    }" +
                "    if (tries < 40) setTimeout(function () { poll(tries + 1); }, 500);" +
                "  } catch (e) {}" +
                "})(0);",
                null);
    }

    /** Shows the generated sign-in once per install, then moves on to the battery question. */
    private void showCredentialsDialogOnce() {
        final SharedPreferences prefs = getSharedPreferences("app", MODE_PRIVATE);
        if (prefs.getBoolean("credsShown", false)) {
            askBatteryOptimization();
            return;
        }
        final String password = readDashboardPassword();
        if (password == null) {
            askBatteryOptimization(); // the server has not written it yet — try again on the next launch
            return;
        }
        prefs.edit().putBoolean("credsShown", true).apply();
        new AlertDialog.Builder(this)
                .setTitle("Dashboard sign-in")
                .setMessage("User ID:  admin\nPassword:  " + password
                        + "\n\nThe dashboard is already signing in with these — this is only so you have them. "
                        + "They are generated once and stored in the app's data folder (.dashboard-password).")
                .setNeutralButton("Copy", (d, w) -> {
                    final ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    if (cm != null) {
                        cm.setPrimaryClip(ClipData.newPlainText("Auto-Forward sign-in", "admin / " + password));
                        Toast.makeText(this, "Copied", Toast.LENGTH_SHORT).show();
                    }
                })
                .setPositiveButton("Got it", null)
                .setOnDismissListener(d -> askBatteryOptimization())
                .show();
    }

    // ---------------------------------------------------------------------------------------------------------------------
    // permissions & battery

    private void requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {android.Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
    }

    private void askBatteryOptimization() {
        final SharedPreferences prefs = getSharedPreferences("app", MODE_PRIVATE);
        if (prefs.getBoolean("batteryAsked", false)) return;
        prefs.edit().putBoolean("batteryAsked", true).apply();
        final PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null && pm.isIgnoringBatteryOptimizations(getPackageName())) return;
        new AlertDialog.Builder(this)
                .setTitle("Run in the background?")
                .setMessage("For the bot to keep forwarding while the screen is off, let Android ignore battery "
                        + "optimizations for Auto-Forward. You can change this later in system settings.")
                .setPositiveButton("Allow", (d, w) -> requestIgnoreBatteryOptimizations())
                .setNegativeButton("Not now", null)
                .show();
    }

    private void requestIgnoreBatteryOptimizations() {
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getPackageName())));
        } catch (ActivityNotFoundException e) {
            try {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            } catch (Exception ignored) {
                // some devices hide the screen entirely; the notification still keeps the bot alive
            }
        }
    }
}