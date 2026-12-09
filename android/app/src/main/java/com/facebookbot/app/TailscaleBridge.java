package com.facebookbot.app;

/**
 * Java side of the embedded tailnet sidecar (libtsnetgo.so + libtscaleglue.so, built by
 * scripts/build-tailscale.sh from android/go-tailscale). The sidecar joins the device's tailnet with an
 * auth key and forwards tailnet-address traffic on :3000 to the server on loopback, so the dashboard has
 * a stable 100.x address without the Tailscale app on the phone.
 *
 * Loading is best-effort: an APK built without the sidecar (older toolchain, missing Go) still runs —
 * every method reports "not available" instead of throwing at class-init time, and the settings screen
 * shows that plainly rather than pretending.
 */
final class TailscaleBridge {

    private static final boolean LOADED;

    static {
        boolean ok = false;
        try {
            // the bridge only; it pulls the Go sidecar in at dlopen time (linked with rpath $ORIGIN)
            System.loadLibrary("tscaleglue");
            ok = true;
        } catch (Throwable t) {
            android.util.Log.w("TailscaleBridge", "tailnet sidecar not available", t);
        }
        LOADED = ok;
    }

    private TailscaleBridge() {}

    static boolean isLoaded() {
        return LOADED;
    }

    // ---- the auth key on disk ---------------------------------------------------------------
    // Kept as a dotfile like .dashboard-password and the relay token: same trust model, and it survives
    // app updates (it lives in files/, which updates never touch).

    static java.io.File keyFile(android.content.Context ctx) {
        return new java.io.File(ctx.getFilesDir(), ".tailscale-key");
    }

    static String readKey(android.content.Context ctx) {
        try {
            java.io.File f = keyFile(ctx);
            if (!f.isFile()) return "";
            byte[] b = new byte[(int) Math.min(f.length(), 4096)];
            java.io.FileInputStream in = new java.io.FileInputStream(f);
            int n = in.read(b);
            in.close();
            return new String(b, 0, Math.max(n, 0), java.nio.charset.StandardCharsets.UTF_8).trim();
        } catch (java.io.IOException e) {
            return "";
        }
    }

    static void writeKey(android.content.Context ctx, String key) throws java.io.IOException {
        java.io.FileOutputStream out = new java.io.FileOutputStream(keyFile(ctx));
        out.write(key.getBytes(java.nio.charset.StandardCharsets.UTF_8));
        out.close();
    }

    static void deleteKey(android.content.Context ctx) {
        keyFile(ctx).delete();
    }

    /** Starts the sidecar; 0 = started, -1 = failed (message via {@link #error()}). */
    static int start(String authKey, String stateDir, String hostname) {
        if (!LOADED) return -1;
        return nativeStart(authKey, stateDir, hostname);
    }

    static void stop() {
        if (LOADED) nativeStop();
    }

    /** The device's tailnet 100.x address once joined; "" while joining or not started; null if no sidecar. */
    static String status() {
        return LOADED ? nativeStatus() : null;
    }

    /**
     * The auth key a running sidecar was started with ("" when nothing runs). The settings screen uses it
     * to skip the stop/rejoin churn when the saved key is already live — and that churn was the crash:
     * stop() closes the server over seconds while status polls run, and the old status() raced the close.
     */
    static String runningKey() {
        return LOADED ? nativeRunningKey() : null;
    }

    /** Last error from the sidecar, or null / "" when there is none. */
    static String error() {
        return LOADED ? nativeError() : null;
    }

    private static native int nativeStart(String authKey, String stateDir, String hostname);

    private static native void nativeStop();

    private static native String nativeStatus();

    private static native String nativeRunningKey();

    private static native String nativeError();
}