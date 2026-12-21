package com.chutki.user;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.ProgressDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;
import android.widget.Toast;
import androidx.core.content.FileProvider;
import org.json.JSONObject;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

public final class CustomerAppUpdateChecker {
    private static final String TAG = "ChutkiCustomerUpdate";
    private static final String MANIFEST = "https://github.com/loanwisurau16-dot/Chutki-user-cloud/releases/latest/download/update.json";
    private static final String APK_URL = "https://github.com/loanwisurau16-dot/Chutki-user-cloud/releases/latest/download/Chutki-Customer.apk";
    private static final String PREFS = "chutki_customer_update";
    private static final String PENDING = "pending_apk";
    private static final String MIME = "application/vnd.android.package-archive";
    private static final long MAX_BYTES = 100L * 1024L * 1024L;
    private static final AtomicBoolean CHECKING = new AtomicBoolean(false);
    private static final AtomicBoolean DOWNLOADING = new AtomicBoolean(false);
    private static final AtomicLong PROMPTED = new AtomicLong(0L);

    private CustomerAppUpdateChecker() {}

    public static void checkForUpdate(Activity activity) {
        if (activity == null || !CHECKING.compareAndSet(false, true)) return;
        new Thread(() -> {
            try {
                JSONObject manifest = new JSONObject(readManifest());
                String url = manifest.optString("downloadUrl", "").trim();
                if (!APK_URL.equals(url) || !activity.getPackageName().equals(manifest.optString("packageName"))) return;
                long latest = manifest.optLong("versionCode", 0L);
                long installed = installedVersion(activity);
                if (latest <= installed || latest <= 0 || PROMPTED.get() == latest) return;
                String version = manifest.optString("versionName", "Latest version");
                String notes = manifest.optString("releaseNotes", "").trim();
                boolean force = manifest.optBoolean("forceUpdate", false);
                String message = "New version " + version + " is available." +
                    (notes.isEmpty() ? "" : "\n\n" + notes) +
                    "\n\nThe APK downloads inside Chutki. Android will ask you to confirm installation.";
                activity.runOnUiThread(() -> {
                    if (!alive(activity) || PROMPTED.get() == latest) return;
                    PROMPTED.set(latest);
                    AlertDialog.Builder dialog = new AlertDialog.Builder(activity)
                        .setTitle(force ? "Update required" : "Update available")
                        .setMessage(message)
                        .setPositiveButton("Download update", (d, w) ->
                            downloadAndInstall(activity, url, latest, manifest.optString("apkSha256", "")));
                    if (!force) dialog.setNegativeButton("Later", null);
                    dialog.setCancelable(!force);
                    dialog.show();
                });
            } catch (Exception error) {
                Log.w(TAG, "Update check skipped; startup continues normally", error);
            } finally {
                CHECKING.set(false);
            }
        }, "Chutki-Customer-UpdateCheck").start();
    }

    public static void resumePendingInstall(Activity activity) {
        if (activity == null) return;
        SharedPreferences prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String path = prefs.getString(PENDING, null);
        if (path == null) return;
        File apk = new File(path);
        if (!apk.isFile() || apk.length() <= 0L) {
            prefs.edit().remove(PENDING).apply();
            return;
        }
        if (Build.VERSION.SDK_INT >= 26 && !activity.getPackageManager().canRequestPackageInstalls()) return;
        launchInstaller(activity, apk);
    }

    private static void downloadAndInstall(Activity activity, String url, long version, String expectedHash) {
        if (!APK_URL.equals(url) || !DOWNLOADING.compareAndSet(false, true)) return;
        ProgressDialog progress = new ProgressDialog(activity);
        progress.setTitle("Chutki update");
        progress.setMessage("Downloading APK securely inside the app…");
        progress.setIndeterminate(true);
        progress.setCancelable(false);
        AtomicBoolean cancelled = new AtomicBoolean(false);
        AtomicReference<HttpURLConnection> active = new AtomicReference<>();
        progress.setButton(ProgressDialog.BUTTON_NEGATIVE, "Cancel", (d, w) -> {
            cancelled.set(true);
            HttpURLConnection connection = active.get();
            if (connection != null) connection.disconnect();
        });
        progress.setOnCancelListener(d -> {
            cancelled.set(true);
            HttpURLConnection connection = active.get();
            if (connection != null) connection.disconnect();
        });
        progress.show();

        new Thread(() -> {
            File dir = new File(activity.getCacheDir(), "updates");
            File part = new File(dir, "Chutki-Customer.apk.part");
            File apk = new File(dir, "Chutki-Customer.apk");
            HttpURLConnection connection = null;
            try {
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("Cannot create update cache.");
                if (part.exists()) part.delete();
                connection = openFollowingRedirects(url);
                active.set(connection);
                int code = connection.getResponseCode();
                if (code < 200 || code >= 300) throw new IOException("Update server HTTP " + code);
                long size = connection.getContentLengthLong();
                if (size > MAX_BYTES) throw new IOException("APK is too large.");
                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long total = 0;
                try (java.io.InputStream input = connection.getInputStream();
                     FileOutputStream output = new FileOutputStream(part)) {
                    byte[] buffer = new byte[64 * 1024];
                    int count;
                    while ((count = input.read(buffer)) != -1) {
                        if (cancelled.get()) throw new InterruptedException("Download cancelled.");
                        total += count;
                        if (total > MAX_BYTES) throw new IOException("APK is too large.");
                        output.write(buffer, 0, count);
                        digest.update(buffer, 0, count);
                    }
                    output.getFD().sync();
                }
                if (total == 0) throw new IOException("Downloaded APK is empty.");
                String actual = hex(digest.digest());
                String expected = expectedHash == null ? "" : expectedHash.replace("sha256:", "").trim();
                if (!expected.isEmpty() && !actual.equalsIgnoreCase(expected)) throw new IOException("APK checksum verification failed.");
                android.content.pm.PackageInfo archive = activity.getPackageManager().getPackageArchiveInfo(part.getAbsolutePath(), 0);
                if (archive == null || !activity.getPackageName().equals(archive.packageName)) throw new IOException("APK package does not match Chutki.");
                long archiveVersion = Build.VERSION.SDK_INT >= 28 ? archive.getLongVersionCode() : archive.versionCode;
                if (archiveVersion != version) throw new IOException("APK version does not match update manifest.");
                if (apk.exists()) apk.delete();
                if (!part.renameTo(apk)) throw new IOException("Could not prepare APK for install.");
                activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(PENDING, apk.getAbsolutePath()).apply();
                activity.runOnUiThread(() -> {
                    if (progress.isShowing()) progress.dismiss();
                    if (alive(activity)) {
                        Toast.makeText(activity, "Update downloaded. Opening Android installer…", Toast.LENGTH_SHORT).show();
                        installOrRequestPermission(activity, apk);
                    }
                });
            } catch (Exception error) {
                if (part.exists()) part.delete();
                if (!cancelled.get()) {
                    Log.e(TAG, "Update download failed", error);
                    activity.runOnUiThread(() -> {
                        if (progress.isShowing()) progress.dismiss();
                        if (alive(activity)) new AlertDialog.Builder(activity)
                            .setTitle("Update failed").setMessage(error.getMessage() == null ? "Check your connection and retry." : error.getMessage())
                            .setPositiveButton("OK", null).show();
                    });
                } else {
                    activity.runOnUiThread(() -> { if (progress.isShowing()) progress.dismiss(); });
                }
            } finally {
                if (connection != null) connection.disconnect();
                active.set(null);
                DOWNLOADING.set(false);
            }
        }, "Chutki-Customer-UpdateDownload").start();
    }

    private static String readManifest() throws Exception {
        HttpURLConnection c = openFollowingRedirects(MANIFEST);
        try {
            if (c.getResponseCode() < 200 || c.getResponseCode() >= 300) throw new IOException("Update manifest unavailable.");
            StringBuilder out = new StringBuilder();
            try (java.io.InputStream in = c.getInputStream()) {
                byte[] b = new byte[4096]; int n; int size = 0;
                while ((n = in.read(b)) != -1) {
                    size += n;
                    if (size > 65536) throw new IOException("Manifest too large.");
                    out.append(new String(b, 0, n, java.nio.charset.StandardCharsets.UTF_8));
                }
            }
            return out.toString();
        } finally { c.disconnect(); }
    }

    private static HttpURLConnection openFollowingRedirects(String value) throws Exception {
        URL current = new URL(value);
        for (int i = 0; i <= 5; i++) {
            String host = current.getHost().toLowerCase(Locale.ROOT);
            if (!"https".equalsIgnoreCase(current.getProtocol()) || current.getUserInfo() != null ||
                (current.getPort() != -1 && current.getPort() != 443) ||
                !(host.equals("github.com") || host.equals("release-assets.githubusercontent.com") ||
                  host.equals("objects.githubusercontent.com") || host.equals("github-releases.githubusercontent.com") ||
                  host.equals("objects-origin.githubusercontent.com"))) {
                throw new IOException("Untrusted update redirect.");
            }
            HttpURLConnection c = (HttpURLConnection) current.openConnection();
            c.setRequestMethod("GET");
            c.setConnectTimeout(15000);
            c.setReadTimeout(60000);
            c.setInstanceFollowRedirects(false);
            c.setUseCaches(false);
            c.setRequestProperty("Cache-Control", "no-cache");
            int status = c.getResponseCode();
            if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                String location = c.getHeaderField("Location");
                c.disconnect();
                if (location == null || i == 5) throw new IOException("Invalid update redirect.");
                current = new URL(current, location);
            } else return c;
        }
        throw new IOException("Update redirect limit exceeded.");
    }

    private static long installedVersion(Activity a) throws Exception {
        android.content.pm.PackageInfo p = a.getPackageManager().getPackageInfo(a.getPackageName(), 0);
        return Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
    }

    private static void installOrRequestPermission(Activity a, File apk) {
        if (Build.VERSION.SDK_INT >= 26 && !a.getPackageManager().canRequestPackageInstalls()) {
            new AlertDialog.Builder(a).setTitle("Allow Chutki updates")
                .setMessage("Allow Chutki to install APK updates in Android settings, then return to the app.")
                .setPositiveButton("Open settings", (d, w) -> {
                    try { a.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + a.getPackageName()))); }
                    catch (Exception e) { Toast.makeText(a, "Enable Install unknown apps for Chutki in Settings.", Toast.LENGTH_LONG).show(); }
                }).setNegativeButton("Later", null).show();
        } else launchInstaller(a, apk);
    }

    private static void launchInstaller(Activity a, File apk) {
        try {
            Uri uri = FileProvider.getUriForFile(a, a.getPackageName() + ".fileprovider", apk);
            Intent install = new Intent(Intent.ACTION_VIEW);
            install.setDataAndType(uri, MIME);
            install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            a.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(PENDING).apply();
            a.startActivity(install);
        } catch (Exception e) {
            Log.e(TAG, "Could not open package installer", e);
            Toast.makeText(a, "Could not open Android installer. Retry the update.", Toast.LENGTH_LONG).show();
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder b = new StringBuilder();
        for (byte x : bytes) b.append(String.format(Locale.ROOT, "%02x", x & 255));
        return b.toString();
    }
    private static boolean alive(Activity a) {
        return !a.isFinishing() && (Build.VERSION.SDK_INT < 17 || !a.isDestroyed());
    }
}
