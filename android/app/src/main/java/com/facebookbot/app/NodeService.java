package com.facebookbot.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.IBinder;
import android.os.Process;
import android.util.Log;

import java.io.File;
import java.io.InputStream;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.util.Properties;

/**
 * Keeps the embedded Node.js server running for as long as the bot should: a foreground service with a
 * persistent notification, so Android does not reclaim it when the screen goes off.
 *
 * <p>One process runs one Node runtime (V8 initialises once per process), so "restart the server" means
 * restarting the process: the service asks for that and lets Android's sticky-service restart bring it
 * back. A crash loop is capped by a restart counter kept in the data directory.
 */
public final class NodeService extends Service {

    private static final String TAG = "NodeService";
    private static final String CHANNEL_ID = "bot";
    private static final int NOTIFICATION_ID = 1;

    static final String EXTRA_STOP = "com.facebookbot.app.STOP";
    static final String EXTRA_RESTART = "com.facebookbot.app.RESTART";

    private static final int MAX_RESTARTS_PER_WINDOW = 3;
    private static final long RESTART_WINDOW_MS = 10 * 60_000L;

    private volatile boolean workerRunning = false;
    private Thread worker;

    /** Start (or idempotently re-assert) the service from a foreground component. */
    static void start(Context context) {
        final Intent intent = new Intent(context, NodeService.class);
        context.startForegroundService(intent);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Promote to a foreground service immediately — the system gives us a short grace period for this.
        goForeground("starting", false);

        if (intent != null && intent.getBooleanExtra(EXTRA_STOP, false)) {
            stopBot("stopped from the notification");
            return START_NOT_STICKY;
        }

        if (intent != null && intent.getBooleanExtra(EXTRA_RESTART, false)) {
            // Manual restart from the notification: node::Start cannot run twice in one process, so the
            // running process (whatever state it is in) is torn down and sticky restart brings a fresh one.
            Log.i(TAG, "restart requested — recycling the process");
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            Process.killProcess(Process.myPid());
            return START_STICKY;
        }

        startWorker(); // also covers the sticky restart, which delivers a null intent
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null; // started service only
    }

    // ---------------------------------------------------------------------------------------------------------------------

    private void startWorker() {
        synchronized (this) {
            if (workerRunning) return;
            workerRunning = true;
        }
        worker = new Thread(this::runServer, "node-server");
        worker.start();
    }

    private CaptureBridge captureBridge;

    /** Extraction + nativeStartNode (blocking). Runs on the worker thread, never on the main thread. */
    private void runServer() {
        try {
            final AssetExtractor extractor = new AssetExtractor(this);
            final File appDir = extractor.ensureExtracted((done, total, current) -> {
                if (total > 0 && (done % 100 == 0 || done == total))
                    goForeground("First run: preparing app files (" + Math.round(100.0 * done / total) + "%)", false);
            });

            final File dataDir = extractor.dataDir();
            if (!dataDir.isDirectory() && !dataDir.mkdirs() && !dataDir.isDirectory())
                throw new IllegalStateException("cannot create " + dataDir);

            startTailnetSidecar();
            ensureEnvAsset(appDir);
            // The phone's own browser, on demand: the Node server asks this bridge for composer runs
            // (capture) whenever no contract exists and no Chrome is anywhere to run one.
            captureBridge = new CaptureBridge(this);
            captureBridge.start();

            final File bootstrap = new File(appDir, "bootstrap.mjs");
            if (!bootstrap.isFile()) throw new IllegalStateException("bootstrap.mjs missing from " + appDir);

            Log.i(TAG, "starting node with " + bootstrap);
            goForeground("running", true);
            final int code = NodeBridge.nativeStartNode(
                    new String[] {"node", bootstrap.getAbsolutePath()},
                    appDir.getAbsolutePath(),
                    getFilesDir().getAbsolutePath(),
                    getCacheDir().getAbsolutePath());
            Log.w(TAG, "node exited with code " + code);
            handleNodeExit(code);
        } catch (Throwable t) {
            Log.e(TAG, "server failed to start", t);
            handleNodeExit(-1, t.getMessage());
        } finally {
            synchronized (this) {
                workerRunning = false;
            }
        }
    }

    @Override
    public void onDestroy() {
        if (captureBridge != null) captureBridge.stop();
        super.onDestroy();
    }

    /**
     * The embedded tailnet sidecar, if an auth key is configured in the app's settings. It joins the
     * tailnet from inside the app and serves the dashboard on the device's own 100.x address — no
     * Tailscale app on the phone. The join blocks until the control plane answers, so it runs on a
     * thread of its own, exactly like the node runtime beside it.
     */
    private void startTailnetSidecar() {
        final String key = TailscaleBridge.readKey(this);
        if (key.isEmpty() || !TailscaleBridge.isLoaded()) return;
        new Thread(() -> {
            final int rc = TailscaleBridge.start(
                    key, new java.io.File(getFilesDir(), "tailscale-state").getAbsolutePath(), "autoforward");
            Log.i(TAG, "tailnet sidecar " + (rc == 0 ? "started" : "failed: " + TailscaleBridge.error()));
        }, "tailnet-sidecar").start();
    }

    /**
     * The bundled dashboard credentials, under the name the server's config reads. They ship as a dotless
     * asset ("dashboard-env"): the APK's asset packaging drops dotfiles, so the .env the server loads has
     * to be recreated from the bundled copy — the extraction wipes the directory at every version bump,
     * so this runs on each launch. Without the asset the server falls back to generating its own password.
     */
    private void ensureEnvAsset(File appDir) {
        final File dst = new File(appDir, ".env");
        if (dst.isFile()) return;
        try (InputStream in = getAssets().open("app/dashboard-env");
             java.io.FileOutputStream out = new java.io.FileOutputStream(dst)) {
            final byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            Log.i(TAG, "wrote bundled .env for the server config");
        } catch (Exception e) {
            Log.i(TAG, "no bundled .env asset — the server will generate its own password");
        }
    }

    /**
     * The runtime ended (crash, or a clean exit). Restart with a cap: at most {@link #MAX_RESTARTS_PER_WINDOW}
     * times per {@link #RESTART_WINDOW_MS}, counted in the data directory so the count survives the process
     * tear-down a restart implies. Beyond the cap the notification offers a manual restart instead.
     */
    private void handleNodeExit(int code) {
        handleNodeExit(code, null);
    }

    private void handleNodeExit(int code, String cause) {
        final File counter = new File(new AssetExtractor(this).dataDir(), ".node-restarts");
        final long now = System.currentTimeMillis();
        long windowStart = now;
        int count = 0;
        try (FileInputStream in = new FileInputStream(counter)) {
            final Properties p = new Properties();
            p.load(in);
            windowStart = Long.parseLong(p.getProperty("windowStart", String.valueOf(now)));
            count = Integer.parseInt(p.getProperty("count", "0"));
        } catch (Exception ignored) {
            /* first crash in this window, or no counter yet */
        }
        if (now - windowStart > RESTART_WINDOW_MS) {
            windowStart = now;
            count = 0;
        }

        if (count < MAX_RESTARTS_PER_WINDOW) {
            count += 1;
            try (FileOutputStream out = new FileOutputStream(counter)) {
                final Properties p = new Properties();
                p.setProperty("windowStart", Long.toString(windowStart));
                p.setProperty("count", Integer.toString(count));
                p.store(out, null);
            } catch (Exception e) {
                Log.w(TAG, "could not persist the restart counter", e);
            }
            Log.i(TAG, "auto-restart " + count + "/" + MAX_RESTARTS_PER_WINDOW + " after exit " + code);
            // node::Start cannot run twice in this process — tear it down and let START_STICKY bring it back.
            Process.killProcess(Process.myPid());
            return;
        }

        Log.w(TAG, "restart cap reached — staying stopped");
        goForeground("stopped after exit " + code + (cause == null ? "" : " (" + cause + ")") + " — tap Restart", true);
    }

    /** The user asked to stop: drop the foreground state, stop being sticky, and end the process for real
     *  (the Node thread only dies with it). */
    private void stopBot(String reason) {
        Log.i(TAG, "stopping: " + reason);
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
        Process.killProcess(Process.myPid());
    }

    // ---------------------------------------------------------------------------------------------------------------------
    // notification

    private void createChannel() {
        final NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        final NotificationChannel channel =
                new NotificationChannel(CHANNEL_ID, "Auto-Forward bot", NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("Shows that the forwarding server is running, and lets you stop it.");
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);
    }

    private void goForeground(String state, boolean running) {
        final NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null) return;
        final Notification notification = buildNotification(nm, state, running);
        try {
            if (android.os.Build.VERSION.SDK_INT >= 34)
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            else
                startForeground(NOTIFICATION_ID, notification);
        } catch (Exception e) {
            // A foreground service that cannot post (e.g. notifications fully revoked) should still run the bot.
            Log.w(TAG, "startForeground failed, continuing without a visible notification", e);
        }
    }

    private Notification buildNotification(NotificationManager nm, String state, boolean running) {
        final Intent open = new Intent(this, MainActivity.class);
        final PendingIntent openPi = PendingIntent.getActivity(
                this, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        final Notification.Builder b = new Notification.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setContentTitle("Auto-Forward bot")
                .setContentText(running ? "Running — open the app for the dashboard" : state)
                .setOngoing(true)
                .setContentIntent(openPi)
                .setVisibility(Notification.VISIBILITY_PRIVATE);

        if (running) {
            b.addAction(new Notification.Action.Builder(
                    R.drawable.ic_stat_notify, "Stop", servicePendingIntent(EXTRA_STOP, 11)).build());
        } else {
            b.addAction(new Notification.Action.Builder(
                    R.drawable.ic_stat_notify, "Restart", servicePendingIntent(EXTRA_RESTART, 12)).build());
            b.addAction(new Notification.Action.Builder(
                    R.drawable.ic_stat_notify, "Stop", servicePendingIntent(EXTRA_STOP, 11)).build());
        }
        return b.build();
    }

    private PendingIntent servicePendingIntent(String extra, int requestCode) {
        final Intent intent = new Intent(this, NodeService.class).putExtra(extra, true);
        return PendingIntent.getService(this, requestCode, intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
}