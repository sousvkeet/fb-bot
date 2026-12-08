package com.facebookbot.app;

import android.content.Context;
import android.content.res.AssetManager;
import android.util.Log;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Copies the bundled server (assets/app: source, dashboard, node_modules, bootstrap.mjs) into internal
 * storage. Node needs real files on disk — asset streams inside the APK are not enough — and the copy is
 * refreshed whenever the app's versionCode changes. User data lives outside this directory (files/data)
 * and is never touched by an update.
 */
final class AssetExtractor {

    private static final String TAG = "AssetExtractor";
    private static final String APP_DIR = "app";
    private static final String STAMP = ".version";

    /** Called as files are copied, so the service can turn extraction progress into a notification. */
    interface Progress {
        void onProgress(int done, int total, String currentFile);
    }

    private final Context context;

    AssetExtractor(Context context) {
        this.context = context.getApplicationContext();
    }

    File appDir() {
        return new File(context.getFilesDir(), APP_DIR);
    }

    File dataDir() {
        return new File(context.getFilesDir(), "data");
    }

    /** Returns the directory holding the server files, extracting (or re-extracting) on first use / update. */
    synchronized File ensureExtracted(Progress progress) throws IOException {
        final int version = versionCode();
        final File dir = appDir();
        // Assets are stored under "app/…" inside the APK, so they materialise correctly only when copied
        // relative to filesDir — not to appDir — or everything lands one level too deep (files/app/app/…).
        final File base = context.getFilesDir();
        final File stamp = new File(dir, STAMP);
        // The sanity check makes a half-finished or wrongly-nested earlier extraction redo itself.
        if (dir.isDirectory() && readStamp(stamp) == version && new File(dir, "bootstrap.mjs").isFile()) {
            Log.i(TAG, "app files already at version " + version);
            return dir;
        }

        // Start from an empty directory so files removed between versions do not linger. Only the code copy
        // is wiped — data lives in its own directory next to it.
        deleteRecursively(dir);
        if (!dir.mkdirs() && !dir.isDirectory()) throw new IOException("cannot create " + dir);

        final List<String> files = new ArrayList<>();
        listAssets(context.getAssets(), "", files);
        final int total = files.size();
        Log.i(TAG, "extracting " + total + " files into " + dir);
        int done = 0;
        for (String asset : files) {
            copyAsset(context.getAssets(), asset, new File(base, asset));
            progress.onProgress(++done, total, asset);
        }
        writeStamp(stamp, version);
        Log.i(TAG, "extraction complete");
        return dir;
    }

    private int versionCode() {
        try {
            return context.getPackageManager()
                    .getPackageInfo(context.getPackageName(), 0)
                    .versionCode;
        } catch (Exception e) {
            return BuildConfig.VERSION_CODE;
        }
    }

    private int readStamp(File stamp) {
        try (InputStream in = new java.io.FileInputStream(stamp)) {
            final byte[] buf = new byte[16];
            final int n = in.read(buf);
            return n > 0 ? Integer.parseInt(new String(buf, 0, n, "UTF-8").trim()) : -1;
        } catch (Exception e) {
            return -1;
        }
    }

    private void writeStamp(File stamp, int version) throws IOException {
        try (OutputStream out = new FileOutputStream(stamp)) {
            out.write(Integer.toString(version).getBytes("UTF-8"));
        }
    }

    /** AssetManager.list() returns files and directories mixed together; opening a directory fails. */
    private void listAssets(AssetManager assets, String path, List<String> into) throws IOException {
        final String[] children = path.isEmpty() ? assets.list("") : assets.list(path);
        if (children == null) return;
        for (String child : children) {
            final String full = path.isEmpty() ? child : path + "/" + child;
            boolean isFile;
            try (InputStream in = assets.open(full)) {
                isFile = true;
            } catch (IOException notAFile) {
                isFile = false;
            }
            if (isFile) into.add(full);
            else listAssets(assets, full, into);
        }
    }

    private void copyAsset(AssetManager assets, String asset, File target) throws IOException {
        final File parent = target.getParentFile();
        if (parent != null && !parent.isDirectory() && !parent.mkdirs() && !parent.isDirectory())
            throw new IOException("cannot create " + parent);
        try (InputStream in = assets.open(asset); OutputStream out = new FileOutputStream(target)) {
            final byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }

    private void deleteRecursively(File file) {
        final File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteRecursively(child);
        if (file.exists() && !file.delete()) Log.w(TAG, "could not delete " + file);
    }
}