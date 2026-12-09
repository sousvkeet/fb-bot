package com.facebookbot.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;

/**
 * The app's own options screen — the settings a phone app is expected to have, in the dashboard's visual
 * language (same palette, cards, switches and buttons) so native and web read as one product.
 *
 * <p>Everything here talks to the server that is already running in {@link NodeService}: bot state and
 * uptime come from /healthz (unauthenticated by design), the sign-in from the generated password file, and
 * the relay settings through the authenticated /api/settings/tunnel endpoint (the screen signs itself in
 * with the same generated credentials the dashboard uses).
 */
public final class SettingsActivity extends Activity {

    private static final String BASE_URL = "http://127.0.0.1:3000";

    private final java.util.concurrent.ExecutorService io = Executors.newSingleThreadExecutor();

    private TextView botState;
    private View botDot;
    private TextView botAccounts;
    private Button botStop;
    private Button botRestart;
    private Button botStart;
    private TextView passwordValue;
    private boolean passwordShown = false;
    private String passwordCache = null;
    private Switch tunnelEnabled;
    private EditText tunnelHost;
    private EditText tunnelPort;
    private EditText tunnelToken;
    private TextView tunnelState;
    private Switch networkSwitch;
    private TextView networkStatus;
    private Button networkCopy;
    private String tailnetIp = null;
    private EditText tailnetKeyInput;
    private LinearLayout tailnetKeyRow;
    private TextView tailnetKeyStatus;
    private TextView batteryRow;
    private Button batteryButton;
    private TextView notifRow;
    private Button notifButton;
    private TextView serverInfo;
    private String sessionCookie = null;

    // ----------------------------------------------------------------------------------------------------------------------------------
    // lifecycle

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(buildUi());
    }

    @Override
    protected void onResume() {
        super.onResume();
        refresh();
    }

    @Override
    protected void onDestroy() {
        io.shutdownNow();
        super.onDestroy();
    }

    // ----------------------------------------------------------------------------------------------------------------------------------
    // UI — built the way the dashboard is built: dark page, cards, teal accent

    private LinearLayout buildUi() {
        final LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(color(R.color.page));

        final ScrollView scroll = new ScrollView(this);
        scroll.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        final LinearLayout body = new LinearLayout(this);
        body.setOrientation(LinearLayout.VERTICAL);
        final int pad = dp(16);
        body.setPadding(pad, pad, pad, dp(24));

        body.addView(header());
        body.addView(botCard());
        body.addView(signInCard());
        body.addView(externalCard());
        body.addView(tailnetCard());
        body.addView(deviceCard());
        body.addView(serverCard());

        scroll.addView(body);
        root.addView(scroll);
        return root;
    }

    private LinearLayout header() {
        final LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        final TextView title = text("Settings", 24f, R.color.ink, true);
        final TextView sub = text("Auto-Forward · the options this app keeps on the phone", 13f, R.color.muted, false);
        final LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        subLp.topMargin = dp(4);
        subLp.bottomMargin = dp(16);
        box.addView(title);
        box.addView(sub, subLp);
        return box;
    }

    private LinearLayout card() {
        final LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        final android.graphics.drawable.GradientDrawable bg =
                new android.graphics.drawable.GradientDrawable();
        bg.setColor(color(R.color.card));
        bg.setStroke(dp(1), color(R.color.line));
        bg.setCornerRadius(dp(12));
        card.setBackground(bg);
        card.setPadding(dp(16), dp(14), dp(16), dp(14));
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        card.setLayoutParams(lp);
        return card;
    }

    private TextView cardTitle(String label) {
        return text(label, 15f, R.color.accent, true);
    }

    /** label … value row; value right-aligned and muted unless `strong`. */
    private LinearLayout row(String label, String value, boolean strong) {
        final LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        row.setLayoutParams(lp);
        final TextView left = text(label, 13.5f, R.color.muted, false);
        left.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        final TextView right = text(value, 13.5f, strong ? R.color.ink : R.color.muted, strong);
        row.addView(left);
        row.addView(right);
        return row;
    }

    private LinearLayout buttonRow() {
        final LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(12);
        row.setLayoutParams(lp);
        return row;
    }

    private Button button(String label, boolean primary, View.OnClickListener onClick) {
        final Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(primary ? 0xFF08262E : color(R.color.ink));
        b.setTextSize(13.5f);
        b.setPadding(dp(14), dp(6), dp(14), dp(6));
        final android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(primary ? color(R.color.accent) : 0x00000000);
        if (!primary) bg.setStroke(dp(1), color(R.color.line));
        bg.setCornerRadius(dp(10));
        b.setBackground(bg);
        b.setOnClickListener(onClick);
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.rightMargin = dp(8);
        b.setLayoutParams(lp);
        return b;
    }

    private TextView fieldLabel(String label) {
        final TextView t = text(label, 12.5f, R.color.muted, false);
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(10);
        t.setLayoutParams(lp);
        return t;
    }

    private EditText input(String hint, String value, int inputType) {
        final EditText e = new EditText(this);
        e.setHint(hint);
        e.setText(value);
        e.setInputType(inputType);
        e.setTextColor(color(R.color.ink));
        e.setHintTextColor(color(R.color.muted));
        e.setTextSize(14f);
        e.setSingleLine(true);
        final android.graphics.drawable.GradientDrawable bg = new android.graphics.drawable.GradientDrawable();
        bg.setColor(0xFF0D151C);
        bg.setStroke(dp(1), color(R.color.line));
        bg.setCornerRadius(dp(8));
        e.setBackground(bg);
        e.setPadding(dp(10), dp(8), dp(10), dp(8));
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(4);
        e.setLayoutParams(lp);
        return e;
    }

    private LinearLayout hint(String message) {
        final LinearLayout box = new LinearLayout(this);
        final TextView t = text(message, 12f, R.color.muted, false);
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(10);
        t.setLayoutParams(lp);
        box.addView(t);
        return box;
    }

    // ----------------------------------------------------------------------------------------------------------------------------------
    // cards

    private LinearLayout botCard() {
        final LinearLayout card = card();
        card.addView(cardTitle("Bot"));
        final LinearLayout stateRow = new LinearLayout(this);
        stateRow.setOrientation(LinearLayout.HORIZONTAL);
        stateRow.setGravity(Gravity.CENTER_VERTICAL);
        final LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = dp(8);
        stateRow.setLayoutParams(rowLp);
        botDot = new View(this);
        final LinearLayout.LayoutParams dotLp = new LinearLayout.LayoutParams(dp(10), dp(10));
        dotLp.rightMargin = dp(8);
        botDot.setLayoutParams(dotLp);
        botState = text("checking…", 14f, R.color.ink, true);
        stateRow.addView(botDot);
        stateRow.addView(botState);
        card.addView(stateRow);
        botAccounts = text("", 12.5f, R.color.muted, false);
        final LinearLayout.LayoutParams accLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        accLp.topMargin = dp(4);
        botAccounts.setLayoutParams(accLp);
        card.addView(botAccounts);

        final LinearLayout buttons = buttonRow();
        botStart = button("Start", true, v -> sendService(null));
        botRestart = button("Restart", false, v -> sendService(NodeService.EXTRA_RESTART));
        botStop = button("Stop", false, v -> sendService(NodeService.EXTRA_STOP));
        buttons.addView(botStart);
        buttons.addView(botRestart);
        buttons.addView(botStop);
        card.addView(buttons);
        card.addView(hint("The bot lives in a foreground service: it keeps forwarding with this screen closed. Stop ends the app process; Start brings it back."));
        return card;
    }

    private LinearLayout signInCard() {
        final LinearLayout card = card();
        card.addView(cardTitle("Dashboard sign-in"));
        card.addView(row("User ID", readUserId(), true));
        passwordValue = text("••••••••••", 14f, R.color.ink, true);
        card.addView(passwordValue);
        final LinearLayout buttons = buttonRow();
        buttons.addView(button("Show / hide", false, v -> {
            passwordShown = !passwordShown;
            renderPassword();
        }));
        buttons.addView(button("Copy", false, v -> {
            final String[] creds = readCreds();
            copyToClipboard("Auto-Forward sign-in",
                    (creds != null ? creds[0] : "admin") + " / " + (creds != null ? creds[1] : ""));
            Toast.makeText(this, "Copied", Toast.LENGTH_SHORT).show();
        }));
        card.addView(buttons);
        card.addView(hint(credsFromBundledEnv()
                ? "These come from the .env bundled with this build (DASHBOARD_USER / DASHBOARD_PASSWORD): the server signs in with the same pair as a dev machine. Rebuild via scripts/make-app-env.sh after changing them."
                : "Generated once on first run and kept in the app's data folder. The dashboard signs itself in with these; this is only so you have them."));
        return card;
    }

    private LinearLayout externalCard() {
        final LinearLayout card = card();
        card.addView(cardTitle("External access"));
        final LinearLayout switchRow = new LinearLayout(this);
        switchRow.setOrientation(LinearLayout.HORIZONTAL);
        switchRow.setGravity(Gravity.CENTER_VERTICAL);
        final LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = dp(8);
        switchRow.setLayoutParams(rowLp);
        final TextView label = text("Reach the dashboard through a relay", 13.5f, R.color.ink, false);
        label.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        tunnelEnabled = new Switch(this);
        switchRow.addView(label);
        switchRow.addView(tunnelEnabled);
        card.addView(switchRow);

        card.addView(fieldLabel("Relay host"));
        tunnelHost = input("10.0.4.32 or relay.example", "", InputType.TYPE_CLASS_TEXT);
        card.addView(tunnelHost);
        card.addView(fieldLabel("Relay port"));
        tunnelPort = input("2222", "2222", InputType.TYPE_CLASS_NUMBER);
        card.addView(tunnelPort);
        card.addView(fieldLabel("Token"));
        tunnelToken = input("the token printed by setup-relay-vm.sh", "", InputType.TYPE_CLASS_TEXT);
        card.addView(tunnelToken);

        tunnelState = text("", 12.5f, R.color.muted, false);
        final LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stLp.topMargin = dp(10);
        tunnelState.setLayoutParams(stLp);
        card.addView(tunnelState);

        final LinearLayout buttons = buttonRow();
        buttons.addView(button("Save", true, v -> saveTunnel()));
        card.addView(buttons);
        card.addView(hint("The app dials out to the relay and holds one connection open; browsers connect to the relay's public port. Only this dashboard travels through it — no other port on the device opens. Run android/scripts/setup-relay-vm.sh on a machine with Multipass to create the relay."));
        return card;
    }

    private LinearLayout tailnetCard() {
        final LinearLayout card = card();
        card.addView(cardTitle("Tailscale"));

        // The embedded client: paste a tailnet auth key and this app joins the tailnet by itself — no
        // Tailscale app on the phone, no relay in the middle. The device-level switch below is the
        // fallback for phones where you would rather sign in with the Tailscale app.
        tailnetKeyInput = new EditText(this);
        tailnetKeyInput.setHint("tskey-auth-…  (Tailscale admin console → Keys → Add key)");
        // Plain text, like the relay token beside it: a password-type input focuses Android's
        // sensitive-content protection, which makes some devices refuse screenshots ("app privacy")
        // while the field is focused — and the key is pasted once, not typed in secret.
        tailnetKeyInput.setInputType(InputType.TYPE_CLASS_TEXT);
        tailnetKeyInput.setSingleLine(true);
        final LinearLayout.LayoutParams keyLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        keyLp.topMargin = dp(6);
        tailnetKeyInput.setLayoutParams(keyLp);
        card.addView(tailnetKeyInput);
        tailnetKeyRow = buttonRow();
        tailnetKeyRow.addView(button("Join with this key", true, v -> saveTailnetKey()));
        tailnetKeyRow.addView(button("Remove key", false, v -> removeTailnetKey()));
        card.addView(tailnetKeyRow);
        tailnetKeyStatus = text("", 12.5f, R.color.muted, false);
        final LinearLayout.LayoutParams ksLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ksLp.topMargin = dp(8);
        tailnetKeyStatus.setLayoutParams(ksLp);
        card.addView(tailnetKeyStatus);
        card.addView(hint("The APK carries its own Tailscale client (a Go sidecar loaded as a library). With a key it joins the tailnet on every launch and serves the dashboard on the phone's 100.x address — peers open http://100.x:3000 straight to the app. The key stays on this device."));

        card.addView(hint("Or, device-level instead:"));
        final LinearLayout switchRow = new LinearLayout(this);
        switchRow.setOrientation(LinearLayout.HORIZONTAL);
        switchRow.setGravity(Gravity.CENTER_VERTICAL);
        final LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = dp(8);
        switchRow.setLayoutParams(rowLp);
        final TextView label = text("Serve the dashboard on this device's Tailscale address", 13.5f, R.color.ink, false);
        label.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        networkSwitch = new Switch(this);
        networkSwitch.setOnCheckedChangeListener(switchListener());
        switchRow.addView(label);
        switchRow.addView(networkSwitch);
        card.addView(switchRow);

        networkStatus = text("", 12.5f, R.color.muted, false);
        final LinearLayout.LayoutParams stLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        stLp.topMargin = dp(10);
        networkStatus.setLayoutParams(stLp);
        card.addView(networkStatus);

        final LinearLayout buttons = buttonRow();
        networkCopy = button("Copy address", false, v -> copyToClipboard("Auto-Forward tailnet address", "http://" + tailnetIp + ":3000"));
        networkCopy.setVisibility(Button.GONE);
        buttons.addView(networkCopy);
        card.addView(buttons);
        card.addView(hint("One time: install the Tailscale app on this phone and sign in to the same network. The device then gets a 100.x address and this app serves the dashboard on it directly — peers connect straight to the app, no relay involved, and the loopback address keeps working either way. The relay above stays available for access from outside the tailnet."));
        return card;
    }

    /** Saving the tailnet switch is immediate — one PUT, then the server picks it up on its own watch. */
    private android.widget.CompoundButton.OnCheckedChangeListener switchListener() {
        return (v, on) -> io.execute(() -> {
            final String error = putJson("/api/settings/network", jsonOf(on));
            runOnUiThread(() -> Toast.makeText(this, error == null ? (on ? "Tailnet serving on" : "Tailnet serving off") : error, Toast.LENGTH_SHORT).show());
        });
    }

    private static JSONObject jsonOf(boolean on) {
        try {
            return new JSONObject().put("tailnet", on);
        } catch (Exception e) {
            return null;
        }
    }

    private LinearLayout deviceCard() {
        final LinearLayout card = card();
        card.addView(cardTitle("Device"));
        batteryRow = text("Battery optimization: …", 13.5f, R.color.muted, false);
        final LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        batteryRow.setLayoutParams(blp);
        batteryButton = button("", false, v -> requestIgnoreBattery());
        batteryButton.setVisibility(Button.GONE);
        final LinearLayout battery = new LinearLayout(this);
        battery.setOrientation(LinearLayout.HORIZONTAL);
        battery.setGravity(Gravity.CENTER_VERTICAL);
        final LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = dp(8);
        battery.setLayoutParams(rowLp);
        battery.addView(batteryRow, blp);
        battery.addView(batteryButton);
        card.addView(battery);

        notifRow = text("Notifications: …", 13.5f, R.color.muted, false);
        notifRow.setLayoutParams(blp);
        notifButton = button("Allow", false, v -> requestNotifications());
        notifButton.setVisibility(Button.GONE);
        final LinearLayout notif = new LinearLayout(this);
        notif.setOrientation(LinearLayout.HORIZONTAL);
        notif.setGravity(Gravity.CENTER_VERTICAL);
        final LinearLayout.LayoutParams nlp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        nlp.topMargin = dp(8);
        notif.setLayoutParams(nlp);
        notif.addView(notifRow, blp);
        notif.addView(notifButton);
        card.addView(notif);
        card.addView(hint("If Android is allowed to optimize battery for this app, the forwarder stalls when the screen is off. Crashed servers auto-restart up to 3 times per 10 minutes, then park with a Restart button."));
        return card;
    }

    private LinearLayout serverCard() {
        final LinearLayout card = card();
        card.addView(cardTitle("Server"));
        serverInfo = text("…", 13f, R.color.muted, false);
        final LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(8);
        serverInfo.setLayoutParams(lp);
        card.addView(serverInfo);
        final LinearLayout buttons = buttonRow();
        buttons.addView(button("Copy recent logs", false, v -> copyLogs()));
        card.addView(buttons);
        return card;
    }

    // ----------------------------------------------------------------------------------------------------------------------------------
    // behaviour

    private void sendService(String extra) {
        if (extra == null) {
            NodeService.start(this);
            botState.setText("starting…");
            return;
        }
        final Intent intent = new Intent(this, NodeService.class).putExtra(extra, true);
        startService(intent);
        botState.setText(extra.equals(NodeService.EXTRA_STOP) ? "stopped" : "restarting…");
        // both end the process (the embedded runtime has no other off switch); the sticky service or the
        // launcher brings things back
    }

    private void refresh() {
        io.execute(() -> {
            final JSONObject health = getJson("/healthz", false);
            final JSONObject tunnel = getJson("/api/settings/tunnel", true);
            final JSONObject network = getJson("/api/settings/network", true);
            final String pw = readPassword();
            runOnUiThread(() -> render(health, tunnel, network, pw));
        });
    }

    private void render(JSONObject health, JSONObject tunnel, JSONObject network, String pw) {
        passwordCache = pw;
        if (health != null) {
            final long uptime = health.optLong("uptime");
            final boolean running = "ok".equals(health.optString("status"));
            dot(running);
            botState.setText(running ? "Running · up " + humanize(uptime) : "Stopped");
            botAccounts.setText(health.optInt("accounts") + " Telegram account(s) connected");
            serverInfo.setText("app " + BuildConfig.VERSION_NAME + " (build " + BuildConfig.VERSION_CODE + ") · node "
                    + health.optString("node", "?") + " · " + (running ? "listening on 127.0.0.1:3000" : "not listening"));
            botStart.setEnabled(!running);
            botRestart.setEnabled(running);
            botStop.setEnabled(running);
            // disabled buttons keep their drawn background otherwise — dim them so the state reads
            botStart.setAlpha(running ? 0.45f : 1f);
            botRestart.setAlpha(running ? 1f : 0.45f);
            botStop.setAlpha(running ? 1f : 0.45f);
        } else {
            dot(false);
            botState.setText("Stopped");
            serverInfo.setText("app " + BuildConfig.VERSION_NAME + " · server not answering");
        }
        if (tunnel != null) {
            final JSONObject s = tunnel.optJSONObject("settings");
            if (s != null) {
                tunnelEnabled.setOnCheckedChangeListener(null);
                tunnelEnabled.setChecked(s.optBoolean("enabled"));
                tunnelHost.setText(s.optString("host"));
                tunnelPort.setText(String.valueOf(s.optInt("port", 2222)));
                tunnelToken.setText(s.optString("token"));
                tunnelEnabled.setOnCheckedChangeListener(null);
                final boolean connected = health != null && health.optBoolean("tunnel");
                tunnelState.setText(s.optBoolean("enabled")
                        ? (connected ? "Connected: browsers can reach this dashboard through the relay." : "Enabled but not connected yet — checking…")
                        : "Off: the dashboard is only reachable from this device.");
            }
        }
        if (network != null) {
            final JSONObject s = network.optJSONObject("settings");
            if (s != null) {
                networkSwitch.setOnCheckedChangeListener(null);
                networkSwitch.setChecked(s.optBoolean("tailnet"));
                networkSwitch.setOnCheckedChangeListener(switchListener());
            }
        }
        // four honest states: serving / on-but-not-up / interface-present-but-off / nothing at all
        final String iface = health != null && !health.isNull("tailnet") ? health.optString("tailnet", null) : null;
        tailnetIp = health != null && !health.isNull("tailnetServing") ? health.optString("tailnetServing", null) : null;
        if (tailnetIp != null) {
            networkStatus.setText("Serving on " + tailnetIp + " — peers on your tailnet open http://" + tailnetIp + ":3000");
            networkCopy.setVisibility(Button.VISIBLE);
        } else if (iface != null) {
            networkStatus.setText(networkSwitch.isChecked()
                    ? "On, but the tailnet listener is not up yet — it follows within ~10 s."
                    : "Interface present (" + iface + ") but serving is off — turn it on to publish http://" + iface + ":3000");
            networkCopy.setVisibility(Button.GONE);
        } else {
            networkStatus.setText(networkSwitch.isChecked()
                    ? "On, but no tailnet interface yet — sign in with the Tailscale app on this device; it appears here within ~10 s."
                    : "Off, and no tailnet interface detected on this device yet.");
            networkCopy.setVisibility(Button.GONE);
        }
        renderTailnetKey();
        renderBattery();
        renderNotifications();
        renderPassword();
    }

    /**
     * The embedded sidecar's state, and the mutual-exclusion rule with the device-level switch: tsnet runs
     * in userspace and never creates a device interface, so the two can never fight over the same address —
     * but showing both live at once invites confusion, so the key wins the screen while it is set.
     */
    private void renderTailnetKey() {
        final boolean loaded = TailscaleBridge.isLoaded();
        final String key = TailscaleBridge.readKey(this);
        final String addr = TailscaleBridge.status(); // null = sidecar not in this build
        // A build without the sidecar cannot join, so it hides the key field rather than showing a
        // dead-end: the explanation below takes its place, and the device-level fallback stays usable.
        final int vis = loaded ? View.VISIBLE : View.GONE;
        tailnetKeyInput.setVisibility(vis);
        tailnetKeyRow.setVisibility(vis);
        if (!loaded) {
            tailnetKeyStatus.setText(key.isEmpty()
                    ? "This build has no embedded tailnet client (emulator APKs omit it — Go cannot build a library for android/x86_64). Use the device-level switch below, or the relay above."
                    : "A key is saved on this device, but this build has no embedded client to use it — an arm64 build would pick it up on launch. Remove it here, or ignore it.");
        } else if (key.isEmpty()) {
            tailnetKeyStatus.setText("No auth key on this device yet — paste one above to join without the Tailscale app.");
        } else if (addr != null && !addr.isEmpty()) {
            tailnetKeyStatus.setText("Joined the tailnet at " + addr + " — peers on your tailnet open http://" + addr + ":3000. The app joins by itself on every launch.");
        } else {
            final String err = TailscaleBridge.error();
            if (err != null && err.contains("netlinkrib")) {
                // Verified on a real device: the app sandbox denies the kernel netlink route lookup the
                // Go Tailscale client needs at join time (the same probe succeeds as the shell user), so
                // the embedded client cannot join there at all — say so and point at the working doors
                // instead of showing a raw syscall error.
                tailnetKeyStatus.setText("This device's app sandbox denies the kernel route lookup the embedded Tailscale client needs at join time, so it cannot join here — the key stays saved for devices that allow it. Use the device-level switch below (the Tailscale app signs the device in and this app serves on its 100.x address), or the relay above.");
            } else {
                tailnetKeyStatus.setText(err != null && !err.isEmpty()
                        ? "Key saved, joining… (last error: " + err + ")"
                        : "Key saved — joining the tailnet… (the first join can take a few seconds)");
            }
        }
        // The embedded client only takes the screen from the device-level switch when it can actually
        // run — a sandbox-blocked join (saved key, no address, denied kernel read) must not lock the
        // working door underneath its own error message.
        if (loaded && !key.isEmpty() && !tailnetSandboxBlocked()) {
            networkSwitch.setOnCheckedChangeListener(null);
            networkSwitch.setEnabled(false);
            networkSwitch.setChecked(false);
            networkSwitch.setOnCheckedChangeListener(switchListener());
            networkStatus.setText("The embedded client above is active — device-level serving is not used while a key is set.");
            networkCopy.setVisibility(Button.GONE);
        } else {
            networkSwitch.setEnabled(true);
        }
    }

    /** Writes the key, restarts the sidecar on it, and reports honestly whether the join took. */
    private void saveTailnetKey() {
        if (!TailscaleBridge.isLoaded()) {
            Toast.makeText(this, "This APK has no embedded tailnet client (emulator builds omit it) — use the device-level switch below, or the relay above.", Toast.LENGTH_LONG).show();
            return;
        }
        final CharSequence raw = tailnetKeyInput.getText();
        final String key = raw == null ? "" : raw.toString().trim();
        if (key.isEmpty()) {
            Toast.makeText(this, "Paste an auth key first", Toast.LENGTH_SHORT).show();
            return;
        }
        io.execute(() -> {
            String error = null;
            try {
                android.util.Log.i("TAILSCALE", "join begin (key " + key.length() + " chars)");
                TailscaleBridge.writeKey(this, key);
                final String running = TailscaleBridge.runningKey();
                if (key.equals(running)) {
                    // already joined with exactly this key (the app joins by itself on launch): stopping
                    // and rejoining here would only churn — and that stop-while-polling was the crash
                    android.util.Log.i("TAILSCALE", "already joined with this key — nothing to restart");
                } else if (!TailscaleBridge.isLoaded()) {
                    error = "the embedded client is not in this build";
                } else {
                    TailscaleBridge.stop();
                    final int rc = TailscaleBridge.start(key, new File(getFilesDir(), "tailscale-state").getAbsolutePath(), "autoforward");
                    android.util.Log.i("TAILSCALE", "join start returned rc=" + rc + " err=" + TailscaleBridge.error());
                    if (rc != 0) error = TailscaleBridge.error();
                }
            } catch (Throwable t) {
                // a crash here would take the process with it; log first so there is a trace
                android.util.Log.e("TAILSCALE", "join failed", t);
                error = String.valueOf(t.getMessage());
            }
            final String failed = error;
            runOnUiThread(() -> {
                Toast.makeText(this, failed == null ? "Key saved — joining the tailnet…" : ("Tailnet join failed: " + failed), Toast.LENGTH_LONG).show();
                tailnetKeyInput.setText("");
                renderTailnetKey();
            });
        });
    }

    private void removeTailnetKey() {
        io.execute(() -> {
            TailscaleBridge.stop();
            TailscaleBridge.deleteKey(this);
            runOnUiThread(() -> {
                Toast.makeText(this, "Key removed — the sidecar stopped and stays out until you add one again.", Toast.LENGTH_LONG).show();
                renderTailnetKey();
            });
        });
    }

    private void renderPassword() {
        passwordValue.setText(passwordShown && passwordCache != null ? passwordCache : "••••••••••");
    }

    private void renderBattery() {
        final PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        final boolean ignored = pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
        batteryRow.setText("Battery optimization: " + (ignored ? "exempted — good" : "active — the bot may stall with the screen off"));
        batteryButton.setVisibility(ignored ? Button.GONE : Button.VISIBLE);
    }

    private void renderNotifications() {
        if (Build.VERSION.SDK_INT >= 33) {
            final boolean granted = checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
            notifRow.setText("Notifications: " + (granted ? "allowed — the bot's state lives there" : "not allowed — the bot's status notification is hidden; Allow opens Android's switch for it"));
            notifButton.setVisibility(granted ? Button.GONE : Button.VISIBLE);
        } else {
            notifRow.setText("Notifications: allowed (Android shows them without asking)");
            notifButton.setVisibility(Button.GONE);
        }
    }

    private void requestIgnoreBattery() {
        try {
            startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName())));
        } catch (Exception e) {
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
            } catch (Exception e2) {
                Toast.makeText(this, "Open battery settings for this app manually", Toast.LENGTH_LONG).show();
            }
        }
    }

    private void requestNotifications() {
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(new String[] {android.Manifest.permission.POST_NOTIFICATIONS}, 2);
    }

    /**
     * The dialog is the only un-restricting the app can do itself — and once it is denied (or an OEM never
     * shows it), requestPermissions answers immediately without a UI. Catch that here and hand the user to
     * the system page where the switch actually lives, instead of a button that appears dead.
     */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        for (int i = 0; i < permissions.length; i++) {
            if (android.Manifest.permission.POST_NOTIFICATIONS.equals(permissions[i])) {
                if (results.length > 0 && results[i] == PackageManager.PERMISSION_GRANTED) {
                    Toast.makeText(this, "Notifications allowed — the bot's status notification is live.", Toast.LENGTH_LONG).show();
                    renderNotifications();
                } else {
                    Toast.makeText(this, "Android is blocking notifications — opening the system page to allow them.", Toast.LENGTH_LONG).show();
                    openAppNotificationSettings();
                }
            }
        }
    }

    /** True when a saved key's join died on the denied kernel route read — the sandbox, not a typo. */
    private boolean tailnetSandboxBlocked() {
        final String e = TailscaleBridge.error();
        return e != null && e.contains("netlinkrib");
    }

    private void openAppNotificationSettings() {
        try {
            final Intent intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
            startActivity(intent);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
            } catch (Exception e2) {
                Toast.makeText(this, "Open Settings → Apps → Auto-Forward → Notifications by hand", Toast.LENGTH_LONG).show();
            }
        }
    }

    private void saveTunnel() {
        final JSONObject body = new JSONObject();
        try {
            body.put("enabled", tunnelEnabled.isChecked());
            body.put("host", tunnelHost.getText().toString().trim());
            body.put("port", Integer.parseInt(tunnelPort.getText().toString().trim()));
            body.put("token", tunnelToken.getText().toString().trim());
        } catch (Exception e) {
            Toast.makeText(this, "Check the port — it must be a number", Toast.LENGTH_SHORT).show();
            return;
        }
        final String error = putJson("/api/settings/tunnel", body);
        runOnUiThread(() -> Toast.makeText(this, error == null ? "Relay settings saved" : error, Toast.LENGTH_SHORT).show());
        if (error == null) io.execute(() -> runOnUiThread(() -> refresh()));
    }

    private void copyLogs() {
        io.execute(() -> {
            try {
                // crash tags included: after a native crash, "copy recent logs" is how the stack gets out
                final Process p = new ProcessBuilder("logcat", "-d", "-s",
                        "NODEJS", "NodeService", "AssetExtractor", "TAILSCALE", "TailscaleBridge",
                        "AndroidRuntime", "libc", "DEBUG").redirectErrorStream(true).start();
                final List<String> lines = new ArrayList<>();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = r.readLine()) != null) lines.add(line);
                }
                p.waitFor();
                final int from = Math.max(0, lines.size() - 300);
                final StringBuilder sb = new StringBuilder();
                for (int i = from; i < lines.size(); i++) sb.append(lines.get(i)).append('\n');
                runOnUiThread(() -> {
                    copyToClipboard("Auto-Forward logs", sb.toString());
                    Toast.makeText(this, "Copied the last " + (lines.size() - from) + " server log lines", Toast.LENGTH_SHORT).show();
                });
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(this, "Could not read logs: " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        });
    }

    // ----------------------------------------------------------------------------------------------------------------------------------
    // HTTP + helpers

    /** GET with an optional session; null when the server is not answering. */
    private JSONObject getJson(String path, boolean authed) {
        HttpURLConnection con = null;
        try {
            // authenticate BEFORE opening the connection: the cookie is a request header, and a connection
            // built before the login would go out without it (and come back 401)
            if (authed && !ensureSession()) return null;
            con = open(path);
            con.setRequestMethod("GET");
            if (con.getResponseCode() != 200) return null;
            return new JSONObject(readAll(con.getInputStream()));
        } catch (Exception e) {
            return null;
        } finally {
            if (con != null) con.disconnect();
        }
    }

    /** PUT with a session; null on success, the server's error message otherwise. */
    private String putJson(String path, JSONObject body) {
        HttpURLConnection con = null;
        try {
            if (!ensureSession()) return "Cannot reach the server to save settings.";
            con = open(path);
            con.setRequestMethod("PUT");
            con.setDoOutput(true);
            try (OutputStream out = con.getOutputStream()) {
                out.write(body.toString().getBytes(StandardCharsets.UTF_8));
            }
            final int code = con.getResponseCode();
            final String payload = readAll(code >= 400 ? con.getErrorStream() : con.getInputStream());
            if (code >= 400) {
                try {
                    return new JSONObject(payload).optString("error", "HTTP " + code);
                } catch (Exception e) {
                    return "HTTP " + code;
                }
            }
            return null;
        } catch (Exception e) {
            return "Cannot reach the server: " + e.getMessage();
        } finally {
            if (con != null) con.disconnect();
        }
    }

    private HttpURLConnection open(String path) throws Exception {
        // NO_PROXY: some devices (MuMu among them) set a system proxy; loopback must bypass it
        final HttpURLConnection con = (HttpURLConnection) new URL(BASE_URL + path).openConnection(Proxy.NO_PROXY);
        con.setConnectTimeout(3000);
        con.setReadTimeout(5000);
        con.setRequestProperty("Content-Type", "application/json");
        if (sessionCookie != null) con.setRequestProperty("Cookie", sessionCookie);
        return con;
    }

    /** Signs in with the generated dashboard credentials and remembers the session cookie; false when impossible. */
    private boolean ensureSession() {
        if (sessionCookie != null) return true;
        final String pw = readPassword();
        if (pw == null) return false;
        try {
            final HttpURLConnection login = open("/api/session");
            login.setRequestMethod("POST");
            login.setDoOutput(true);
            try (OutputStream out = login.getOutputStream()) {
                out.write(new JSONObject().put("userId", readUserId()).put("password", pw).toString().getBytes(StandardCharsets.UTF_8));
            }
            if (login.getResponseCode() == 200) {
                sessionCookie = login.getHeaderField("Set-Cookie");
                if (sessionCookie != null) sessionCookie = sessionCookie.split(";")[0];
            }
            login.disconnect();
        } catch (Exception ignored) {
            /* stay logged out; the UI says so */
        }
        return sessionCookie != null;
    }

    private static String readAll(InputStream in) throws Exception {
        if (in == null) return "";
        final StringBuilder sb = new StringBuilder();
        try (BufferedReader r = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            String line;
            while ((line = r.readLine()) != null) sb.append(line).append('\n');
        }
        return sb.toString();
    }

    /**
     * The dashboard credentials, from whichever source the server itself would use. The bundled .env
     * (scripts/make-app-env.sh → assets/app/dashboard-env → files/app/.env) wins whenever it ships: the
     * server's config loads it into whatever environment exists, so a generated password file left over
     * from an older build is dead weight — showing it would advertise a pair that no longer signs in.
     */
    private String[] readCreds() {
        try (InputStream in = getAssets().open("app/dashboard-env")) {
            String user = "admin";
            String pass = null;
            for (String line : readAll(in).split("\n")) {
                if (line.startsWith("DASHBOARD_USER=")) user = line.substring("DASHBOARD_USER=".length()).trim();
                else if (line.startsWith("DASHBOARD_PASSWORD=")) pass = line.substring("DASHBOARD_PASSWORD=".length()).trim();
            }
            if (user.isEmpty()) user = "admin";
            if (pass != null && !pass.isEmpty()) return new String[] {user, pass};
        } catch (Exception ignored) {
            /* no bundled env: fall back to a generated password */
        }
        try (FileInputStream in = new FileInputStream(new File(getFilesDir(), "data/.dashboard-password"))) {
            final byte[] buf = new byte[256];
            final int n = in.read(buf);
            if (n > 0) {
                final String value = new String(buf, 0, n, StandardCharsets.UTF_8).trim();
                if (!value.isEmpty()) return new String[] {"admin", value};
            }
        } catch (Exception ignored) {
            /* no credentials configured yet */
        }
        return null;
    }

    private String readPassword() {
        final String[] creds = readCreds();
        return creds == null ? null : creds[1];
    }

    private String readUserId() {
        final String[] creds = readCreds();
        return creds == null ? "admin" : creds[0];
    }

    /** True when this build bundles credentials (the server will use them over any generated file). */
    private boolean credsFromBundledEnv() {
        try (InputStream in = getAssets().open("app/dashboard-env")) {
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void copyToClipboard(String label, String value) {
        final ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm != null) cm.setPrimaryClip(ClipData.newPlainText(label, value));
    }

    private void dot(boolean ok) {
        final android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable();
        d.setShape(android.graphics.drawable.GradientDrawable.OVAL);
        d.setColor(ok ? color(R.color.ok) : color(R.color.bad));
        botDot.setBackground(d);
    }

    private static String humanize(long seconds) {
        if (seconds < 60) return seconds + "s";
        if (seconds < 3600) return (seconds / 60) + "m " + (seconds % 60) + "s";
        return (seconds / 3600) + "h " + ((seconds % 3600) / 60) + "m";
    }

    private int color(int res) {
        return getResources().getColor(res); // no androidx in this project; the deprecation is deliberate
    }

    private TextView text(String value, float size, int colorRes, boolean bold) {
        final TextView t = new TextView(this);
        t.setText(value);
        t.setTextSize(size);
        t.setTextColor(color(colorRes));
        if (bold) t.setTypeface(t.getTypeface(), android.graphics.Typeface.BOLD);
        return t;
    }

    private int dp(int value) {
        return Math.round(value * android.content.res.Resources.getSystem().getDisplayMetrics().density);
    }
}