package org.familyhub.kiosk;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlarmManager;
import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.Calendar;

public class MainActivity extends Activity {
    private static final String PREFS_NAME = "family_hub_kiosk";
    private static final String KEY_HUB_URL = "hub_url";
    private static final String KEY_NIGHT_ENABLED = "night_enabled";
    private static final String KEY_NIGHT_START = "night_start";
    private static final String KEY_NIGHT_END = "night_end";

    private static final int REQ_RECORD_AUDIO = 1001;
    private static final int WAKE_ALARM_REQUEST_CODE = 2001;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private SharedPreferences prefs;
    private WebView webView;
    private TextView offlineBanner;
    private PermissionRequest pendingMicRequest;

    private boolean isNightSleeping = false;
    private int cornerTapCount = 0;
    private long firstCornerTapMs = 0L;

    private final Runnable retryLoadRunnable = new Runnable() {
        @Override
        public void run() {
            if (webView != null) {
                webView.loadUrl(getHubUrl());
            }
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);

        configureLockscreenWake();
        applyDayScreenFlags();
        applyImmersiveMode();

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#0E1014"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0E1014"));
        configureWebView(webView);
        root.addView(
            webView,
            new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        );

        offlineBanner = new TextView(this);
        offlineBanner.setText("Connecting to Family Hub…\nTap here to change Hub URL");
        offlineBanner.setTextColor(Color.parseColor("#E5E7EB"));
        offlineBanner.setTextSize(18f);
        offlineBanner.setGravity(Gravity.CENTER);
        offlineBanner.setBackgroundColor(Color.parseColor("#E60E1014"));
        offlineBanner.setVisibility(View.GONE);
        offlineBanner.setOnClickListener(v -> openKioskSettingsDialog());
        root.addView(
            offlineBanner,
            new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        );

        setContentView(root);

        ensureMicPermission();
        restoreScheduledWakeAlarm();
        webView.loadUrl(getHubUrl());

        if (getIntent() != null && getIntent().getBooleanExtra(WakeReceiver.EXTRA_MORNING_WAKE, false)) {
            handleMorningWake();
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent != null && intent.getBooleanExtra(WakeReceiver.EXTRA_MORNING_WAKE, false)) {
            handleMorningWake();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        applyImmersiveMode();
        if (webView != null) {
            webView.onResume();
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        CookieManager.getInstance().flush();
        if (webView != null) {
            webView.onPause();
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applyImmersiveMode();
        }
    }

    @Override
    protected void onDestroy() {
        mainHandler.removeCallbacks(retryLoadRunnable);
        if (webView != null) {
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        }
        // In kiosk mode, ignore Back at root so kids don't accidentally exit the Hub
    }

    @Override
    public boolean dispatchTouchEvent(MotionEvent ev) {
        if (ev.getAction() == MotionEvent.ACTION_DOWN && !isNightSleeping) {
            // 5 rapid taps in the top-left 88dp corner opens hidden native Kiosk Settings (disabled during Night Sleep)
            float limitPx = 88f * getResources().getDisplayMetrics().density;
            if (ev.getX() <= limitPx && ev.getY() <= limitPx) {
                long now = System.currentTimeMillis();
                if (now - firstCornerTapMs > 2200L) {
                    firstCornerTapMs = now;
                    cornerTapCount = 1;
                } else {
                    cornerTapCount += 1;
                    if (cornerTapCount >= 5) {
                        cornerTapCount = 0;
                        firstCornerTapMs = 0L;
                        openKioskSettingsDialog();
                    }
                }
            } else {
                cornerTapCount = 0;
            }
        }
        return super.dispatchTouchEvent(ev);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO && pendingMicRequest != null) {
            boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                pendingMicRequest.grant(pendingMicRequest.getResources());
            } else {
                pendingMicRequest.deny();
            }
            pendingMicRequest = null;
        }
    }

    private void configureLockscreenWake() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null) {
                km.requestDismissKeyguard(this, null);
            }
        } else {
            getWindow().addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                    | WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD
            );
        }
    }

    private void applyImmersiveMode() {
        View decor = getWindow().getDecorView();
        decor.setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_FULLSCREEN
        );
    }

    private void applyDayScreenFlags() {
        isNightSleeping = false;
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
        getWindow().setAttributes(lp);
    }

    private void applyNightSleepFlags() {
        isNightSleeping = true;
        // Option A: Keep touch digitizer awake all night with absolute minimum backlight (0.0f) + pure #000000 web overlay
        // so 5 taps anywhere on the glass wakes the tablet immediately without touching the physical power button.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WindowManager.LayoutParams lp = getWindow().getAttributes();
        lp.screenBrightness = 0.0f;
        getWindow().setAttributes(lp);
    }

    private void handleMorningWake() {
        configureLockscreenWake();
        applyDayScreenFlags();
        applyImmersiveMode();
        restoreScheduledWakeAlarm();
        if (webView != null) {
            webView.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('familyhub-native-wake'));",
                null
            );
        }
    }

    private void ensureMicPermission() {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        }
    }

    private String getDefaultHubUrl() {
        String configured = getString(R.string.default_hub_url);
        if (configured != null && (configured.startsWith("http://") || configured.startsWith("https://"))) {
            return configured.trim();
        }
        return "http://familyhub.local:3456";
    }

    private String getHubUrl() {
        String fallback = getDefaultHubUrl();
        String saved = prefs.getString(KEY_HUB_URL, fallback);
        if (saved == null || (!saved.startsWith("http://") && !saved.startsWith("https://"))) {
            return fallback;
        }
        return saved.trim();
    }

    private String getConfiguredHubHost() {
        try {
            String host = Uri.parse(getHubUrl()).getHost();
            return host != null ? host.toLowerCase() : "";
        } catch (Exception e) {
            return "";
        }
    }

    private boolean isTrustedLocalHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String lower = host.toLowerCase();
        String configured = getConfiguredHubHost();
        if (!configured.isEmpty() && lower.equals(configured)) {
            return lower.startsWith("192.168.")
                || lower.startsWith("10.")
                || lower.equals("127.0.0.1")
                || lower.equals("localhost")
                || lower.endsWith(".local");
        }
        return false;
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebView(WebView wv) {
        WebSettings ws = wv.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setBuiltInZoomControls(false);
        ws.setDisplayZoomControls(false);
        ws.setSupportZoom(false);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);
        ws.setAllowFileAccess(false);
        ws.setAllowContentAccess(false);
        ws.setCacheMode(WebSettings.LOAD_DEFAULT);
        ws.setUserAgentString(ws.getUserAgentString() + " FamilyHub/1.0");

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(wv, false);

        wv.addJavascriptInterface(new NativeBridge(), "FamilyHubNative");

        wv.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null) return true;
                String scheme = uri.getScheme();
                String host = uri.getHost();
                if (("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
                    && host != null
                    && host.equalsIgnoreCase(getConfiguredHubHost())) {
                    return false;
                }
                // Keep kiosk locked to the Family Hub origin
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                mainHandler.removeCallbacks(retryLoadRunnable);
                offlineBanner.setVisibility(View.GONE);
                CookieManager.getInstance().flush();
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                if (request != null && request.isForMainFrame()) {
                    offlineBanner.setVisibility(View.VISIBLE);
                    mainHandler.removeCallbacks(retryLoadRunnable);
                    mainHandler.postDelayed(retryLoadRunnable, 5000L);
                }
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                String failingUrl = error != null ? error.getUrl() : null;
                String host = failingUrl != null ? Uri.parse(failingUrl).getHost() : null;
                if (isTrustedLocalHost(host)) {
                    handler.proceed();
                } else {
                    handler.cancel();
                }
            }
        });

        wv.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                mainHandler.post(() -> {
                    Uri origin = request.getOrigin();
                    String host = origin != null ? origin.getHost() : null;
                    if (!isTrustedLocalHost(host)) {
                        request.deny();
                        return;
                    }
                    boolean wantsAudio = false;
                    for (String res : request.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                            wantsAudio = true;
                        }
                    }
                    if (!wantsAudio) {
                        request.deny();
                        return;
                    }
                    if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    } else {
                        pendingMicRequest = request;
                        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
                    }
                });
            }
        });
    }

    private void restoreScheduledWakeAlarm() {
        boolean enabled = prefs.getBoolean(KEY_NIGHT_ENABLED, true);
        String wakeHHMM = prefs.getString(KEY_NIGHT_END, "07:00");
        if (enabled) {
            scheduleNextWakeAlarm(wakeHHMM);
        } else {
            cancelWakeAlarm();
        }
    }

    private void scheduleNextWakeAlarm(String hhmm) {
        int[] parsed = parseHHMM(hhmm);
        if (parsed == null) return;

        Calendar next = Calendar.getInstance();
        next.set(Calendar.HOUR_OF_DAY, parsed[0]);
        next.set(Calendar.MINUTE, parsed[1]);
        next.set(Calendar.SECOND, 0);
        next.set(Calendar.MILLISECOND, 0);

        // If time already passed (or is within 30s), schedule for tomorrow
        if (next.getTimeInMillis() <= System.currentTimeMillis() + 30_000L) {
            next.add(Calendar.DAY_OF_YEAR, 1);
        }

        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        Intent wakeIntent = new Intent(this, WakeReceiver.class);
        wakeIntent.setAction(WakeReceiver.ACTION_WAKE_UP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent wakePi = PendingIntent.getBroadcast(this, WAKE_ALARM_REQUEST_CODE, wakeIntent, flags);

        Intent showIntent = new Intent(this, MainActivity.class);
        PendingIntent showPi = PendingIntent.getActivity(this, WAKE_ALARM_REQUEST_CODE + 1, showIntent, flags);

        try {
            // setAlarmClock wakes reliably even from Fire OS deep Doze
            AlarmManager.AlarmClockInfo info = new AlarmManager.AlarmClockInfo(next.getTimeInMillis(), showPi);
            am.setAlarmClock(info, wakePi);
        } catch (SecurityException e) {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.getTimeInMillis(), wakePi);
        }
    }

    private void cancelWakeAlarm() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        Intent wakeIntent = new Intent(this, WakeReceiver.class);
        wakeIntent.setAction(WakeReceiver.ACTION_WAKE_UP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent wakePi = PendingIntent.getBroadcast(this, WAKE_ALARM_REQUEST_CODE, wakeIntent, flags);
        am.cancel(wakePi);
    }

    private static int[] parseHHMM(String raw) {
        if (raw == null) return null;
        String[] parts = raw.trim().split(":");
        if (parts.length != 2) return null;
        try {
            int h = Integer.parseInt(parts[0]);
            int m = Integer.parseInt(parts[1]);
            if (h < 0 || h > 23 || m < 0 || m > 59) return null;
            return new int[]{h, m};
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private void openKioskSettingsDialog() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int) (18 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad / 2, pad, pad / 2);

        TextView label = new TextView(this);
        label.setText("Hub URL (HTTP :3456 or HTTPS :3443 for Mic):");
        box.addView(label);

        final EditText input = new EditText(this);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setText(getHubUrl());
        box.addView(input);

        String nightInfo = prefs.getBoolean(KEY_NIGHT_ENABLED, true)
            ? "Night wake alarm: " + prefs.getString(KEY_NIGHT_END, "07:00")
            : "Night mode disabled";
        TextView status = new TextView(this);
        status.setText("\n" + nightInfo + "\nTip: Tap top-left corner 5 times to open this menu.");
        status.setTextSize(12f);
        box.addView(status);

        new AlertDialog.Builder(this)
            .setTitle("Family Hub Kiosk")
            .setView(box)
            .setPositiveButton("Save & Reload", (d, w) -> {
                String url = input.getText().toString().trim();
                if (url.startsWith("http://") || url.startsWith("https://")) {
                    prefs.edit().putString(KEY_HUB_URL, url).apply();
                    if (webView != null) webView.loadUrl(url);
                } else {
                    Toast.makeText(this, "URL must start with http:// or https://", Toast.LENGTH_SHORT).show();
                }
            })
            .setNeutralButton("Android Settings", (d, w) -> {
                try {
                    startActivity(new Intent(Settings.ACTION_SETTINGS));
                } catch (Exception ignored) {
                }
            })
            .setNegativeButton(isNightSleeping ? "Wake Screen" : "Sleep Now", (d, w) -> {
                if (isNightSleeping) {
                    applyDayScreenFlags();
                    if (webView != null) {
                        webView.evaluateJavascript(
                            "window.dispatchEvent(new CustomEvent('familyhub-native-wake'));",
                            null
                        );
                    }
                } else {
                    applyNightSleepFlags();
                    scheduleNextWakeAlarm(prefs.getString(KEY_NIGHT_END, "07:00"));
                }
            })
            .show();
    }

    private final class NativeBridge {
        @JavascriptInterface
        public boolean isNativeKiosk() {
            return true;
        }

        @JavascriptInterface
        public String getAppVersion() {
            return "1.0.0";
        }

        @JavascriptInterface
        public void configureNightSchedule(final boolean enabled, final String startHHMM, final String endHHMM) {
            mainHandler.post(() -> {
                String cleanStart = parseHHMM(startHHMM) != null ? startHHMM.trim() : "22:00";
                String cleanEnd = parseHHMM(endHHMM) != null ? endHHMM.trim() : "07:00";
                prefs.edit()
                    .putBoolean(KEY_NIGHT_ENABLED, enabled)
                    .putString(KEY_NIGHT_START, cleanStart)
                    .putString(KEY_NIGHT_END, cleanEnd)
                    .apply();
                if (enabled) {
                    scheduleNextWakeAlarm(cleanEnd);
                } else {
                    cancelWakeAlarm();
                }
            });
        }

        @JavascriptInterface
        public void setNightMode(final boolean active, final String wakeTimeHHMM) {
            mainHandler.post(() -> {
                if (active) {
                    applyNightSleepFlags();
                    if (parseHHMM(wakeTimeHHMM) != null) {
                        prefs.edit().putString(KEY_NIGHT_END, wakeTimeHHMM.trim()).apply();
                        scheduleNextWakeAlarm(wakeTimeHHMM.trim());
                    }
                } else {
                    applyDayScreenFlags();
                }
            });
        }

        @JavascriptInterface
        public void setBrightness(final float level) {
            mainHandler.post(() -> {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                if (level < 0f) {
                    lp.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
                } else {
                    lp.screenBrightness = Math.max(0.01f, Math.min(1.0f, level));
                }
                getWindow().setAttributes(lp);
            });
        }

        @JavascriptInterface
        public void reload() {
            mainHandler.post(() -> {
                if (webView != null) webView.reload();
            });
        }

        @JavascriptInterface
        public void openSettings() {
            mainHandler.post(MainActivity.this::openKioskSettingsDialog);
        }
    }
}
