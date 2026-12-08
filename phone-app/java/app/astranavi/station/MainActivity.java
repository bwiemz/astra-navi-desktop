package app.astranavi.station;

import android.Manifest;
import android.animation.Animator;
import android.animation.AnimatorSet;
import android.animation.ObjectAnimator;
import android.animation.StateListAnimator;
import android.app.Activity;
import android.app.Dialog;
import android.app.NotificationManager;
import android.appwidget.AppWidgetManager;
import android.bluetooth.BluetoothDevice;
import android.content.ComponentName;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.LayerDrawable;
import android.graphics.drawable.StateListDrawable;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.provider.MediaStore;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.text.InputType;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.UnrecoverableKeyException;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The whole app: a window onto the page Astra Navi's desktop app serves on the home network.
 *
 * It does two things a browser does not. It remembers where she is, so there is no
 * address to type each time. And it trusts exactly one certificate, hers, recognised by
 * its fingerprint: the page opens without a warning when the PC that answers is the one
 * that was paired, and does not open at all when it is not.
 *
 * Nothing is kept here but her address, that fingerprint, what the page itself stores
 * (the pairing token) and, when the user has switched that on, a key that signs this
 * phone in to her, sealed behind the phone's own fingerprint or face check. The name and
 * password are never kept. The app asks for the network and for that check, nothing else.
 *
 * Whenever the app leaves the screen her page is told to sign out, so that whoever opens
 * the app next is asked again; and the app's window is kept out of screenshots and the
 * list of recent apps.
 */
public final class MainActivity extends Activity {
    static final String PREFS = "station";
    static final String KEY_ADDRESS = "address";
    static final String KEY_FINGERPRINT = "fingerprint";
    static final String KEY_ALERT_ENABLED = "alert_enabled";
    static final String KEY_ALERT_TOKEN = "alert_token";
    static final String KEY_SESSION_TOKEN = "session_token";
    static final String KEY_FRESH_AUTH_AT = "fresh_auth_at";
    static final String KEY_LAST_ALERT_ID = "last_alert_id";
    static final long FRESH_AUTH_MAX_AGE_MS = 5L * 60L * 1000L;
    static final String EXTRA_START_VOICE = "app.astranavi.station.START_VOICE";
    static final String ACTION_OPEN_COMPANION_SETTINGS = "app.astranavi.station.COMPANION_SETTINGS";
    static final String ACTION_OPEN_OFFLINE_CHAT = "app.astranavi.station.OFFLINE_CHAT";
    static final String ACTION_NATIVE_PTT = "app.astranavi.station.NATIVE_PTT";
    static final String ACTION_PIN_STATUS_WIDGET = "app.astranavi.station.PIN_STATUS_WIDGET";
    static final String ACTION_CLAIM_HANDOFF = "app.astranavi.station.CLAIM_HANDOFF";
    static final String ACTION_BIOMETRIC_STEP_UP = "app.astranavi.station.BIOMETRIC_STEP_UP";
    static final String ACTION_QR_PAIR_RESULT = "app.astranavi.station.QR_PAIR_RESULT";
    static final String EXTRA_OFFLINE_PROMPT = "app.astranavi.station.OFFLINE_PROMPT";
    static final String EXTRA_PTT_PROMPT = "app.astranavi.station.PTT_PROMPT";
    static final String EXTRA_HANDOFF_TICKET_ID = "app.astranavi.station.HANDOFF_TICKET_ID";
    static final String EXTRA_HANDOFF_NOTIFY_ID = "app.astranavi.station.HANDOFF_NOTIFY_ID";
    private static final Pattern HANDOFF_TICKET_ID = Pattern.compile("^[A-Za-z0-9_-]{8,96}$");
    private static final String KEY_OUTBOX = "native_outbox";
    private static final String KEY_ALLOW_CAPTURE_DEBUG = "allow_capture_for_debug";
    private static final Pattern DEVICE_TOKEN = Pattern.compile("^[A-Za-z0-9_-]{20,100}$");
    private static final int MAX_OUTBOX = 20;
    private static final int VOICE_RATE = 16000;
    private static final int MAX_VOICE_PCM_BYTES = 1_920_000;
    private static final int REQ_RECORD_AUDIO = 101;
    private static final int REQ_POST_NOTIFICATIONS = 102;
    private static final int REQ_CAMERA = 103;
    private static final int REQ_CAMERA_CAPTURE = 104;
    private static final int REQ_WEB_MEDIA_PERMS = 105;
    private static final int REQ_PRESENCE_PERMS = 106;
    private static final int REQ_QR_SCAN = 107;
    private static final int MAX_CAMERA_UPLOAD_BYTES = 2 * 1024 * 1024;

    /** A SHA-256 fingerprint as 64 hex digits. */
    private static final Pattern FINGERPRINT = Pattern.compile("^[0-9A-F]{64}$");
    /** The one-time code that carries a pairing over from the browser. */
    private static final Pattern CODE = Pattern.compile("^[A-Za-z0-9_-]{6,64}$");

    /** Where the key that seals the sign-in key lives: in the phone's own keystore, never in a file. */
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String SEAL_ALIAS = "station-unlock";
    /** The sign-in key as sealed, and what its sealing started from; both useless without the check. */
    private static final String KEY_SEALED = "unlock.sealed";
    private static final String KEY_SEAL_START = "unlock.start";
    /** The key her PC hands out for signing in by the phone's own check. */
    private static final Pattern UNLOCK_KEY = Pattern.compile("^[A-Za-z0-9_-]{40,50}$");

    private SharedPreferences prefs;
    private FrameLayout root;
    private WebView web;
    /** A pairing code handed over by a link, used on the next load and then forgotten. */
    private String pendingCode;
    /** A PC-lock handoff ticket ID waiting to be claimed once her pinned page is ready. */
    private String pendingHandoffTicketId;
    /** The question on screen, if any, so it can be taken down with the app. */
    private Dialog asking;
    /** The screen of this app's own that is up, if one is, so it can be drawn again. */
    private Runnable screen;
    /** Whether the phone was in its dark mode when the colours were last read. */
    private boolean night;
    /** The phone's fingerprint or face check, while it is up, so it can be taken down. */
    private CancellationSignal checking;
    /** Ends the check that is up as not passed, telling whoever asked for it; null when none is up. */
    private Runnable endChecking;
    /** The app has been off the screen since her page was last told it was in front. */
    private boolean wasAway;
    private final Object outboxLock = new Object();
    private AudioRecord voiceRecorder;
    private Thread voiceThread;
    private volatile boolean voiceActive;
    private ByteArrayOutputStream voicePcm;
    private WebView voiceTargetPage;
    private boolean pendingVoiceStart;
    private String pendingCameraRequestId;
    private String pendingCameraOrigin;
    private String pendingCameraBearer;
    private WebView pendingCameraPage;
    private boolean cameraCaptureInFlight;
    private NsdManager nsdManager;
    private NsdManager.DiscoveryListener nsdDiscovery;
    private PermissionRequest pendingWebPermRequest;
    private String[] pendingWebPermResources;
    private ConnectivityManager.NetworkCallback presenceNetCallback;
    private PresenceReceiver dynamicBtReceiver;
    private volatile boolean offlineGenerating;
    private final PttSpeechHelper pttSpeechHelper = new PttSpeechHelper();
    private volatile boolean pttInFlight;
    private boolean pttBannerVisible;
    private String pttBannerStateText = "";
    private String pttBannerReplyText = "";
    private AstraFaceRenderer.Expression pttBannerExpr = AstraFaceRenderer.Expression.HAPPY_CALM;
    private LinearLayout pttOverlayBanner;
    private TextView pttOverlayStateView;
    private TextView pttOverlayReplyView;
    private Button pttOverlaySpeakBtn;
    private ImageView pttOverlayFaceView;
    private boolean nativePttRecording;
    private OpusVoiceStreamClient opusStreamClient;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences(PREFS, MODE_PRIVATE);
        final String alertToken = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
        TokenVault.getToken(prefs, KEY_SESSION_TOKEN);
        if (prefs.getBoolean(KEY_ALERT_ENABLED, false)
                && alertToken != null
                && prefs.getString(KEY_ADDRESS, null) != null
                && prefs.getString(KEY_FINGERPRINT, null) != null) {
            AlertPollerService.schedule(this);
        }
        if (CompanionStateStore.isPresenceEnabled(this)
                && alertToken != null
                && prefs.getString(KEY_ADDRESS, null) != null
                && prefs.getString(KEY_FINGERPRINT, null) != null) {
            PresenceMonitorService.schedule(this);
        }
        registerPresenceMonitors();
        // Her words and the sign-in screen stay out of screenshots, screen recordings and
        // the picture of this app in the list of recent ones.
        if (!prefs.getBoolean(KEY_ALLOW_CAPTURE_DEBUG, false)) {
            getWindow().setFlags(
                    WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        }
        night = getResources().getBoolean(R.bool.night);
        root = new FrameLayout(this);
        configureWindowInsets();
        root.setBackgroundColor(getColor(R.color.page));
        setContentView(root);
        paintBars();
        noteVoiceIntent(getIntent());
        noteHandoffIntent(getIntent());
        if (!handleCompanionIntent(getIntent()) && !takeLink(getIntent())) render();
    }

    @SuppressWarnings("deprecation")
    private void configureWindowInsets() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((View v, WindowInsets windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                        WindowInsets.Type.systemBars()
                                | WindowInsets.Type.displayCutout()
                                | WindowInsets.Type.ime());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            root.setFitsSystemWindows(true);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        noteVoiceIntent(intent);
        boolean hasHandoff = noteHandoffIntent(intent);
        if (handleCompanionIntent(intent)) return;
        if (takeLink(intent)) return;
        if (hasHandoff) {
            String at = address();
            if (web != null && at != null && herPage(web, "https://" + at)) {
                dispatchPendingHandoff(web);
            } else {
                render();
            }
            return;
        }
        if (pendingVoiceStart && web != null) {
            String pinned = prefs.getString(KEY_FINGERPRINT, null);
            if (pinned != null) {
                pendingVoiceStart = false;
                startVoiceNow(web);
            }
        }
    }

    private boolean handleCompanionIntent(Intent intent) {
        if (intent == null || intent.getAction() == null) return false;
        String action = intent.getAction();
        if (ACTION_OPEN_COMPANION_SETTINGS.equals(action)) {
            showCompanionSettings();
            return true;
        }
        if (ACTION_OPEN_OFFLINE_CHAT.equals(action)) {
            String prompt = intent.getStringExtra(EXTRA_OFFLINE_PROMPT);
            intent.removeExtra(EXTRA_OFFLINE_PROMPT);
            showOfflineChat(prompt);
            return true;
        }
        if (ACTION_NATIVE_PTT.equals(action)) {
            String prompt = intent.getStringExtra(EXTRA_PTT_PROMPT);
            intent.removeExtra(EXTRA_PTT_PROMPT);
            showNativePtt(prompt);
            return true;
        }
        if (ACTION_PIN_STATUS_WIDGET.equals(action)) {
            requestPinStatusWidget();
            showCompanionSettings();
            return true;
        }
        if (ACTION_BIOMETRIC_STEP_UP.equals(action)) {
            String nonce = intent.getStringExtra(ApprovalActionReceiver.EXTRA_STEP_UP_NONCE);
            boolean isRecovery =
                    intent.getBooleanExtra(ApprovalActionReceiver.EXTRA_IS_RECOVERY, false);
            String proposalId = intent.getStringExtra(ApprovalActionReceiver.EXTRA_PROPOSAL_ID);
            String approvalId = intent.getStringExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID);
            String targetId =
                    isRecovery
                            ? (proposalId != null && !proposalId.trim().isEmpty()
                                    ? proposalId.trim()
                                    : approvalId)
                            : approvalId;
            boolean hasAllow = intent.hasExtra(ApprovalActionReceiver.EXTRA_ALLOW);
            boolean allow = intent.getBooleanExtra(ApprovalActionReceiver.EXTRA_ALLOW, false);
            int notifyId = intent.getIntExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID, 0);
            intent.removeExtra(ApprovalActionReceiver.EXTRA_STEP_UP_NONCE);
            intent.removeExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID);
            intent.removeExtra(ApprovalActionReceiver.EXTRA_PROPOSAL_ID);
            intent.removeExtra(ApprovalActionReceiver.EXTRA_IS_RECOVERY);
            intent.removeExtra(ApprovalActionReceiver.EXTRA_ALLOW);
            intent.removeExtra(ApprovalActionReceiver.EXTRA_NOTIFY_ID);
            if (!consumeValidStepUpNonce(nonce, targetId, isRecovery, hasAllow, allow)) {
                Log.w("AstraApproval", "Rejected unauthenticated ACTION_BIOMETRIC_STEP_UP intent");
                return false;
            }
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.cancel(ApprovalActionReceiver.STEP_UP_NOTIFY_ID);
            render();
            runNativeBiometricStepUpForApproval(targetId, isRecovery, allow, notifyId);
            return true;
        }
        if (ACTION_QR_PAIR_RESULT.equals(action)) {
            String payload = intent.getStringExtra(QrScannerActivity.EXTRA_QR_PAYLOAD);
            String nonce = intent.getStringExtra(QrScannerActivity.EXTRA_QR_NONCE);
            intent.removeExtra(QrScannerActivity.EXTRA_QR_PAYLOAD);
            intent.removeExtra(QrScannerActivity.EXTRA_QR_NONCE);
            if (!consumeValidQrScanNonce(nonce)) {
                Log.w("AstraQrScanner", "Rejected unauthenticated ACTION_QR_PAIR_RESULT intent");
                return false;
            }
            handleScannedQrPayload(payload);
            return true;
        }
        return false;
    }

    private boolean consumeValidQrScanNonce(String nonce) {
        String storedNonce = prefs.getString(QrScannerActivity.KEY_PENDING_QR_NONCE, null);
        long expiresAt = prefs.getLong(QrScannerActivity.KEY_PENDING_QR_EXPIRES_AT, 0L);
        prefs.edit()
                .remove(QrScannerActivity.KEY_PENDING_QR_NONCE)
                .remove(QrScannerActivity.KEY_PENDING_QR_EXPIRES_AT)
                .commit();
        if (nonce == null
                || nonce.isEmpty()
                || storedNonce == null
                || storedNonce.isEmpty()
                || expiresAt <= System.currentTimeMillis()) {
            return false;
        }
        return MessageDigest.isEqual(
                nonce.getBytes(StandardCharsets.UTF_8),
                storedNonce.getBytes(StandardCharsets.UTF_8));
    }

    private void handleScannedQrPayload(String payload) {
        PrivateMeshValidator.ParseResult parsed =
                PrivateMeshValidator.parsePairMeshDeepLink(payload);
        if (!parsed.ok) {
            Log.w("AstraMesh", "Rejected scanned QR pair-mesh payload: " + parsed.error);
            render();
            showMeshRejectedDialog(parsed.error);
            return;
        }
        confirmMeshPairing(parsed.target, null);
    }

    @SuppressWarnings("deprecation")
    private void launchQrScanner() {
        cameraCaptureInFlight = true;
        try {
            startActivityForResult(new Intent(this, QrScannerActivity.class), REQ_QR_SCAN);
        } catch (RuntimeException err) {
            cameraCaptureInFlight = false;
            Log.w("AstraQrScanner", "Unable to launch QrScannerActivity");
        }
    }

    /**
     * Verifies and consumes the single-use SecureRandom step-up nonce minted by non-exported
     * ApprovalActionReceiver. Fails closed and immediately clears the stored record on read so
     * third-party apps cannot forge or replay ACTION_BIOMETRIC_STEP_UP on exported MainActivity.
     */
    private boolean consumeValidStepUpNonce(
            String nonce, String targetId, boolean isRecovery, boolean hasAllow, boolean allow) {
        String storedNonce = prefs.getString(ApprovalActionReceiver.KEY_PENDING_STEP_UP_NONCE, null);
        String storedId =
                prefs.getString(ApprovalActionReceiver.KEY_PENDING_STEP_UP_APPROVAL_ID, null);
        boolean storedIsRecovery =
                prefs.getBoolean(ApprovalActionReceiver.KEY_PENDING_STEP_UP_IS_RECOVERY, false);
        boolean hasStoredAllow = prefs.contains(ApprovalActionReceiver.KEY_PENDING_STEP_UP_ALLOW);
        boolean storedAllow =
                prefs.getBoolean(ApprovalActionReceiver.KEY_PENDING_STEP_UP_ALLOW, false);
        long expiresAt = prefs.getLong(ApprovalActionReceiver.KEY_PENDING_STEP_UP_EXPIRES_AT, 0L);
        // Single-use: purge immediately on read to prevent replay or repeated guessing.
        ApprovalActionReceiver.clearPendingStepUp(prefs);

        boolean validId =
                targetId != null
                        && (isRecovery
                                ? ApprovalActionReceiver.PROPOSAL_ID.matcher(targetId).matches()
                                : targetId.matches("^[A-Za-z0-9_-]{16,40}$"));
        if (nonce == null
                || nonce.isEmpty()
                || storedNonce == null
                || storedNonce.isEmpty()
                || isRecovery != storedIsRecovery
                || !hasAllow
                || !hasStoredAllow
                || allow != storedAllow
                || !validId
                || !targetId.equals(storedId)
                || expiresAt <= System.currentTimeMillis()) {
            return false;
        }
        return MessageDigest.isEqual(
                nonce.getBytes(StandardCharsets.UTF_8),
                storedNonce.getBytes(StandardCharsets.UTF_8));
    }

    private boolean noteHandoffIntent(Intent intent) {
        if (intent == null) return false;
        String ticketId = intent.getStringExtra(EXTRA_HANDOFF_TICKET_ID);
        if (ticketId == null) return false;
        intent.removeExtra(EXTRA_HANDOFF_TICKET_ID);
        int notifyId = intent.getIntExtra(EXTRA_HANDOFF_NOTIFY_ID, AlertPollerService.HANDOFF_NOTIFY_ID);
        intent.removeExtra(EXTRA_HANDOFF_NOTIFY_ID);
        String trimmed = ticketId.trim();
        if (!HANDOFF_TICKET_ID.matcher(trimmed).matches()) return false;
        pendingHandoffTicketId = trimmed;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) {
            nm.cancel(notifyId);
            nm.cancel(AlertPollerService.HANDOFF_NOTIFY_ID);
        }
        CompanionStateStore.clearPendingHandoff(this);
        Log.i("AstraHandoff", "Queued handoff ticket from intent ticketId=" + trimmed);
        return true;
    }

    private void dispatchPendingHandoff(WebView page) {
        String ticketId = pendingHandoffTicketId;
        if (ticketId == null || page == null) return;
        String at = address();
        if (at == null || !herPage(page, "https://" + at)) return;
        pendingHandoffTicketId = null;
        CompanionStateStore.clearPendingHandoff(this);
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(AlertPollerService.HANDOFF_NOTIFY_ID);
        String quoted = JSONObject.quote(ticketId);
        String encoded = JSONObject.quote(Uri.encode(ticketId));
        tell(
                page,
                "(function(){if(window.AstraStationBridge&&typeof window.AstraStationBridge.claimHandoff==='function'){"
                        + "window.AstraStationBridge.claimHandoff("
                        + quoted
                        + ");}else{location.hash='handoff='+"
                        + encoded
                        + ";}})()");
        Log.i("AstraHandoff", "Dispatched handoff claim to WebView ticketId=" + ticketId);
    }

    private void requestPinStatusWidget() {
        AppWidgetManager mgr = getSystemService(AppWidgetManager.class);
        if (mgr != null && mgr.isRequestPinAppWidgetSupported()) {
            mgr.requestPinAppWidget(
                    new ComponentName(this, AstraStatusWidgetProvider.class), null, null);
        }
    }

    private void registerPresenceMonitors() {
        try {
            ConnectivityManager cm = getSystemService(ConnectivityManager.class);
            if (cm != null && presenceNetCallback == null) {
                ConnectivityManager.NetworkCallback cb =
                        new ConnectivityManager.NetworkCallback() {
                            @Override
                            public void onAvailable(Network network) {
                                if (CompanionStateStore.isPresenceEnabled(MainActivity.this)) {
                                    PresenceMonitorService.evaluateAsync(MainActivity.this, false);
                                }
                                if (OfflineTurnQueue.pendingCount(MainActivity.this) > 0) {
                                    OfflineSyncManager.syncNowAsync(MainActivity.this, null);
                                }
                            }

                            @Override
                            public void onLost(Network network) {
                                if (CompanionStateStore.isPresenceEnabled(MainActivity.this)) {
                                    PresenceMonitorService.evaluateAsync(MainActivity.this, false);
                                }
                            }
                        };
                cm.registerDefaultNetworkCallback(cb);
                presenceNetCallback = cb;
            }
        } catch (Exception ignored) {
            // Best-effort network observer
        }
        try {
            if (dynamicBtReceiver == null) {
                PresenceReceiver receiver = new PresenceReceiver();
                IntentFilter filter = new IntentFilter();
                filter.addAction(BluetoothDevice.ACTION_ACL_CONNECTED);
                filter.addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    registerReceiver(receiver, filter, RECEIVER_NOT_EXPORTED);
                } else {
                    registerReceiver(receiver, filter);
                }
                dynamicBtReceiver = receiver;
            }
        } catch (Exception ignored) {
            // Best-effort Bluetooth ACL observer
        }
    }

    private void unregisterPresenceMonitors() {
        ConnectivityManager.NetworkCallback cb = presenceNetCallback;
        presenceNetCallback = null;
        if (cb != null) {
            try {
                ConnectivityManager cm = getSystemService(ConnectivityManager.class);
                if (cm != null) cm.unregisterNetworkCallback(cb);
            } catch (Exception ignored) {
                // already unregistered
            }
        }
        PresenceReceiver receiver = dynamicBtReceiver;
        dynamicBtReceiver = null;
        if (receiver != null) {
            try {
                unregisterReceiver(receiver);
            } catch (Exception ignored) {
                // already unregistered
            }
        }
    }

    private void noteVoiceIntent(Intent intent) {
        if (intent != null && intent.getBooleanExtra(EXTRA_START_VOICE, false)) {
            intent.removeExtra(EXTRA_START_VOICE);
            pendingVoiceStart = true;
        }
    }

    /**
     * The phone went into or out of its dark mode while the app was open. The app is not
     * started again for that (her page would lose its place), so what was coloured for
     * the old mode is coloured again here.
     */
    @Override
    public void onConfigurationChanged(Configuration now) {
        super.onConfigurationChanged(now);
        boolean dark = getResources().getBoolean(R.bool.night);
        if (dark == night) return;
        night = dark;
        paintBars();
        root.setBackgroundColor(getColor(R.color.page));
        if (web != null) web.setBackgroundColor(getColor(R.color.page));
        else if (screen != null && (asking == null || !asking.isShowing())) screen.run();
    }

    /**
     * Colours the phone's own two bars as the theme does when the app starts. These calls
     * are marked as on their way out from Android 15, for apps that target it and draw
     * behind the bars; this one targets Android 14, where they are still the way to do
     * it, and on Android 10 the older flag is the only way to darken the bottom bar's icons.
     */
    @SuppressWarnings("deprecation")
    private void paintBars() {
        Window window = getWindow();
        window.setStatusBarColor(getColor(R.color.top));
        window.setNavigationBarColor(getColor(R.color.card));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController bars = window.getInsetsController();
            if (bars != null) {
                int light = WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                bars.setSystemBarsAppearance(night ? 0 : light, light);
            }
        } else {
            View decor = window.getDecorView();
            int flags = decor.getSystemUiVisibility();
            int light = View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            decor.setSystemUiVisibility(night ? flags & ~light : flags | light);
        }
    }

    /**
     * The app has left the screen. Her page is told to sign out, so that whoever opens the
     * app next has to be let in again. (The phone's own check does not count as leaving:
     * it is drawn over the app, which stays where it is.)
     */
    @Override
    protected void onStop() {
        stopNsdDiscovery();
        denyPendingWebPermission();
        cancelVoiceNow();
        stopOpusVoiceStream();
        pttSpeechHelper.stop();
        endCheck();
        // Returning from the system camera intent for a single scoped borrow must keep the
        // signed-in session alive just long enough to upload that frame; any other exit locks.
        if (!cameraCaptureInFlight) {
            wasAway = true;
            if (web != null) {
                web.evaluateJavascript("window.astraNaviLock && window.astraNaviLock()", null);
            }
        }
        super.onStop();
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (wasAway && web != null) {
            web.evaluateJavascript("window.astraNaviShown && window.astraNaviShown()", null);
        }
        wasAway = false;
    }

    @Override
    protected void onDestroy() {
        unregisterPresenceMonitors();
        stopNsdDiscovery();
        denyPendingWebPermission();
        cancelVoiceNow();
        stopOpusVoiceStream();
        pttSpeechHelper.shutdown();
        endCheck();
        if (asking != null) asking.dismiss();
        asking = null;
        dropWeb();
        super.onDestroy();
    }

    /** True while the app is still there to be drawn on. */
    private boolean alive() {
        return !isFinishing() && !isDestroyed();
    }

    /**
     * True for an address on a home network (or a private mesh), with real numbers in
     * it. She is only ever served from such an address, so nothing else is accepted,
     * typed or linked.
     */
    static boolean isHomeAddress(String at) {
        return PrivateMeshValidator.isAllowedPrivateAuthority(at);
    }

    static boolean isFreshAuthValid(SharedPreferences p) {
        if (p == null) return false;
        long freshAt = p.getLong(KEY_FRESH_AUTH_AT, 0L);
        return freshAt > 0L && (System.currentTimeMillis() - freshAt) <= FRESH_AUTH_MAX_AGE_MS;
    }

    private String address() {
        return prefs.getString(KEY_ADDRESS, null);
    }

    private void render() {
        if (address() == null) showSetup();
        else showStation();
    }

    // ---------------------------------------------------------------- the link from her page

    /**
     * Handles astranavi://station?at=…&fp=…&code=… and astranavi://pair-mesh?addr=…&fp=…&token=…&mesh=….
     * Returns true when the link was handled (or is showing a confirmation/rejection dialog), so the
     * caller does not also draw the ordinary screen on top of it.
     */
    private boolean takeLink(Intent intent) {
        Uri link = intent == null ? null : intent.getData();
        String scheme = link == null ? null : link.getScheme();
        if (link == null || (!"astranavi".equals(scheme) && !"aichan".equals(scheme))) {
            return false;
        }
        String host = link.getHost();
        if ("pair-mesh".equals(host)) {
            // Clear immediately so rotation/recreation never replays an external deep link.
            intent.setData(null);
            PrivateMeshValidator.ParseResult parsed = PrivateMeshValidator.parsePairMeshUri(link);
            if (!parsed.ok) {
                Log.w("AstraMesh", "Rejected invalid pair-mesh link: " + parsed.error);
                render();
                showMeshRejectedDialog(parsed.error);
                return true;
            }
            // Security: ALWAYS require explicit user confirmation showing endpoint, mesh type,
            // and truncated cert fingerprint — never silently overwrite an existing Station pairing.
            confirmMeshPairing(parsed.target, null);
            return true;
        }
        if (!"station".equals(host)) {
            return false;
        }
        // The link has been read; it must not be acted on again if the screen is rebuilt.
        intent.setData(null);
        final String at = link.getQueryParameter("at");
        final String print = upper(link.getQueryParameter("fp"));
        final String code = link.getQueryParameter("code");
        if (!isHomeAddress(at) || print == null || !FINGERPRINT.matcher(print).matches()) {
            return false;
        }
        final String carried = code != null && CODE.matcher(code).matches() ? code : null;
        if (at.equals(address()) && print.equals(prefs.getString(KEY_FINGERPRINT, null))) {
            // The PC this app already knows: nothing to decide.
            adopt(at, print, carried);
            return true;
        }
        // Any page or app on the phone can fire such a link. This app is only ever pointed
        // at a PC, the first time or any other, with a yes from whoever is holding it.
        ask(R.string.link_before, R.string.link_after, at, print, () -> {
            WebStorage.getInstance().deleteAllData();
            adopt(at, print, carried);
        }, this::render);
        return true;
    }

    private void showMeshRejectedDialog(final String reason) {
        if (!alive()) return;
        if (asking != null) asking.dismiss();
        final Dialog notice = new Dialog(this);
        notice.requestWindowFeature(Window.FEATURE_NO_TITLE);
        notice.setCancelable(true);

        LinearLayout panel = panel();
        panel.addView(words(getString(R.string.mesh_rejected_title), 22f, true));
        panel.addView(words(reason == null ? "Invalid private mesh link." : reason, 15f, false));
        Button dismiss = button(R.string.trust_no, true);
        dismiss.setOnClickListener((View v) -> notice.dismiss());
        panel.addView(dismiss);

        FrameLayout.LayoutParams place = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(dp(18), dp(18), dp(18), dp(18));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(panel, place);
        notice.setContentView(scroll);
        Window window = notice.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        asking = notice;
        notice.show();
        if (window != null) {
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
    }

    /**
     * Explicit confirmation dialog for Tailscale / WireGuard Private Mesh pairing.
     * Displays endpoint, mesh type, truncated cert fingerprint, and replacement warning when an
     * existing Station is already paired; runs a live pinned-TLS reachability check before saving.
     */
    private void confirmMeshPairing(
            final PrivateMeshValidator.MeshTarget target, final TextView inlineStatus) {
        if (!alive() || target == null) return;
        if (asking != null) asking.dismiss();
        final Dialog question = new Dialog(this);
        question.requestWindowFeature(Window.FEATURE_NO_TITLE);
        question.setCancelable(false);
        question.setCanceledOnTouchOutside(false);

        final String meshLabel =
                "tailscale".equals(target.meshType) ? "Tailscale" : "WireGuard";
        LinearLayout panel = panel();
        panel.addView(words(getString(R.string.mesh_confirm_title), 22f, true));
        panel.addView(
                words(
                        getString(R.string.mesh_confirm_before, meshLabel, target.httpsUrl),
                        15f,
                        false));
        panel.addView(ending(target.fingerprint));
        String existingAddr = address();
        if (existingAddr != null && !existingAddr.isEmpty()) {
            TextView replaceWarn =
                    words(getString(R.string.mesh_confirm_replace, existingAddr), 14f, true);
            replaceWarn.setTextColor(getColor(R.color.ink));
            replaceWarn.setBackground(box(getColor(R.color.blush), 2f));
            replaceWarn.setPadding(dp(10), dp(8), dp(10), dp(8));
            LinearLayout.LayoutParams warnLp =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.WRAP_CONTENT);
            warnLp.setMargins(0, 0, 0, dp(10));
            panel.addView(replaceWarn, warnLp);
        }
        panel.addView(words(getString(R.string.mesh_confirm_after), 15f, false));
        if ("tailscale".equals(target.meshType)
                && !PrivateMeshValidator.isActiveVpnTransport(this)) {
            TextView vpnHint = words(getString(R.string.mesh_vpn_hint), 14f, true);
            vpnHint.setTextColor(getColor(R.color.ink));
            vpnHint.setBackground(box(getColor(R.color.sun), 2f));
            vpnHint.setPadding(dp(10), dp(8), dp(10), dp(8));
            LinearLayout.LayoutParams hintLp =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.WRAP_CONTENT);
            hintLp.setMargins(0, 0, 0, dp(10));
            panel.addView(vpnHint, hintLp);
        }

        final TextView probeStatus = words("", 14f, true);
        probeStatus.setVisibility(View.GONE);
        panel.addView(probeStatus);

        final boolean[] busy = {false};
        final Button trustBtn = button(R.string.mesh_confirm_yes, true);
        final Button cancelBtn = button(R.string.trust_no, false);
        trustBtn.setOnClickListener(
                (View v) -> {
                    if (busy[0]) return;
                    busy[0] = true;
                    trustBtn.setEnabled(false);
                    probeStatus.setText("Verifying pinned TLS over " + meshLabel + "…");
                    probeStatus.setVisibility(View.VISIBLE);
                    Thread t =
                            new Thread(
                                    () -> {
                                        String existingBearer =
                                                target.authority.equals(address())
                                                                && target.fingerprint.equals(
                                                                        prefs.getString(
                                                                                KEY_FINGERPRINT,
                                                                                null))
                                                        ? TokenVault.getToken(
                                                                prefs, KEY_ALERT_TOKEN)
                                                        : null;
                                        String pairedToken = null;
                                        PinnedTls.ProbeResult probe = null;
                                        if (target.token != null && !target.token.isEmpty()) {
                                            HttpsURLConnection pairConn = null;
                                            try {
                                                pairConn =
                                                        PinnedTls.openPinned(
                                                                target.authority,
                                                                target.fingerprint,
                                                                "/pair");
                                                pairConn.setConnectTimeout(5_000);
                                                pairConn.setReadTimeout(7_000);
                                                pairConn.setRequestMethod("POST");
                                                pairConn.setDoOutput(true);
                                                pairConn.setRequestProperty(
                                                        "Content-Type", "application/json");
                                                pairConn.setRequestProperty(
                                                        "Accept", "application/json");
                                                String devName =
                                                        Build.MODEL != null
                                                                        && !Build.MODEL.trim()
                                                                                .isEmpty()
                                                                ? Build.MODEL.trim()
                                                                : "Android Phone";
                                                byte[] body =
                                                        new JSONObject()
                                                                .put("code", target.token)
                                                                .put("name", devName)
                                                                .toString()
                                                                .getBytes(StandardCharsets.UTF_8);
                                                pairConn.setFixedLengthStreamingMode(body.length);
                                                try (OutputStream out =
                                                        pairConn.getOutputStream()) {
                                                    out.write(body);
                                                }
                                                int status = pairConn.getResponseCode();
                                                if (status >= 200 && status < 300) {
                                                    JSONObject resp =
                                                            new JSONObject(
                                                                    readStreamFully(
                                                                            pairConn
                                                                                    .getInputStream()));
                                                    String candidate =
                                                            resp.optString("token", "").trim();
                                                    if (DEVICE_TOKEN.matcher(candidate).matches()) {
                                                        pairedToken = candidate;
                                                        probe =
                                                                new PinnedTls.ProbeResult(
                                                                        true,
                                                                        true,
                                                                        status,
                                                                        "Pinned TLS paired (HTTP "
                                                                                + status
                                                                                + ")");
                                                    }
                                                }
                                            } catch (Exception err) {
                                                Log.w(
                                                        "AstraMesh",
                                                        "Pinned /pair attempt fell back to probe err="
                                                                + err.getClass().getSimpleName());
                                            } finally {
                                                if (pairConn != null) pairConn.disconnect();
                                            }
                                        }
                                        if (probe == null) {
                                            probe =
                                                    PinnedTls.probeReachability(
                                                            target.authority,
                                                            target.fingerprint,
                                                            existingBearer);
                                        }
                                        final PinnedTls.ProbeResult finalProbe = probe;
                                        final String sealedPairedToken = pairedToken;
                                        Log.i(
                                                "AstraMesh",
                                                "Mesh probe endpoint="
                                                        + target.authority
                                                        + " mesh="
                                                        + target.meshType
                                                        + " reachable="
                                                        + finalProbe.reachable
                                                        + " tlsPinned="
                                                        + finalProbe.tlsPinned
                                                        + " paired="
                                                        + (sealedPairedToken != null)
                                                        + " status="
                                                        + finalProbe.httpStatus);
                                        root.post(
                                                () -> {
                                                    busy[0] = false;
                                                    if (!alive()) return;
                                                    if (finalProbe.reachable
                                                            && finalProbe.tlsPinned) {
                                                        question.dismiss();
                                                        boolean switching =
                                                                !target.authority.equals(address())
                                                                        || !target.fingerprint
                                                                                .equals(
                                                                                        prefs
                                                                                                .getString(
                                                                                                        KEY_FINGERPRINT,
                                                                                                        null));
                                                        if (switching) {
                                                            WebStorage.getInstance()
                                                                    .deleteAllData();
                                                        }
                                                        prefs.edit()
                                                                .putString(
                                                                        CompanionStateStore
                                                                                .KEY_MESH_TYPE,
                                                                        target.meshType)
                                                                .apply();
                                                        if (inlineStatus != null) {
                                                            inlineStatus.setText(
                                                                    "Verified "
                                                                            + meshLabel
                                                                            + " mesh ("
                                                                            + finalProbe.detail
                                                                            + ")");
                                                        }
                                                        adopt(
                                                                target.authority,
                                                                target.fingerprint,
                                                                sealedPairedToken != null
                                                                        ? null
                                                                        : target.token);
                                                        if (sealedPairedToken != null
                                                                && TokenVault.putToken(
                                                                        prefs,
                                                                        KEY_ALERT_TOKEN,
                                                                        sealedPairedToken)) {
                                                            prefs.edit()
                                                                    .putBoolean(
                                                                            KEY_ALERT_ENABLED, true)
                                                                    .apply();
                                                            AlertPollerService.schedule(
                                                                    MainActivity.this);
                                                            Log.i(
                                                                    "AstraMesh",
                                                                    "Sealed paired mesh bearer token into TokenVault");
                                                        }
                                                    } else {
                                                        trustBtn.setEnabled(true);
                                                        probeStatus.setText(
                                                                "Pinned TLS check failed: "
                                                                        + finalProbe.detail);
                                                        if (inlineStatus != null) {
                                                            inlineStatus.setText(
                                                                    "Mesh verification failed: "
                                                                            + finalProbe.detail);
                                                        }
                                                    }
                                                });
                                    },
                                    "astra-mesh-probe");
                    t.setDaemon(true);
                    t.start();
                });
        cancelBtn.setOnClickListener(
                (View v) -> {
                    question.dismiss();
                    if (inlineStatus == null) render();
                });
        panel.addView(trustBtn);
        panel.addView(cancelBtn);

        FrameLayout.LayoutParams place = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(dp(18), dp(18), dp(18), dp(18));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(panel, place);
        question.setContentView(scroll);
        Window window = question.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        asking = question;
        question.show();
        if (window != null) {
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
    }

    /**
     * Puts up the one question this app asks: is the PC at this address, with this
     * certificate, hers? Nothing but its two buttons answers it: not a tap beside it and
     * not the back button. Each button answers once.
     */
    private void ask(int before, int after, String at, String print, Runnable yes, Runnable no) {
        if (!alive()) return;
        if (asking != null) asking.dismiss();
        final Dialog question = new Dialog(this);
        question.requestWindowFeature(Window.FEATURE_NO_TITLE);
        question.setCancelable(false);
        question.setCanceledOnTouchOutside(false);

        LinearLayout panel = panel();
        panel.addView(words(getString(R.string.trust_title), 24f, true));
        panel.addView(words(getString(before, at), 16f, false));
        panel.addView(ending(print));
        panel.addView(words(getString(after), 16f, false));
        final boolean[] answered = {false};
        Button match = button(R.string.trust_yes, true);
        match.setOnClickListener((View view) -> {
            if (answered[0]) return;
            answered[0] = true;
            question.dismiss();
            yes.run();
        });
        panel.addView(match);
        Button cancel = button(R.string.trust_no, false);
        cancel.setOnClickListener((View view) -> {
            if (answered[0]) return;
            answered[0] = true;
            question.dismiss();
            no.run();
        });
        panel.addView(cancel);

        FrameLayout.LayoutParams place = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(dp(18), dp(18), dp(18), dp(18));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(panel, place);
        question.setContentView(scroll);
        Window window = question.getWindow();
        if (window != null) {
            // The panel is the whole of the question; the phone's own dialog box is not drawn.
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        asking = question;
        question.show();
        // Some phones size a dialog afresh as it is shown; said again so that it stays wide.
        if (window != null) {
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
    }

    /** The end of a fingerprint, set apart in letters of one width so two can be compared. */
    private TextView ending(String print) {
        final TextView view = words(tail(print), 18f, true);
        view.setTypeface(Typeface.create(Typeface.MONOSPACE, Typeface.BOLD));
        view.setTextColor(getColor(R.color.ink));
        view.setGravity(Gravity.CENTER_HORIZONTAL);
        view.setBackground(box(getColor(R.color.sun), 2.5f));
        view.setPadding(dp(8), dp(12), dp(8), dp(12));
        LinearLayout.LayoutParams place = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(0, 0, 0, dp(14));
        view.setLayoutParams(place);
        // Its two rows have to stay two rows, on a narrow phone or with large letters:
        // once the width is known, the letters are made smaller until a row fits.
        view.addOnLayoutChangeListener((seen, l, t, r, b, ol, ot, or, ob) -> {
            float room = (r - l) - view.getPaddingLeft() - view.getPaddingRight();
            float widest = 0f;
            for (String row : view.getText().toString().split("\n")) {
                widest = Math.max(widest, view.getPaint().measureText(row));
            }
            if (room > 0f && widest > room) {
                view.setTextSize(TypedValue.COMPLEX_UNIT_PX, view.getTextSize() * room / widest * 0.98f);
            }
        });
        return view;
    }

    private void adopt(String at, String print, String code) {
        // A sign-in key was made for one PC. Pointed at another, or at another certificate,
        // the app must not hold it out: the new page could ask for it.
        if (!at.equals(address()) || !print.equals(prefs.getString(KEY_FINGERPRINT, null))) {
            forgetUnlock();
            AlertPollerService.cancel(this);
            synchronized (outboxLock) {
                TokenVault.clearToken(prefs, KEY_ALERT_TOKEN);
                TokenVault.clearToken(prefs, KEY_SESSION_TOKEN);
                prefs.edit()
                        .remove(KEY_ALERT_ENABLED)
                        .remove(KEY_FRESH_AUTH_AT)
                        .remove(KEY_LAST_ALERT_ID)
                        .remove(KEY_OUTBOX)
                        .apply();
            }
        }
        prefs.edit().putString(KEY_ADDRESS, at).putString(KEY_FINGERPRINT, print).apply();
        pendingCode = code;
        showStation();
    }

    // ---------------------------------------------------------------- her page

    private void showStation() {
        final String at = address();
        if (at == null) {
            showSetup();
            return;
        }
        stopNsdDiscovery();
        dropWeb();
        screen = null;
        final String origin = "https://" + at;
        web = new WebView(this);
        // A tap that comes through another app's window drawn over this one is thrown
        // away: such a window could show one thing and have "Allow" tapped beneath it.
        web.setFilterTouchesWhenObscured(true);
        // The phone remembers earlier answers about a certificate, yes and no alike, and
        // would not ask again. Every page load is to be judged afresh against the pin.
        web.clearSslPreferences();
        web.setBackgroundColor(getColor(R.color.page));
        // Hardware-accelerated layer for smooth Pocket Astra Canvas/WebGL & AR desk passthrough.
        web.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true); // her page is a script; it is the only page ever loaded
        settings.setDomStorageEnabled(true); // where the page keeps its pairing token
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportMultipleWindows(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // Tells her page it is inside the app, so it does not offer the app again.
        settings.setUserAgentString(settings.getUserAgentString() + " AstraNaviApp/1");
        // What her page may ask of the phone: to keep a sign-in key behind the phone's own
        // check, and to hand it back after that check. Offered only once her certificate
        // is pinned: before that, whatever answers at the address has not been agreed to
        // be her. Nothing but her page is ever opened in here (see below), and every
        // request is checked again against the page and its certificate when it is made.
        if (prefs.getString(KEY_FINGERPRINT, null) != null) {
            Bridge bridge = new Bridge(web, origin);
            web.addJavascriptInterface(bridge, "AstraNaviApp");
            web.addJavascriptInterface(bridge, "AstraAndroid");
        }
        web.setWebChromeClient(
                new WebChromeClient() {
                    @Override
                    public void onPermissionRequest(final PermissionRequest request) {
                        if (request == null) return;
                        root.post(() -> handleWebPermissionRequest(web, origin, at, request));
                    }

                    @Override
                    public void onPermissionRequestCanceled(PermissionRequest request) {
                        root.post(
                                () -> {
                                    if (pendingWebPermRequest == request) {
                                        pendingWebPermRequest = null;
                                        pendingWebPermResources = null;
                                    }
                                });
                    }
                });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // Nothing but her own page is ever opened in here.
                Uri to = request.getUrl();
                return !("https".equals(to.getScheme()) && sameHttpsAuthority(at, to.getAuthority()));
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                // Her certificate is one she made herself, so the phone does not know it and
                // asks here. It is let through only if it is the one that was paired.
                String url = error.getUrl();
                String seen = fingerprintOf(error.getCertificate());
                String pinned = prefs.getString(KEY_FINGERPRINT, null);
                if (seen == null || !isSameHttpsOrigin(origin, url)) {
                    handler.cancel();
                    return;
                }
                // The screen is changed a moment later, not from inside this call: the
                // page view must not be taken apart while it is still talking to us.
                if (pinned == null) {
                    handler.cancel();
                    root.post(() -> {
                        if (alive() && view == web) askWhetherItIsHer(at, seen);
                    });
                } else if (pinned.equals(seen)) {
                    handler.proceed();
                } else {
                    handler.cancel();
                    root.post(() -> notHer(view, at));
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                // A certificate the phone already trusts never comes past the question
                // above. So what the page was actually served with is checked here too:
                // anything but her certificate, and the page is taken away again.
                String served = fingerprintOf(view.getCertificate());
                String pinned = prefs.getString(KEY_FINGERPRINT, null);
                if (view != web || served == null) return;
                if (pinned == null) {
                    root.post(() -> {
                        if (alive() && view == web) askWhetherItIsHer(at, served);
                    });
                } else if (!pinned.equals(served)) {
                    root.post(() -> notHer(view, at));
                } else {
                    root.post(() -> {
                        if (!alive() || view != web) return;
                        prefs.edit()
                                .putBoolean(CompanionStateStore.KEY_ONLINE, true)
                                .putLong(CompanionStateStore.KEY_UPDATED_AT, System.currentTimeMillis())
                                .apply();
                        AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                        VoiceWidgetProvider.refreshAll(MainActivity.this);
                        if (OfflineTurnQueue.pendingCount(MainActivity.this) > 0) {
                            OfflineSyncManager.syncNowAsync(MainActivity.this, null);
                        }
                        if (pendingHandoffTicketId != null) {
                            dispatchPendingHandoff(view);
                        }
                        if (pendingVoiceStart) {
                            pendingVoiceStart = false;
                            startVoiceNow(view);
                        }
                    });
                }
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // The part of the phone that draws pages died (out of memory, usually).
                // Left alone that would take the whole app with it.
                root.post(() -> {
                    if (alive() && view == web) {
                        CompanionStateStore.markOffline(MainActivity.this);
                        AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                        VoiceWidgetProvider.refreshAll(MainActivity.this);
                        showProblem(R.string.unreachable_title, R.string.unreachable_words, at, true);
                    }
                });
                return true;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                // A certificate that was refused above also lands here; that case has
                // already put its own screen up and taken the page away.
                if (!request.isForMainFrame()) return;
                root.post(() -> {
                    if (alive() && view == web) {
                        CompanionStateStore.markOffline(MainActivity.this);
                        CompanionStateStore.refreshOfflineCache(MainActivity.this);
                        AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                        VoiceWidgetProvider.refreshAll(MainActivity.this);
                        if (pendingVoiceStart) {
                            pendingVoiceStart = false;
                            showPttBanner(
                                    AstraFaceRenderer.Expression.OFFLINE,
                                    getString(R.string.ptt_state_offline_fallback),
                                    "");
                            showOfflineChat(null);
                        } else {
                            showProblem(R.string.unreachable_title, R.string.unreachable_words, at, true);
                        }
                    }
                });
            }
        });
        root.removeAllViews();
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        attachPttOverlayIfVisible();
        String code = pendingCode;
        pendingCode = null;
        web.loadUrl(origin + "/" + (code == null ? "" : "#pair=" + code));
    }

    // ---------------------------------------------------------------- the phone's own check

    /**
     * What her page may ask of the app. The page calls these off the main thread; whatever
     * does something is handed to the main thread and checked there first.
     */
    private final class Bridge {
        private final WebView page;
        private final String origin;

        Bridge(WebView page, String origin) {
            this.page = page;
            this.origin = origin;
        }

        /** True when this phone has a fingerprint or face enrolled that is strong enough to guard a key. */
        @JavascriptInterface
        public boolean canUnlock() {
            return hasStrongCheck();
        }

        /** True when a sign-in key is kept on this phone. */
        @JavascriptInterface
        public boolean hasKey() {
            return prefs.contains(KEY_SEALED) && prefs.contains(KEY_SEAL_START);
        }

        /** Seals a sign-in key behind the phone's check. The page is told how it went. */
        @JavascriptInterface
        public void keepKey(final String key) {
            root.post(() -> {
                if (herPage(page, origin)) keepKeyNow(page, key);
            });
        }

        /** Puts the phone's check up and, when it is passed, hands the key to the page. */
        @JavascriptInterface
        public void unlock() {
            root.post(() -> {
                if (herPage(page, origin)) unlockNow(page, origin);
            });
        }

        /**
         * Hardware-biometric step-up check (<=5m freshness) for high-impact actions on her pinned
         * Station page. Strictly origin-scoped via herPage(page, origin).
         */
        @JavascriptInterface
        public void requestBiometricStepUp() {
            root.post(() -> {
                if (herPage(page, origin)) requestBiometricStepUpNow(page, origin);
            });
        }

        @JavascriptInterface
        public long getFreshAuthAt() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return 0L;
            return prefs.getLong(KEY_FRESH_AUTH_AT, 0L);
        }

        @JavascriptInterface
        public boolean isFreshBiometricValid() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return false;
            return isFreshAuthValid(prefs);
        }

        @JavascriptInterface
        public void forgetKey() {
            root.post(() -> {
                if (herPage(page, origin)) forgetUnlock();
            });
        }

        /** Hands queued offline drafts to the web page once back in LAN/VPN range and clears the native box. */
        @JavascriptInterface
        public String takeNativeOutbox() {
            synchronized (outboxLock) {
                if (prefs.getString(KEY_FINGERPRINT, null) == null) return "[]";
                String raw = prefs.getString(KEY_OUTBOX, null);
                prefs.edit().remove(KEY_OUTBOX).apply();
                return raw != null && raw.startsWith("[") ? raw : "[]";
            }
        }

        @JavascriptInterface
        public boolean canPollAlerts() {
            return true;
        }

        @JavascriptInterface
        public boolean isAlertPollingOn() {
            return prefs.getBoolean(KEY_ALERT_ENABLED, false);
        }

        @JavascriptInterface
        public void setAlertPolling(final boolean on, final String token) {
            root.post(() -> {
                if (herPage(page, origin)) setAlertPollingNow(on, token);
            });
        }

        @JavascriptInterface
        public void setApprovalSession(final String sessionToken) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                if (sessionToken != null && UNLOCK_KEY.matcher(sessionToken).matches()) {
                    if (TokenVault.putToken(prefs, KEY_SESSION_TOKEN, sessionToken)) {
                        prefs.edit()
                                .putLong(KEY_FRESH_AUTH_AT, System.currentTimeMillis())
                                .apply();
                        if (OfflineTurnQueue.pendingCount(MainActivity.this) > 0) {
                            OfflineSyncManager.syncNowAsync(MainActivity.this, null);
                        }
                        AlertPollerService.pollNow(MainActivity.this);
                    } else {
                        prefs.edit().remove(KEY_FRESH_AUTH_AT).apply();
                    }
                } else {
                    TokenVault.clearToken(prefs, KEY_SESSION_TOKEN);
                    prefs.edit()
                            .remove(KEY_FRESH_AUTH_AT)
                            .apply();
                }
            });
        }

        @JavascriptInterface
        public void updateCompanionState(final String stateJson) {
            root.post(() -> {
                if (!herPage(page, origin) || stateJson == null) return;
                try {
                    JSONObject obj = new JSONObject(stateJson);
                    CompanionStateStore.updateFromStationJson(MainActivity.this, obj);
                    AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                    VoiceWidgetProvider.refreshAll(MainActivity.this);
                } catch (Exception ignored) {
                    // ignore malformed JSON
                }
            });
        }

        @JavascriptInterface
        public void updateMood(final String mood, final String expression) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                CompanionStateStore.updateMood(
                        MainActivity.this,
                        mood == null ? "neutral" : mood,
                        expression == null ? "calm" : expression);
                AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                VoiceWidgetProvider.refreshAll(MainActivity.this);
            });
        }

        @JavascriptInterface
        public String getCompanionSensesConfig() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return "{}";
            try {
                return new JSONObject()
                        .put("notificationsEnabled", CompanionStateStore.isNotifForwardEnabled(MainActivity.this))
                        .put("notificationListenerBound", AstraNotificationListenerService.isListenerConnected())
                        .put("notificationAllowlist", prefs.getString(CompanionStateStore.KEY_NOTIF_ALLOWLIST, ""))
                        .put("presenceEnabled", CompanionStateStore.isPresenceEnabled(MainActivity.this))
                        .put("homeWifiSsid", prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_SSID, ""))
                        .put("homeWifiBssidHash", prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BSSID_HASH, ""))
                        .put("homeBluetoothName", prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BT, ""))
                        .put("lastPresenceState", prefs.getString(CompanionStateStore.KEY_PRESENCE_STATE, "unknown"))
                        .put("offlineModelReady", OnDeviceLlmEngine.findModelFile(MainActivity.this) != null)
                        .put("offlineModelSummary", OnDeviceLlmEngine.modelStatusSummary(MainActivity.this))
                        .put("offlineQueueCount", OfflineTurnQueue.pendingCount(MainActivity.this))
                        .toString();
            } catch (Exception err) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void setNotificationForwarding(final boolean enabled, final String allowlistCsv) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                CompanionStateStore.setNotifForwardConfig(
                        MainActivity.this, enabled, allowlistCsv, null);
            });
        }

        @JavascriptInterface
        public void openNotificationListenerSettings() {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                launchNotificationAccessSettings();
            });
        }

        @JavascriptInterface
        public void setPresenceConfig(
                final boolean enabled,
                final String homeSsid,
                final String homeBssidHash,
                final String homeBtName) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                applyPresenceConfigNow(enabled, homeSsid, homeBssidHash, homeBtName);
            });
        }

        @JavascriptInterface
        public String getOfflineStatus() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return "{}";
            try {
                CompanionStateStore.OfflineContextSummary summary =
                        CompanionStateStore.refreshOfflineCache(MainActivity.this);
                return new JSONObject()
                        .put("modelReady", summary.modelReady)
                        .put("modelLabel", summary.modelLabel)
                        .put("modelSummary", OnDeviceLlmEngine.modelStatusSummary(MainActivity.this))
                        .put("queuedTurns", summary.queuedTurnCount)
                        .put("queuedTurnCount", summary.queuedTurnCount)
                        .put("activeObjectiveTitle", summary.activeObjectiveTitle)
                        .put("pendingRecoveryStep", summary.pendingRecoveryStep)
                        .put("pendingHandoffTitle", summary.pendingHandoffTitle)
                        .toString();
            } catch (Exception err) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void triggerOfflineSync() {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                OfflineSyncManager.syncNowAsync(
                        MainActivity.this,
                        (ok, synced, remaining, detail) ->
                                root.post(
                                        () ->
                                                tell(
                                                        page,
                                                        "window.astraNaviOfflineSynced && window.astraNaviOfflineSynced("
                                                                + ok
                                                                + ", "
                                                                + synced
                                                                + ", "
                                                                + remaining
                                                                + ")")));
            });
        }

        @JavascriptInterface
        public void openCompanionSettings() {
            root.post(() -> {
                if (herPage(page, origin)) showCompanionSettings();
            });
        }

        @JavascriptInterface
        public void openOfflineMode() {
            root.post(() -> {
                if (herPage(page, origin)) showOfflineChat(null);
            });
        }

        @JavascriptInterface
        public void openNativePtt() {
            root.post(() -> {
                if (herPage(page, origin)) showNativePtt(null);
            });
        }

        @JavascriptInterface
        public boolean isPttSpokenReplyEnabled() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return false;
            return CompanionStateStore.isPttSpokenReplyEnabled(MainActivity.this);
        }

        @JavascriptInterface
        public void setPttSpokenReplyEnabled(final boolean enabled) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                CompanionStateStore.setPttSpokenReplyEnabled(MainActivity.this, enabled);
                if (!enabled) pttSpeechHelper.stop();
                refreshPttOverlaySpeakChip();
            });
        }

        @JavascriptInterface
        public void notifyPttState(final String state) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                applyPttStateFromBridge(state);
            });
        }

        @JavascriptInterface
        public void notifyPttReply(final String reply, final String mood) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                handlePttReplyBanner(reply, mood, false);
            });
        }

        @JavascriptInterface
        public void notifyPttStationUnreachable(final String fallbackPrompt) {
            root.post(() -> {
                if (!herPage(page, origin)) return;
                triggerMidPttOfflineFallback(fallbackPrompt);
            });
        }

        @JavascriptInterface
        public boolean canRecordVoice() {
            return true;
        }

        @JavascriptInterface
        public void startVoice() {
            root.post(() -> {
                if (herPage(page, origin)) startVoiceNow(page);
            });
        }

        @JavascriptInterface
        public void stopVoice() {
            root.post(() -> {
                if (herPage(page, origin)) stopVoiceNow(page);
            });
        }

        @JavascriptInterface
        public void cancelVoice() {
            root.post(() -> cancelVoiceNow());
        }

        @JavascriptInterface
        public void triggerOpusBargeIn() {
            root.post(
                    () -> {
                        if (herPage(page, origin) && opusStreamClient != null) {
                            opusStreamClient.triggerBargeIn();
                        }
                    });
        }

        @JavascriptInterface
        public boolean canBorrowCamera() {
            return getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY);
        }

        @JavascriptInterface
        public void requestCameraFrame(
                final String requestId, final String purpose, final String bearerToken) {
            root.post(() -> {
                if (herPage(page, origin)) {
                    startCameraBorrowNow(page, origin, requestId, purpose, bearerToken);
                }
            });
        }

        @JavascriptInterface
        public void signApprovalChallenge(final String approvalId, final String actionDigest) {
            root.post(() -> {
                if (herPage(page, origin)) {
                    signApprovalChallengeNow(page, origin, approvalId, actionDigest);
                }
            });
        }
    }

    private void setAlertPollingNow(boolean on, String token) {
        if (!on || token == null || !DEVICE_TOKEN.matcher(token).matches()) {
            TokenVault.clearToken(prefs, KEY_ALERT_TOKEN);
            prefs.edit()
                    .remove(KEY_ALERT_ENABLED)
                    .remove(KEY_LAST_ALERT_ID)
                    .apply();
            AlertPollerService.cancel(this);
            return;
        }
        if (!TokenVault.putToken(prefs, KEY_ALERT_TOKEN, token)) {
            prefs.edit()
                    .remove(KEY_ALERT_ENABLED)
                    .apply();
            AlertPollerService.cancel(this);
            return;
        }
        prefs.edit()
                .putBoolean(KEY_ALERT_ENABLED, true)
                .apply();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                        != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(
                    new String[] {Manifest.permission.POST_NOTIFICATIONS}, REQ_POST_NOTIFICATIONS);
        }
        AlertPollerService.schedule(this);
        AlertPollerService.pollNow(this);
    }

    private void startVoiceNow(WebView page) {
        cancelVoiceNow();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            voiceTargetPage = page;
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            tell(
                    page,
                    "window.astraNaviVoiceError && window.astraNaviVoiceError("
                            + JSONObject.quote("Allow microphone access, then hold again.")
                            + ")");
            return;
        }
        int minBuf =
                AudioRecord.getMinBufferSize(
                        VOICE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf > 0 ? minBuf * 2 : 6400, 6400);
        try {
            AudioFormat format =
                    new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(VOICE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                            .build();
            AudioRecord recorder =
                    new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.MIC)
                            .setAudioFormat(format)
                            .setBufferSizeInBytes(bufSize)
                            .build();
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                recorder.release();
                tell(
                        page,
                        "window.astraNaviVoiceError && window.astraNaviVoiceError("
                                + JSONObject.quote("Microphone is not ready.")
                                + ")");
                return;
            }
            ByteArrayOutputStream pcm = new ByteArrayOutputStream(32_000);
            voiceRecorder = recorder;
            voicePcm = pcm;
            voiceTargetPage = page;
            voiceActive = true;
            recorder.startRecording();
            showPttBanner(
                    AstraFaceRenderer.Expression.FOCUSED_MISSION,
                    getString(R.string.ptt_state_listening),
                    "");
            Log.i("AstraPtt", "PTT state=listening source=webview");
            Thread t =
                    new Thread(
                            () -> {
                                byte[] chunk = new byte[2048];
                                while (voiceActive) {
                                    int n = recorder.read(chunk, 0, chunk.length);
                                    if (n > 0) {
                                        if (pcm.size() + n > MAX_VOICE_PCM_BYTES) break;
                                        pcm.write(chunk, 0, n);
                                    } else if (n < 0) {
                                        break;
                                    }
                                }
                            },
                            "astranavi-voice-rec");
            voiceThread = t;
            t.start();
        } catch (SecurityException | IllegalStateException | IllegalArgumentException e) {
            cancelVoiceNow();
            tell(
                    page,
                    "window.astraNaviVoiceError && window.astraNaviVoiceError("
                            + JSONObject.quote("Could not start microphone recording.")
                            + ")");
        }
    }

    private void stopVoiceNow(WebView page) {
        AudioRecord recorder = voiceRecorder;
        Thread t = voiceThread;
        ByteArrayOutputStream pcm = voicePcm;
        voiceActive = false;
        voiceRecorder = null;
        voiceThread = null;
        voicePcm = null;
        voiceTargetPage = null;
        if (recorder != null) {
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (IllegalStateException ignored) {
                // already stopped
            }
            recorder.release();
        }
        if (t != null) {
            try {
                t.join(500L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (pcm == null || pcm.size() < 1600) {
            tell(
                    page,
                    "window.astraNaviVoiceError && window.astraNaviVoiceError("
                            + JSONObject.quote("Hold a bit longer while speaking.")
                            + ")");
            return;
        }
        byte[] wav = wrapPcm16MonoWav(pcm.toByteArray());
        String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
        showPttBanner(
                AstraFaceRenderer.Expression.FOCUSED_MISSION,
                getString(R.string.ptt_state_sending),
                "");
        Log.i("AstraPtt", "PTT state=sending source=webview audioBytes=" + wav.length);
        tell(page, "window.astraNaviVoiceReady && window.astraNaviVoiceReady(" + JSONObject.quote(b64) + ")");
    }

    private void cancelVoiceNow() {
        voiceActive = false;
        AudioRecord recorder = voiceRecorder;
        Thread t = voiceThread;
        voiceRecorder = null;
        voiceThread = null;
        voicePcm = null;
        voiceTargetPage = null;
        if (recorder != null) {
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (IllegalStateException ignored) {
                // ignore
            }
            recorder.release();
        }
        if (t != null) {
            t.interrupt();
        }
    }

    private static byte[] wrapPcm16MonoWav(byte[] pcm) {
        int dataLen = pcm.length;
        int totalLen = 36 + dataLen;
        byte[] out = new byte[44 + dataLen];
        out[0] = 'R';
        out[1] = 'I';
        out[2] = 'F';
        out[3] = 'F';
        writeLeInt(out, 4, totalLen);
        out[8] = 'W';
        out[9] = 'A';
        out[10] = 'V';
        out[11] = 'E';
        out[12] = 'f';
        out[13] = 'm';
        out[14] = 't';
        out[15] = ' ';
        writeLeInt(out, 16, 16);
        writeLeShort(out, 20, 1);
        writeLeShort(out, 22, 1);
        writeLeInt(out, 24, VOICE_RATE);
        writeLeInt(out, 28, VOICE_RATE * 2);
        writeLeShort(out, 32, 2);
        writeLeShort(out, 34, 16);
        out[36] = 'd';
        out[37] = 'a';
        out[38] = 't';
        out[39] = 'a';
        writeLeInt(out, 40, dataLen);
        System.arraycopy(pcm, 0, out, 44, dataLen);
        return out;
    }

    private static void writeLeInt(byte[] buf, int offset, int val) {
        buf[offset] = (byte) (val & 0xff);
        buf[offset + 1] = (byte) ((val >> 8) & 0xff);
        buf[offset + 2] = (byte) ((val >> 16) & 0xff);
        buf[offset + 3] = (byte) ((val >> 24) & 0xff);
    }

    private static void writeLeShort(byte[] buf, int offset, int val) {
        buf[offset] = (byte) (val & 0xff);
        buf[offset + 1] = (byte) ((val >> 8) & 0xff);
    }

    private void handleWebPermissionRequest(
            WebView page, String origin, String expectedAuthority, PermissionRequest request) {
        if (!alive() || !herPage(page, origin)) {
            request.deny();
            return;
        }
        Uri reqOrigin = request.getOrigin();
        if (reqOrigin == null
                || !"https".equals(reqOrigin.getScheme())
                || !sameHttpsAuthority(expectedAuthority, reqOrigin.getAuthority())) {
            request.deny();
            return;
        }
        List<String> allowed = new ArrayList<>();
        List<String> missingPerms = new ArrayList<>();
        for (String res : request.getResources()) {
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)) {
                allowed.add(res);
                if (checkSelfPermission(Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED) {
                    missingPerms.add(Manifest.permission.CAMERA);
                }
            } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) {
                allowed.add(res);
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                        != PackageManager.PERMISSION_GRANTED) {
                    missingPerms.add(Manifest.permission.RECORD_AUDIO);
                }
            }
        }
        if (allowed.isEmpty()) {
            request.deny();
            return;
        }
        String[] allowedArr = allowed.toArray(new String[0]);
        if (missingPerms.isEmpty()) {
            request.grant(allowedArr);
            return;
        }
        denyPendingWebPermission();
        pendingWebPermRequest = request;
        pendingWebPermResources = allowedArr;
        requestPermissions(missingPerms.toArray(new String[0]), REQ_WEB_MEDIA_PERMS);
    }

    private void denyPendingWebPermission() {
        PermissionRequest req = pendingWebPermRequest;
        pendingWebPermRequest = null;
        pendingWebPermResources = null;
        if (req != null) {
            try {
                req.deny();
            } catch (Exception ignored) {
                // already handled
            }
        }
    }

    private void launchNotificationAccessSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
        } catch (Exception ignored) {
            // fallback if settings activity unavailable
        }
    }

    private void applyPresenceConfigNow(
            boolean enabled, String homeSsid, String homeBssidHash, String homeBtName) {
        CompanionStateStore.setPresenceConfig(
                this, enabled, homeSsid, homeBssidHash, homeBtName, -1L);
        if (!enabled) {
            PresenceMonitorService.cancel(this);
            return;
        }
        List<String> needed = new ArrayList<>();
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.ACCESS_FINE_LOCATION);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S
                && checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT)
                        != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.BLUETOOTH_CONNECT);
        }
        if (!needed.isEmpty()) {
            requestPermissions(needed.toArray(new String[0]), REQ_PRESENCE_PERMS);
        }
        PresenceMonitorService.schedule(this);
        PresenceMonitorService.checkNow(this);
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO && voiceTargetPage != null) {
            boolean granted =
                    grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (!granted) {
                tell(
                        voiceTargetPage,
                        "window.astraNaviVoiceError && window.astraNaviVoiceError("
                                + JSONObject.quote("Microphone permission is needed to record voice notes.")
                                + ")");
            }
            voiceTargetPage = null;
        } else if (requestCode == REQ_CAMERA && pendingCameraPage != null) {
            boolean granted =
                    grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                launchCameraCapture();
            } else {
                tell(
                        pendingCameraPage,
                        "window.astraNaviCameraError && window.astraNaviCameraError("
                                + JSONObject.quote("Camera permission is needed for camera borrow.")
                                + ")");
                clearPendingCamera();
            }
        } else if (requestCode == REQ_WEB_MEDIA_PERMS && pendingWebPermRequest != null) {
            PermissionRequest req = pendingWebPermRequest;
            String[] requested = pendingWebPermResources;
            pendingWebPermRequest = null;
            pendingWebPermResources = null;
            List<String> grantedResources = new ArrayList<>();
            if (requested != null) {
                for (String res : requested) {
                    if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(res)
                            && checkSelfPermission(Manifest.permission.CAMERA)
                                    == PackageManager.PERMISSION_GRANTED) {
                        grantedResources.add(res);
                    } else if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)
                            && checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                                    == PackageManager.PERMISSION_GRANTED) {
                        grantedResources.add(res);
                    }
                }
            }
            if (!grantedResources.isEmpty()) {
                req.grant(grantedResources.toArray(new String[0]));
            } else {
                req.deny();
            }
        } else if (requestCode == REQ_PRESENCE_PERMS) {
            if (CompanionStateStore.isPresenceEnabled(this)) {
                PresenceMonitorService.checkNow(this);
            }
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_QR_SCAN) {
            cameraCaptureInFlight = false;
            if (resultCode == RESULT_OK && data != null) {
                String payload = data.getStringExtra(QrScannerActivity.EXTRA_QR_PAYLOAD);
                if (payload != null && !payload.isEmpty()) {
                    handleScannedQrPayload(payload);
                }
            }
            return;
        }
        if (requestCode != REQ_CAMERA_CAPTURE) return;
        final WebView targetPage = pendingCameraPage;
        final String targetOrigin = pendingCameraOrigin;
        final String reqId = pendingCameraRequestId;
        final String bearer = pendingCameraBearer;
        clearPendingCamera();
        if (targetPage == null || reqId == null || !herPage(targetPage, targetOrigin)) return;
        if (resultCode != RESULT_OK || data == null || data.getExtras() == null) {
            tell(
                    targetPage,
                    "window.astraNaviCameraError && window.astraNaviCameraError("
                            + JSONObject.quote("Camera capture cancelled.")
                            + ")");
            return;
        }
        Object rawExtra = data.getExtras().get("data");
        if (!(rawExtra instanceof Bitmap)) {
            tell(
                    targetPage,
                    "window.astraNaviCameraError && window.astraNaviCameraError("
                            + JSONObject.quote("No camera frame returned.")
                            + ")");
            return;
        }
        Bitmap frame = (Bitmap) rawExtra;
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        frame.compress(Bitmap.CompressFormat.JPEG, 85, baos);
        byte[] jpegBytes = baos.toByteArray();
        if (jpegBytes.length > MAX_CAMERA_UPLOAD_BYTES) {
            tell(
                    targetPage,
                    "window.astraNaviCameraError && window.astraNaviCameraError("
                            + JSONObject.quote("Captured frame exceeded size cap.")
                            + ")");
            return;
        }
        final String b64 = Base64.encodeToString(jpegBytes, Base64.NO_WRAP);
        final String address = prefs.getString(KEY_ADDRESS, null);
        final String fingerprint = prefs.getString(KEY_FINGERPRINT, null);
        final String sessionToken = TokenVault.getToken(prefs, KEY_SESSION_TOKEN);
        final String authToken =
                (bearer != null && DEVICE_TOKEN.matcher(bearer).matches())
                        ? bearer
                        : TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
        if (address == null || fingerprint == null || authToken == null) {
            tell(
                    targetPage,
                    "window.astraNaviCameraReady && window.astraNaviCameraReady("
                            + JSONObject.quote(reqId)
                            + ", \"image/jpeg\", "
                            + JSONObject.quote(b64)
                            + ")");
            return;
        }
        new Thread(
                        () -> {
                            HttpsURLConnection conn = null;
                            try {
                                conn = PinnedTls.openPinned(address, fingerprint, "/api/camera/upload");
                                conn.setRequestMethod("POST");
                                conn.setDoOutput(true);
                                conn.setRequestProperty("Authorization", "Bearer " + authToken);
                                if (sessionToken != null
                                        && sessionToken.matches("^[A-Za-z0-9_-]{40,50}$")) {
                                    conn.setRequestProperty("X-Session", sessionToken);
                                }
                                conn.setRequestProperty("Content-Type", "application/json");
                                byte[] payload =
                                        new JSONObject()
                                                .put("requestId", reqId)
                                                .put("mimeType", "image/jpeg")
                                                .put("dataBase64", b64)
                                                .toString()
                                                .getBytes(StandardCharsets.UTF_8);
                                conn.setFixedLengthStreamingMode(payload.length);
                                try (OutputStream out = conn.getOutputStream()) {
                                    out.write(payload);
                                }
                                int status = conn.getResponseCode();
                                root.post(
                                        () -> {
                                            if (!herPage(targetPage, targetOrigin)) return;
                                            if (status >= 200 && status < 300) {
                                                tell(
                                                        targetPage,
                                                        "window.astraNaviCameraReady && window.astraNaviCameraReady("
                                                                + JSONObject.quote(reqId)
                                                                + ", \"image/jpeg\", null)");
                                            } else {
                                                tell(
                                                        targetPage,
                                                        "window.astraNaviCameraError && window.astraNaviCameraError("
                                                                + JSONObject.quote("Camera upload rejected (" + status + ").")
                                                                + ")");
                                            }
                                        });
                            } catch (Exception err) {
                                root.post(
                                        () -> {
                                            if (herPage(targetPage, targetOrigin)) {
                                                tell(
                                                        targetPage,
                                                        "window.astraNaviCameraError && window.astraNaviCameraError("
                                                                + JSONObject.quote("Camera upload failed.")
                                                                + ")");
                                            }
                                        });
                            } finally {
                                if (conn != null) conn.disconnect();
                            }
                        },
                        "astranavi-camera-upload")
                .start();
    }

    private void clearPendingCamera() {
        cameraCaptureInFlight = false;
        pendingCameraRequestId = null;
        pendingCameraOrigin = null;
        pendingCameraBearer = null;
        pendingCameraPage = null;
    }

    private void startCameraBorrowNow(
            WebView page, String origin, String requestId, String purpose, String bearerToken) {
        if (requestId == null || requestId.trim().isEmpty()) return;
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            tell(
                    page,
                    "window.astraNaviCameraError && window.astraNaviCameraError("
                            + JSONObject.quote("No camera hardware available.")
                            + ")");
            return;
        }
        pendingCameraRequestId = requestId.trim();
        pendingCameraOrigin = origin;
        pendingCameraBearer = bearerToken;
        pendingCameraPage = page;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.CAMERA}, REQ_CAMERA);
            return;
        }
        launchCameraCapture();
    }

    @SuppressWarnings("deprecation")
    private void launchCameraCapture() {
        Intent capture = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        if (capture.resolveActivity(getPackageManager()) == null) {
            if (pendingCameraPage != null) {
                tell(
                        pendingCameraPage,
                        "window.astraNaviCameraError && window.astraNaviCameraError("
                                + JSONObject.quote("No camera app available.")
                                + ")");
            }
            clearPendingCamera();
            return;
        }
        cameraCaptureInFlight = true;
        try {
            startActivityForResult(capture, REQ_CAMERA_CAPTURE);
        } catch (RuntimeException err) {
            if (pendingCameraPage != null) {
                tell(
                        pendingCameraPage,
                        "window.astraNaviCameraError && window.astraNaviCameraError("
                                + JSONObject.quote("Could not start camera app.")
                                + ")");
            }
            clearPendingCamera();
        }
    }

    private void signApprovalChallengeNow(
            final WebView page,
            final String origin,
            final String approvalId,
            final String actionDigest) {
        if (approvalId == null
                || actionDigest == null
                || !actionDigest.matches("^[0-9a-fA-F]{64}$")
                || !hasStrongCheck()) {
            tell(
                    page,
                    "window.astraNaviApprovalSignFailed && window.astraNaviApprovalSignFailed("
                            + JSONObject.quote(approvalId == null ? "" : approvalId)
                            + ")");
            return;
        }
        final Runnable not =
                () ->
                        tell(
                                page,
                                "window.astraNaviApprovalSignFailed && window.astraNaviApprovalSignFailed("
                                        + JSONObject.quote(approvalId)
                                        + ")");
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            SecretKey key = (SecretKey) store.getKey(SEAL_ALIAS, null);
            if (key == null) key = newSealKey();
            cipher.init(Cipher.ENCRYPT_MODE, key);
            check(
                    cipher,
                    R.string.check_title,
                    (Cipher ready) -> {
                        if (!herPage(page, origin)) throw new IllegalStateException("not her page");
                        byte[] attestation =
                                ready.doFinal(
                                        (approvalId + ":" + actionDigest)
                                                .getBytes(StandardCharsets.UTF_8));
                        String sigB64 = Base64.encodeToString(attestation, Base64.NO_WRAP);
                        tell(
                                page,
                                "window.astraNaviApprovalSigned && window.astraNaviApprovalSigned("
                                        + JSONObject.quote(approvalId)
                                        + ", "
                                        + JSONObject.quote(sigB64)
                                        + ", \"biometric\")");
                    },
                    not);
        } catch (Exception problem) {
            not.run();
        }
    }

    /**
     * True when the page asking is the one on screen, at her address, served with her
     * pinned certificate. Asked on the main thread each time something is to be done.
     */
    private boolean herPage(WebView page, String origin) {
        if (!alive() || page != web) return false;
        String at = page.getUrl();
        String pinned = prefs.getString(KEY_FINGERPRINT, null);
        return isSameHttpsOrigin(origin, at)
                && pinned != null
                && pinned.equals(fingerprintOf(page.getCertificate()));
    }

    private static boolean isSameHttpsOrigin(String expectedOrigin, String candidateUrl) {
        if (expectedOrigin == null || candidateUrl == null) return false;
        Uri expected = Uri.parse(expectedOrigin);
        Uri candidate = Uri.parse(candidateUrl);
        return "https".equals(expected.getScheme())
                && "https".equals(candidate.getScheme())
                && sameHttpsAuthority(expected.getAuthority(), candidate.getAuthority());
    }

    private static boolean sameHttpsAuthority(String a, String b) {
        if (a == null || b == null) return false;
        String na = a.toLowerCase(Locale.ROOT);
        String nb = b.toLowerCase(Locale.ROOT);
        if (na.endsWith(":443")) na = na.substring(0, na.length() - 4);
        if (nb.endsWith(":443")) nb = nb.substring(0, nb.length() - 4);
        return na.equals(nb);
    }

    /** Says something to her page, if it is still the page on screen. */
    private void tell(WebView page, String script) {
        if (alive() && page == web) page.evaluateJavascript(script, null);
    }

    private boolean hasStrongCheck() {
        // The service that answers this came with Android 10.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false;
        BiometricManager manager = getSystemService(BiometricManager.class);
        if (manager == null) return false;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                    == BiometricManager.BIOMETRIC_SUCCESS;
        }
        return hasAnyCheck(manager);
    }

    /** Android 10 can only say whether some check is enrolled; the keystore refuses a weak one later. */
    @SuppressWarnings("deprecation")
    private static boolean hasAnyCheck(BiometricManager manager) {
        return manager.canAuthenticate() == BiometricManager.BIOMETRIC_SUCCESS;
    }

    /** Throws the kept key away, and the keystore key that sealed it. */
    private void forgetUnlock() {
        TokenVault.clearToken(prefs, KEY_SESSION_TOKEN);
        prefs.edit()
                .remove(KEY_SEALED)
                .remove(KEY_SEAL_START)
                .remove(KEY_FRESH_AUTH_AT)
                .apply();
        ApprovalActionReceiver.clearPendingStepUp(prefs);
        try {
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            if (store.containsAlias(SEAL_ALIAS)) store.deleteEntry(SEAL_ALIAS);
        } catch (Exception problem) {
            // Without what was sealed, the keystore key opens nothing.
        }
    }

    /**
     * A new key in the phone's keystore that can be used only straight after a fingerprint
     * or face check, each time, and that stops working if a new fingerprint or face is
     * added to the phone. It never leaves the keystore.
     */
    private static SecretKey newSealKey() throws Exception {
        KeyStore store = KeyStore.getInstance(KEYSTORE);
        store.load(null);
        if (store.containsAlias(SEAL_ALIAS)) store.deleteEntry(SEAL_ALIAS);
        KeyGenParameterSpec.Builder spec = new KeyGenParameterSpec.Builder(
                SEAL_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setUserAuthenticationRequired(true)
                .setInvalidatedByBiometricEnrollment(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            spec.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
        }
        KeyGenerator maker = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
        maker.init(spec.build());
        return maker.generateKey();
    }

    /** What is done with the cipher once the check has been passed. */
    private interface AfterCheck {
        void with(Cipher ready) throws Exception;
    }

    /**
     * Puts the phone's fingerprint or face check up for one use of this cipher. Exactly
     * one of the two endings is run, once, on the main thread.
     */
    private void check(Cipher cipher, int title, final AfterCheck passed, final Runnable not) {
        // A check still up is ended first, as not passed. Its own answer comes late, after
        // it was cancelled, and by then finds itself ended: it can neither clear this
        // check's signal nor tell the page that this one failed.
        endCheck();
        final boolean[] ended = {false};
        final CancellationSignal cancel = new CancellationSignal();
        final Runnable failed = () -> {
            if (ended[0]) return;
            ended[0] = true;
            if (checking == cancel) {
                checking = null;
                endChecking = null;
            }
            not.run();
        };
        BiometricPrompt.Builder prompt = new BiometricPrompt.Builder(this)
                .setTitle(getString(title))
                .setSubtitle(getString(R.string.check_sub))
                .setNegativeButton(getString(R.string.check_cancel), getMainExecutor(),
                        (dialog, which) -> failed.run());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            prompt.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG);
        }
        checking = cancel;
        endChecking = failed;
        prompt.build().authenticate(new BiometricPrompt.CryptoObject(cipher), cancel,
                getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                    @Override
                    public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                        if (ended[0]) return;
                        BiometricPrompt.CryptoObject used = result.getCryptoObject();
                        Cipher ready = used == null ? null : used.getCipher();
                        try {
                            if (ready == null) throw new IllegalStateException("no cipher");
                            passed.with(ready);
                            ended[0] = true;
                            if (checking == cancel) {
                                checking = null;
                                endChecking = null;
                            }
                        } catch (Exception problem) {
                            failed.run();
                        }
                    }

                    @Override
                    public void onAuthenticationError(int code, CharSequence said) {
                        // Cancelled, timed out, too many tries, or no check to make.
                        failed.run();
                    }
                });
    }

    /**
     * Ends whatever check is up as not passed: its asker is told now, and its prompt is
     * taken down. The prompt's own late answer then does nothing.
     */
    private void endCheck() {
        Runnable end = endChecking;
        CancellationSignal signal = checking;
        endChecking = null;
        checking = null;
        if (end != null) end.run();
        if (signal != null) signal.cancel();
    }

    private void keepKeyNow(final WebView page, final String key) {
        // Before anything of this one is made: ending an older keeping throws its key away.
        endCheck();
        final Runnable not = () -> {
            forgetUnlock();
            tell(page, "window.astraNaviKeyKept && window.astraNaviKeyKept(false)");
        };
        if (key == null || !UNLOCK_KEY.matcher(key).matches() || !hasStrongCheck()) {
            not.run();
            return;
        }
        try {
            forgetUnlock();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, newSealKey());
            check(cipher, R.string.check_keep_title, (Cipher ready) -> {
                byte[] sealed = ready.doFinal(key.getBytes(StandardCharsets.UTF_8));
                prefs.edit()
                        .putString(KEY_SEALED, Base64.encodeToString(sealed, Base64.NO_WRAP))
                        .putString(KEY_SEAL_START, Base64.encodeToString(ready.getIV(), Base64.NO_WRAP))
                        .apply();
                tell(page, "window.astraNaviKeyKept && window.astraNaviKeyKept(true)");
            }, not);
        } catch (Exception problem) {
            // No strong check enrolled after all, or the keystore would not make the key.
            not.run();
        }
    }

    private void unlockNow(final WebView page, final String origin) {
        endCheck();
        final Runnable not = () -> tell(page, "window.astraNaviUnlockFailed && window.astraNaviUnlockFailed()");
        String sealed = prefs.getString(KEY_SEALED, null);
        String start = prefs.getString(KEY_SEAL_START, null);
        if (sealed == null || start == null) {
            not.run();
            return;
        }
        try {
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            SecretKey seal = (SecretKey) store.getKey(SEAL_ALIAS, null);
            if (seal == null) throw new KeyPermanentlyInvalidatedException("gone");
            final byte[] bytes = Base64.decode(sealed, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, seal,
                    new GCMParameterSpec(128, Base64.decode(start, Base64.NO_WRAP)));
            check(cipher, R.string.check_title, (Cipher ready) -> {
                String key = new String(ready.doFinal(bytes), StandardCharsets.UTF_8);
                if (!UNLOCK_KEY.matcher(key).matches()) throw new IllegalStateException("not a key");
                // The check took a while: the page is judged again now, as it was when it
                // asked. Anything else on screen by this time is not handed the key.
                if (!herPage(page, origin)) throw new IllegalStateException("not her page");
                prefs.edit().putLong(KEY_FRESH_AUTH_AT, System.currentTimeMillis()).apply();
                tell(page, "window.astraNaviUnlocked && window.astraNaviUnlocked(" + JSONObject.quote(key) + ")");
            }, not);
        } catch (InvalidKeyException | UnrecoverableKeyException gone) {
            // A fingerprint or face was added to the phone since (or the screen lock was
            // taken off): the key no longer opens, by design. Some phones say so with the
            // plain refusal and not the one made for it. Either way what is kept is dead:
            // it is thrown away, and the password is asked for.
            forgetUnlock();
            not.run();
        } catch (Exception problem) {
            not.run();
        }
    }

    /**
     * Hardware-biometric step-up check requested by her pinned Station page on 401
     * { need: "fresh-biometric" }. Re-verifies herPage(page, origin), records fresh_auth_at, and
     * notifies window.AstraStationBridge.onBiometricStepUpKey(key) (or window.astraNaviUnlocked).
     */
    private void requestBiometricStepUpNow(final WebView page, final String origin) {
        endCheck();
        final Runnable not =
                () ->
                        tell(
                                page,
                                "(function(){if(window.AstraStationBridge&&typeof window.AstraStationBridge.onBiometricStepUpFailed==='function'){"
                                        + "window.AstraStationBridge.onBiometricStepUpFailed();"
                                        + "}else if(window.astraNaviUnlockFailed){window.astraNaviUnlockFailed();}})()");
        String sealed = prefs.getString(KEY_SEALED, null);
        String start = prefs.getString(KEY_SEAL_START, null);
        if (sealed == null || start == null || !hasStrongCheck()) {
            not.run();
            return;
        }
        try {
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            SecretKey seal = (SecretKey) store.getKey(SEAL_ALIAS, null);
            if (seal == null) throw new KeyPermanentlyInvalidatedException("gone");
            final byte[] bytes = Base64.decode(sealed, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(
                    Cipher.DECRYPT_MODE,
                    seal,
                    new GCMParameterSpec(128, Base64.decode(start, Base64.NO_WRAP)));
            check(
                    cipher,
                    R.string.check_step_up_title,
                    (Cipher ready) -> {
                        String key = new String(ready.doFinal(bytes), StandardCharsets.UTF_8);
                        if (!UNLOCK_KEY.matcher(key).matches()) {
                            throw new IllegalStateException("not a key");
                        }
                        if (!herPage(page, origin)) {
                            throw new IllegalStateException("not her page");
                        }
                        prefs.edit().putLong(KEY_FRESH_AUTH_AT, System.currentTimeMillis()).apply();
                        String quoted = JSONObject.quote(key);
                        tell(
                                page,
                                "(function(){if(window.AstraStationBridge&&typeof window.AstraStationBridge.onBiometricStepUpKey==='function'){"
                                        + "window.AstraStationBridge.onBiometricStepUpKey("
                                        + quoted
                                        + ");}else if(window.astraNaviUnlocked){window.astraNaviUnlocked("
                                        + quoted
                                        + ");}})()");
                    },
                    not);
        } catch (InvalidKeyException | UnrecoverableKeyException gone) {
            forgetUnlock();
            not.run();
        } catch (Exception problem) {
            not.run();
        }
    }

    /**
     * Native biometric step-up retry triggered when ApprovalActionReceiver receives
     * HTTP 401 { need: "fresh-biometric" }. Prompts BiometricPrompt to unseal the device unlock
     * key, calls POST /unlock to refresh X-Session & fresh_auth_at, then retries POST /approve.
     * Never bypasses 403 { error: "pc-only-approval" }.
     */
    private void runNativeBiometricStepUpForApproval(
            final String targetId, final boolean isRecovery, final boolean allow, final int notifyId) {
        String sealed = prefs.getString(KEY_SEALED, null);
        String start = prefs.getString(KEY_SEAL_START, null);
        final String at = prefs.getString(KEY_ADDRESS, null);
        final String fp = prefs.getString(KEY_FINGERPRINT, null);
        final String bearer = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
        if (sealed == null
                || start == null
                || at == null
                || fp == null
                || bearer == null
                || !hasStrongCheck()) {
            // No hardware biometric key enrolled on this phone: Station WebView handles sign-in.
            return;
        }
        try {
            KeyStore store = KeyStore.getInstance(KEYSTORE);
            store.load(null);
            SecretKey seal = (SecretKey) store.getKey(SEAL_ALIAS, null);
            if (seal == null) throw new KeyPermanentlyInvalidatedException("gone");
            final byte[] bytes = Base64.decode(sealed, Base64.NO_WRAP);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(
                    Cipher.DECRYPT_MODE,
                    seal,
                    new GCMParameterSpec(128, Base64.decode(start, Base64.NO_WRAP)));
            check(
                    cipher,
                    R.string.check_step_up_title,
                    (Cipher ready) -> {
                        final String unlockKey =
                                new String(ready.doFinal(bytes), StandardCharsets.UTF_8);
                        if (!UNLOCK_KEY.matcher(unlockKey).matches()) {
                            throw new IllegalStateException("not a key");
                        }
                        prefs.edit().putLong(KEY_FRESH_AUTH_AT, System.currentTimeMillis()).apply();
                        retryApprovalAfterUnlockAsync(
                                at, fp, bearer, unlockKey, targetId, isRecovery, allow, notifyId);
                    },
                    () -> {
                        // Cancelled: leave user on Station screen to sign in manually.
                    });
        } catch (InvalidKeyException | UnrecoverableKeyException gone) {
            forgetUnlock();
        } catch (Exception ignored) {
            // Fall back to Station WebView sign-in.
        }
    }

    private void retryApprovalAfterUnlockAsync(
            final String at,
            final String fp,
            final String bearer,
            final String unlockKey,
            final String targetId,
            final boolean isRecovery,
            final boolean allow,
            final int notifyId) {
        Thread t =
                new Thread(
                        () -> {
                            HttpsURLConnection unlockConn = null;
                            HttpsURLConnection approveConn = null;
                            try {
                                unlockConn = PinnedTls.openPinned(at, fp, "/unlock");
                                unlockConn.setRequestMethod("POST");
                                unlockConn.setDoOutput(true);
                                unlockConn.setRequestProperty("Authorization", "Bearer " + bearer);
                                unlockConn.setRequestProperty("Content-Type", "application/json");
                                unlockConn.setRequestProperty("Accept", "application/json");
                                byte[] unlockPayload =
                                        new JSONObject()
                                                .put("key", unlockKey)
                                                .toString()
                                                .getBytes(StandardCharsets.UTF_8);
                                unlockConn.setFixedLengthStreamingMode(unlockPayload.length);
                                try (OutputStream out = unlockConn.getOutputStream()) {
                                    out.write(unlockPayload);
                                }
                                int unlockStatus = unlockConn.getResponseCode();
                                if (unlockStatus == 401) {
                                    // Revoked unlock key (password changed or disabled on PC): purge sealed material.
                                    root.post(this::forgetUnlock);
                                    return;
                                }
                                if (unlockStatus != 200) return;
                                JSONObject unlockJson =
                                        new JSONObject(readStreamFully(unlockConn.getInputStream()));
                                String freshSession = unlockJson.optString("session", "").trim();
                                if (!UNLOCK_KEY.matcher(freshSession).matches()) return;
                                long serverFreshAt =
                                        unlockJson.optLong("freshAuthAt", System.currentTimeMillis());
                                if (TokenVault.putToken(prefs, KEY_SESSION_TOKEN, freshSession)) {
                                    prefs.edit()
                                            .putLong(KEY_FRESH_AUTH_AT, serverFreshAt)
                                            .apply();
                                }
                                unlockConn.disconnect();
                                unlockConn = null;

                                String endpoint = isRecovery ? "/api/mission/inbox/act" : "/approve";
                                approveConn = PinnedTls.openPinned(at, fp, endpoint);
                                approveConn.setRequestMethod("POST");
                                approveConn.setDoOutput(true);
                                approveConn.setRequestProperty("Authorization", "Bearer " + bearer);
                                approveConn.setRequestProperty("X-Session", freshSession);
                                approveConn.setRequestProperty("Content-Type", "application/json");
                                approveConn.setRequestProperty("Accept", "application/json");
                                JSONObject approveJson =
                                        isRecovery
                                                ? new JSONObject()
                                                        .put("action", "decide_recovery")
                                                        .put("proposalId", targetId)
                                                        .put("allow", allow)
                                                : new JSONObject()
                                                        .put("id", targetId)
                                                        .put("allow", allow);
                                byte[] approvePayload =
                                        approveJson.toString().getBytes(StandardCharsets.UTF_8);
                                approveConn.setFixedLengthStreamingMode(approvePayload.length);
                                try (OutputStream out = approveConn.getOutputStream()) {
                                    out.write(approvePayload);
                                }
                                int approveStatus = approveConn.getResponseCode();
                                if (approveStatus >= 200 && approveStatus < 300) {
                                    NotificationManager nm =
                                            getSystemService(NotificationManager.class);
                                    if (nm != null && notifyId != 0) nm.cancel(notifyId);
                                    if (isRecovery) {
                                        if (nm != null) {
                                            nm.cancel(AlertPollerService.RECOVERY_NOTIFY_ID);
                                        }
                                        CompanionStateStore.noteRecoveryAnswered(
                                                MainActivity.this, targetId);
                                    } else {
                                        CompanionStateStore.noteApprovalAnswered(
                                                MainActivity.this, targetId);
                                    }
                                    AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                                    VoiceWidgetProvider.refreshAll(MainActivity.this);
                                    AlertPollerService.pollNow(MainActivity.this);
                                } else if (approveStatus == 403) {
                                    String errBody = readStreamFully(approveConn.getErrorStream());
                                    JSONObject errJson =
                                            errBody.isEmpty()
                                                    ? new JSONObject()
                                                    : new JSONObject(errBody);
                                    if ("pc-only-approval".equals(errJson.optString("error", ""))) {
                                        final String reason =
                                                errJson.optString(
                                                        "reason",
                                                        getString(R.string.approval_pc_only_body));
                                        if (isRecovery) {
                                            CompanionStateStore.markRecoveryPcOnly(
                                                    MainActivity.this, targetId);
                                        } else {
                                            CompanionStateStore.markApprovalPcOnly(
                                                    MainActivity.this, targetId);
                                        }
                                        AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                                        root.post(() -> showPcOnlyApprovalDialog(reason));
                                    }
                                }
                            } catch (Exception ignored) {
                                // Leave Station WebView visible for manual recovery.
                            } finally {
                                if (unlockConn != null) unlockConn.disconnect();
                                if (approveConn != null) approveConn.disconnect();
                            }
                        },
                        "astra-stepup-retry");
        t.setDaemon(true);
        t.start();
    }

    private void showPcOnlyApprovalDialog(String reason) {
        if (!alive()) return;
        if (asking != null) asking.dismiss();
        final Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        dialog.setCancelable(true);

        LinearLayout panel = panel();
        panel.addView(words(getString(R.string.approval_pc_only_title), 22f, true));
        panel.addView(
                words(
                        reason == null || reason.isEmpty()
                                ? getString(R.string.approval_pc_only_body)
                                : reason,
                        15f,
                        false));
        Button ok = button(R.string.trust_no, true);
        ok.setText(android.R.string.ok);
        ok.setOnClickListener((View v) -> dialog.dismiss());
        panel.addView(ok);

        FrameLayout.LayoutParams place = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(dp(18), dp(18), dp(18), dp(18));
        ScrollView scroll = new ScrollView(this);
        scroll.addView(panel, place);
        dialog.setContentView(scroll);
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        }
        asking = dialog;
        dialog.show();
    }

    private static String readStreamFully(InputStream in) {
        if (in == null) return "";
        StringBuilder sb = new StringBuilder();
        try (BufferedReader br =
                new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8))) {
            char[] buf = new char[1024];
            int n;
            while ((n = br.read(buf)) != -1 && sb.length() < 16_384) {
                sb.append(buf, 0, n);
            }
        } catch (Exception ignored) {
            return sb.toString();
        }
        return sb.toString();
    }

    /** Something other than her certificate answered: the page goes, and the user is told. */
    private void notHer(WebView view, String at) {
        if (alive() && view == web) {
            showProblem(R.string.mismatch_title, R.string.mismatch_words, at, false);
        }
    }

    private void dropWeb() {
        denyPendingWebPermission();
        if (web == null) return;
        WebView old = web;
        web = null;
        old.stopLoading();
        if (root != null) root.removeView(old);
        old.destroy();
    }

    /** First contact set up by hand: nothing is pinned yet, so the person compares by eye. */
    private void askWhetherItIsHer(final String at, final String seen) {
        dropWeb();
        ask(R.string.trust_before, R.string.trust_after, at, seen, () -> {
            // A certificate trusted anew is a PC no kept key was made for.
            forgetUnlock();
            prefs.edit().putString(KEY_FINGERPRINT, seen).apply();
            showStation();
        }, this::startOver);
    }

    private void startOver() {
        cancelVoiceNow();
        dropWeb();
        forgetUnlock();
        AlertPollerService.cancel(this);
        PresenceMonitorService.cancel(this);
        synchronized (outboxLock) {
            prefs.edit().clear().apply();
        }
        OfflineTurnQueue.clearAll(this);
        WebStorage.getInstance().deleteAllData();
        AstraStatusWidgetProvider.refreshAll(this);
        VoiceWidgetProvider.refreshAll(this);
        showSetup();
    }

    // ---------------------------------------------------------------- the screens that are not her page
    //
    // Drawn the way her page is: paper panels on the page's colour, one colour for every
    // outline, hard shadows set off down and to the right, her name on a plate in the bar
    // at the top. All of it is made here; there is no layout file.

    private int dp(float value) {
        return Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, value, getResources().getDisplayMetrics()));
    }

    /** A flat box: a fill and, when a width is given, an outline in the colour of the text. */
    private GradientDrawable box(int fill, float outline) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        if (outline > 0f) shape.setStroke(dp(outline), getColor(R.color.text));
        return shape;
    }

    /** A box standing off the page: the same box with a hard shadow of the given colour. */
    private LayerDrawable raised(Drawable face, int shadow, int drop) {
        LayerDrawable layers = new LayerDrawable(new Drawable[] {box(shadow, 0f), face});
        layers.setLayerInset(0, drop, drop, 0, 0);
        layers.setLayerInset(1, 0, 0, drop, drop);
        return layers;
    }

    private TextView words(CharSequence text, float size, boolean bold) {
        TextView view = new TextView(this);
        view.setText(text);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, size);
        view.setTextColor(getColor(R.color.text));
        view.setLineSpacing(0f, bold ? 1.15f : 1.3f);
        if (bold) view.setTypeface(Typeface.DEFAULT_BOLD);
        view.setPadding(0, 0, 0, dp(12));
        return view;
    }

    /** One numbered step: the number in its own column, so a second line of words lines up. */
    private LinearLayout step(int number, int text) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        TextView count = words(number + ".", 16f, true);
        count.setLineSpacing(0f, 1.3f);
        row.addView(count, new LinearLayout.LayoutParams(dp(26), ViewGroup.LayoutParams.WRAP_CONTENT));
        row.addView(words(getString(text), 16f, false), new LinearLayout.LayoutParams(
                0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        return row;
    }

    /**
     * A button like the ones on her page: an outlined face with a hard shadow, which it
     * moves into while it is held down.
     */
    private Button button(int label, boolean main) {
        Button view = new Button(this);
        view.setText(label);
        view.setAllCaps(false);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f);
        view.setTypeface(Typeface.DEFAULT_BOLD);
        // The pink is the same in the light and in the dark, so the words on it always are.
        view.setTextColor(getColor(main ? R.color.ink : R.color.text));
        int fill = getColor(main ? R.color.blush : R.color.card);
        int drop = dp(4);
        LayerDrawable held = new LayerDrawable(new Drawable[] {box(fill, 2.5f)});
        held.setLayerInset(0, 0, 0, drop, drop);
        StateListDrawable face = new StateListDrawable();
        face.addState(new int[] {android.R.attr.state_pressed}, held);
        face.addState(new int[] {}, raised(box(fill, 2.5f), getColor(R.color.text), drop));
        view.setBackground(face);
        view.setPadding(dp(18), dp(12), dp(18) + drop, dp(12) + drop);
        view.setMinHeight(dp(58));
        view.setMinimumHeight(dp(58));
        StateListAnimator press = new StateListAnimator();
        press.addState(new int[] {android.R.attr.state_pressed}, slide(view, drop - dp(1)));
        press.addState(new int[] {}, slide(view, 0f));
        view.setStateListAnimator(press);
        LinearLayout.LayoutParams place = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(0, dp(6), 0, dp(6));
        view.setLayoutParams(place);
        return view;
    }

    private static Animator slide(View view, float to) {
        AnimatorSet both = new AnimatorSet();
        both.playTogether(
                ObjectAnimator.ofFloat(view, View.TRANSLATION_X, to),
                ObjectAnimator.ofFloat(view, View.TRANSLATION_Y, to));
        both.setDuration(70L);
        return both;
    }

    /** A panel of "paper" with its outline and shadow, holding one screen's worth of words. */
    private LinearLayout panel() {
        int drop = dp(5);
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setBackground(raised(box(getColor(R.color.card), 2.5f), getColor(R.color.text), drop));
        panel.setPadding(dp(20), dp(20), dp(20) + drop, dp(14) + drop);
        return panel;
    }

    /** The bar at the top of her page: her name on its plate, and what this project is. */
    private LinearLayout nameBar() {
        int drop = dp(3);
        LinearLayout bar = new LinearLayout(this);
        bar.setOrientation(LinearLayout.VERTICAL);
        bar.setBackgroundColor(getColor(R.color.top));
        bar.setPadding(dp(16), dp(12), dp(16), dp(10));
        TextView plate = new TextView(this);
        plate.setText(R.string.app_name);
        plate.setTextSize(TypedValue.COMPLEX_UNIT_SP, 21f);
        plate.setTypeface(Typeface.DEFAULT_BOLD);
        plate.setTextColor(getColor(R.color.ink));
        GradientDrawable face = new GradientDrawable();
        face.setColor(getColor(R.color.sun));
        face.setStroke(dp(2.5f), getColor(R.color.top_text));
        plate.setBackground(raised(face, getColor(R.color.paper), drop));
        plate.setPadding(dp(12), dp(2), dp(12) + drop, dp(4) + drop);
        plate.setRotation(-1.5f);
        bar.addView(plate, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        TextView fan = new TextView(this);
        fan.setText(R.string.fan_line);
        fan.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        fan.setTypeface(Typeface.DEFAULT_BOLD);
        fan.setTextColor(getColor(R.color.top_text));
        fan.setAlpha(0.8f);
        fan.setPadding(0, dp(4), 0, 0);
        bar.addView(fan);
        return bar;
    }

    /**
     * The fan notice, along the bottom where her page has its composer: on every screen
     * of this app, in the colour the bar below it has, with a line along its top.
     */
    private TextView notice() {
        TextView view = new TextView(this);
        view.setText(R.string.notice);
        view.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        view.setTextColor(getColor(R.color.soft));
        view.setLineSpacing(0f, 1.25f);
        LayerDrawable ground = new LayerDrawable(new Drawable[] {
            box(getColor(R.color.text), 0f), box(getColor(R.color.card), 0f)
        });
        ground.setLayerInset(1, 0, dp(2.5f), 0, 0);
        view.setBackground(ground);
        view.setPadding(dp(16), dp(12), dp(16), dp(10));
        return view;
    }

    /**
     * Clears the app for one screen of its own and returns the panel to fill: the bar
     * with her name above it, the fan notice below.
     */
    private LinearLayout sheet() {
        dropWeb();
        LinearLayout whole = new LinearLayout(this);
        whole.setOrientation(LinearLayout.VERTICAL);
        whole.addView(nameBar(), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        // The band under her page's header, in the colour it has when she is calm.
        View band = new View(this);
        band.setBackgroundColor(getColor(R.color.paper));
        whole.addView(band, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(4)));
        LinearLayout panel = panel();
        FrameLayout.LayoutParams place = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        place.setMargins(dp(16), dp(20), dp(16), dp(20));
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(false);
        scroll.addView(panel, place);
        whole.addView(scroll, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        whole.addView(notice(), new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.removeAllViews();
        root.addView(whole, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        attachPttOverlayIfVisible();
        return panel;
    }

    private void showSetup() {
        screen = this::showSetup;
        LinearLayout sheet = sheet();
        sheet.addView(words(getString(R.string.setup_title), 26f, true));
        sheet.addView(step(1, R.string.setup_step_1));
        sheet.addView(step(2, R.string.setup_step_2));
        TextView label = words(getString(R.string.setup_label), 15f, true);
        label.setPadding(0, dp(6), 0, dp(6));
        sheet.addView(label);
        final EditText where = new EditText(this);
        where.setHint(R.string.setup_hint);
        where.setSingleLine(true);
        where.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        where.setImeOptions(EditorInfo.IME_ACTION_GO);
        where.setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f);
        where.setTextColor(getColor(R.color.text));
        where.setHintTextColor((getColor(R.color.soft) & 0x00FFFFFF) | 0x99000000);
        // Outlined like the boxes on her page, and in pink while it is being typed in.
        GradientDrawable typing = new GradientDrawable();
        typing.setColor(getColor(R.color.card));
        typing.setStroke(dp(3.5f), getColor(R.color.blush));
        StateListDrawable frame = new StateListDrawable();
        frame.addState(new int[] {android.R.attr.state_focused}, typing);
        frame.addState(new int[] {}, box(getColor(R.color.card), 2.5f));
        where.setBackground(frame);
        where.setPadding(dp(14), dp(14), dp(14), dp(14));
        where.setMinHeight(dp(58));
        where.setMinimumHeight(dp(58));
        LinearLayout.LayoutParams wide = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        wide.setMargins(0, 0, 0, dp(10));
        sheet.addView(where, wide);
        // Said in the page's way of saying something is wrong: dark words on pink.
        final TextView problem = words("", 15f, true);
        problem.setTextColor(getColor(R.color.ink));
        problem.setBackground(box(getColor(R.color.blush), 2.5f));
        problem.setPadding(dp(12), dp(10), dp(12), dp(10));
        problem.setVisibility(View.GONE);
        final Runnable connect = () -> {
            String typed = where.getText().toString().trim()
                    .replaceFirst("^https?://", "").replaceFirst("/.*$", "");
            if (PrivateMeshValidator.requiresExplicitPinAuthority(typed)) {
                problem.setText(R.string.mesh_pin_required_setup);
                problem.setVisibility(View.VISIBLE);
                return;
            }
            if (!isHomeAddress(typed)) {
                problem.setText(R.string.setup_bad_address);
                problem.setVisibility(View.VISIBLE);
                return;
            }
            // Whatever answers there is not yet known to be the PC a kept key was made for.
            forgetUnlock();
            prefs.edit()
                    .putString(KEY_ADDRESS, typed)
                    .putString(CompanionStateStore.KEY_MESH_TYPE, "lan")
                    .remove(KEY_FINGERPRINT)
                    .apply();
            showStation();
        };
        where.setOnEditorActionListener((view, action, event) -> {
            connect.run();
            return true;
        });
        sheet.addView(problem, new LinearLayout.LayoutParams(wide));
        Button go = button(R.string.setup_connect, true);
        go.setOnClickListener((View view) -> connect.run());
        sheet.addView(go);

        Button scanQrSetup = button(R.string.mesh_scan_qr_button, false);
        scanQrSetup.setOnClickListener((View view) -> launchQrScanner());
        sheet.addView(scanQrSetup);

        Button openMeshSetup = button(R.string.setup_open_mesh, false);
        openMeshSetup.setOnClickListener((View view) -> showCompanionSettings());
        sheet.addView(openMeshSetup);

        if (!PrivateMeshValidator.isActiveVpnTransport(this)) {
            TextView vpnHint = words(getString(R.string.mesh_vpn_hint), 13f, false);
            vpnHint.setTextColor(getColor(R.color.soft));
            vpnHint.setPadding(0, dp(4), 0, dp(4));
            sheet.addView(vpnHint);
        }

        final TextView discoveredHeader = words(getString(R.string.setup_discovered), 15f, true);
        discoveredHeader.setPadding(0, dp(10), 0, dp(4));
        discoveredHeader.setVisibility(View.GONE);
        sheet.addView(discoveredHeader);

        final LinearLayout discoveredList = new LinearLayout(this);
        discoveredList.setOrientation(LinearLayout.VERTICAL);
        sheet.addView(discoveredList);
        startNsdDiscovery(discoveredHeader, discoveredList, where, connect);

        TextView network = words(getString(R.string.setup_network), 14f, false);
        network.setTextColor(getColor(R.color.soft));
        network.setPadding(0, dp(10), 0, dp(8));
        sheet.addView(network);
        TextView browser = words(getString(R.string.setup_browser), 14f, false);
        browser.setTextColor(getColor(R.color.soft));
        browser.setPadding(0, 0, 0, dp(8));
        sheet.addView(browser);
    }

    private static String sanitizeNsdLabel(String raw) {
        if (raw == null) return "Astra Navi";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < raw.length(); i++) {
            char ch = raw.charAt(i);
            if (ch >= 0x20 && ch != 0x7f) sb.append(ch);
            if (sb.length() >= 40) break;
        }
        String clean = sb.toString().trim();
        return clean.isEmpty() ? "Astra Navi" : clean;
    }

    @SuppressWarnings("deprecation")
    private void startNsdDiscovery(
            final TextView header,
            final LinearLayout container,
            final EditText addressInput,
            final Runnable connectAction) {
        stopNsdDiscovery();
        // Never allow passive LAN mDNS discovery to override or prompt when already pinned.
        if (prefs.getString(KEY_FINGERPRINT, null) != null) return;
        final NsdManager mgr = getSystemService(NsdManager.class);
        if (mgr == null) return;
        nsdManager = mgr;
        nsdDiscovery =
                new NsdManager.DiscoveryListener() {
                    @Override
                    public void onStartDiscoveryFailed(String serviceType, int errorCode) {}

                    @Override
                    public void onStopDiscoveryFailed(String serviceType, int errorCode) {}

                    @Override
                    public void onDiscoveryStarted(String serviceType) {}

                    @Override
                    public void onDiscoveryStopped(String serviceType) {}

                    @Override
                    public void onServiceFound(NsdServiceInfo serviceInfo) {
                        mgr.resolveService(
                                serviceInfo,
                                new NsdManager.ResolveListener() {
                                    @Override
                                    public void onResolveFailed(NsdServiceInfo si, int errorCode) {}

                                    @Override
                                    public void onServiceResolved(final NsdServiceInfo resolved) {
                                        if (resolved.getHost() == null) return;
                                        java.util.Map<String, byte[]> attrs = resolved.getAttributes();
                                        if (attrs != null) {
                                            byte[] proto = attrs.get("proto");
                                            if (proto != null) {
                                                String protoVal = new String(proto, StandardCharsets.UTF_8);
                                                if (!"https".equalsIgnoreCase(protoVal)) return;
                                            }
                                        }
                                        final String host = resolved.getHost().getHostAddress();
                                        final String candidate = host + ":" + resolved.getPort();
                                        if (!isHomeAddress(candidate)) return;
                                        final String label =
                                                sanitizeNsdLabel(resolved.getServiceName())
                                                        + " ("
                                                        + candidate
                                                        + ")";
                                        root.post(
                                                () -> {
                                                    if (!alive() || container.getChildCount() >= 12) return;
                                                    for (int i = 0; i < container.getChildCount(); i++) {
                                                        View child = container.getChildAt(i);
                                                        if (candidate.equals(child.getTag())) return;
                                                    }
                                                    header.setVisibility(View.VISIBLE);
                                                    Button pick = button(R.string.setup_connect, false);
                                                    pick.setText(label);
                                                    pick.setTag(candidate);
                                                    pick.setOnClickListener(
                                                            (View v) -> {
                                                                addressInput.setText(candidate);
                                                                connectAction.run();
                                                            });
                                                    container.addView(pick);
                                                });
                                    }
                                });
                    }

                    @Override
                    public void onServiceLost(NsdServiceInfo serviceInfo) {}
                };
        try {
            mgr.discoverServices("_astranavi._tcp.", NsdManager.PROTOCOL_DNS_SD, nsdDiscovery);
        } catch (Exception ignored) {
            nsdDiscovery = null;
        }
    }

    private void stopNsdDiscovery() {
        NsdManager mgr = nsdManager;
        NsdManager.DiscoveryListener listener = nsdDiscovery;
        nsdDiscovery = null;
        if (mgr != null && listener != null) {
            try {
                mgr.stopServiceDiscovery(listener);
            } catch (Exception ignored) {
                // ignore if already stopped or torn down
            }
        }
    }

    private void showProblem(int title, int explanation, String at, boolean mayRetry) {
        screen = () -> showProblem(title, explanation, at, mayRetry);
        LinearLayout sheet = sheet();
        sheet.addView(words(getString(title), 24f, true));
        TextView told = words(getString(explanation, at), 16f, false);
        told.setPadding(0, 0, 0, dp(14));
        sheet.addView(told);
        if (mayRetry && prefs.getString(KEY_FINGERPRINT, null) != null) {
            CompanionStateStore.OfflineContextSummary summary =
                    CompanionStateStore.refreshOfflineCache(this);
            TextView offlineBanner = words(formatOfflineBanner(summary), 13f, true);
            offlineBanner.setTextColor(getColor(R.color.ink));
            offlineBanner.setBackground(box(getColor(R.color.sun), 2f));
            offlineBanner.setPadding(dp(10), dp(8), dp(10), dp(8));
            LinearLayout.LayoutParams bannerLp =
                    new LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            bannerLp.setMargins(0, 0, 0, dp(10));
            sheet.addView(offlineBanner, bannerLp);

            Button offlineChat = button(R.string.offline_open_button, true);
            offlineChat.setOnClickListener((View v) -> showOfflineChat(null));
            sheet.addView(offlineChat);

            Button pttBtn = button(R.string.ptt_open_button, false);
            pttBtn.setOnClickListener((View v) -> showNativePtt(null));
            sheet.addView(pttBtn);

            EditText draft = new EditText(this);
            draft.setHint(R.string.outbox_hint);
            draft.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
            draft.setMinLines(2);
            draft.setTextColor(getColor(R.color.text));
            draft.setHintTextColor(getColor(R.color.soft));
            draft.setBackground(box(getColor(R.color.page), 2f));
            draft.setPadding(dp(12), dp(10), dp(12), dp(10));
            sheet.addView(draft, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
            final TextView countLabel = words("", 13f, false);
            countLabel.setTextColor(getColor(R.color.soft));
            updateNativeOutboxLabel(countLabel);
            Button queue = button(R.string.outbox_queue, false);
            queue.setOnClickListener((View v) -> {
                String text = draft.getText() == null ? "" : draft.getText().toString().trim();
                if (text.isEmpty()) return;
                enqueueNativeOutbox(text);
                draft.setText("");
                updateNativeOutboxLabel(countLabel);
            });
            sheet.addView(queue);
            sheet.addView(countLabel);
        }
        if (mayRetry) {
            Button again = button(R.string.try_again, false);
            again.setOnClickListener((View view) -> showStation());
            sheet.addView(again);

            Button settingsBtn = button(R.string.companion_settings_button, false);
            settingsBtn.setOnClickListener((View view) -> showCompanionSettings());
            sheet.addView(settingsBtn);
        }
        Button over = button(R.string.start_over, !mayRetry);
        over.setOnClickListener((View view) -> startOver());
        sheet.addView(over);
    }

    /**
     * Native Pocket Astra Offline Mode backed by our on-device GGUF small language model
     * (OnDeviceLlmEngine), cached non-secret Mission Inbox continuity summary, and durable
     * OfflineTurnQueue -> POST /api/sync/offline-turns.
     */
    private void showOfflineChat(final String autoPrompt) {
        screen = () -> showOfflineChat(null);
        LinearLayout panel = sheet();

        final CompanionStateStore.OfflineContextSummary initialSummary =
                CompanionStateStore.refreshOfflineCache(this);

        LinearLayout headerRow = new LinearLayout(this);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.CENTER_VERTICAL);
        ImageView face = new ImageView(this);
        face.setImageBitmap(AstraFaceRenderer.render(AstraFaceRenderer.Expression.OFFLINE, 180));
        LinearLayout.LayoutParams faceLp = new LinearLayout.LayoutParams(dp(64), dp(64));
        faceLp.setMargins(0, 0, dp(12), dp(8));
        headerRow.addView(face, faceLp);

        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        titleCol.addView(words(getString(R.string.offline_chat_title), 20f, true));
        final TextView modelInfo = words(formatOfflineBanner(initialSummary), 13f, true);
        modelInfo.setTextColor(getColor(R.color.soft));
        titleCol.addView(modelInfo);
        headerRow.addView(
                titleCol,
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        panel.addView(headerRow);

        // Cached non-secret Mission Inbox continuity summary card (instant "Where were we?" offline)
        LinearLayout missionCard = new LinearLayout(this);
        missionCard.setOrientation(LinearLayout.VERTICAL);
        missionCard.setBackground(box(getColor(R.color.page), 2f));
        missionCard.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams missionCardLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        missionCardLp.setMargins(0, dp(4), 0, dp(8));

        TextView missionHeader = words(getString(R.string.offline_mission_context_title), 14f, true);
        missionHeader.setPadding(0, 0, 0, dp(4));
        missionCard.addView(missionHeader);

        final TextView missionBody = words(formatMissionContextLines(initialSummary), 13f, false);
        missionBody.setTextColor(getColor(R.color.soft));
        missionBody.setPadding(0, 0, 0, dp(6));
        missionCard.addView(missionBody);
        panel.addView(missionCard, missionCardLp);

        final LinearLayout transcript = new LinearLayout(this);
        transcript.setOrientation(LinearLayout.VERTICAL);

        final EditText input = new EditText(this);
        input.setHint(R.string.offline_chat_hint);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        input.setMinLines(2);
        input.setTextColor(getColor(R.color.text));
        input.setHintTextColor(getColor(R.color.soft));
        input.setBackground(box(getColor(R.color.page), 2f));
        input.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams inputLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        inputLp.setMargins(0, dp(4), 0, dp(8));
        panel.addView(input, inputLp);

        final TextView statusLine = words("", 13f, true);
        statusLine.setTextColor(getColor(R.color.soft));
        panel.addView(statusLine);

        final Runnable showInstantRecap =
                () -> {
                    CompanionStateStore.OfflineContextSummary snap =
                            CompanionStateStore.refreshOfflineCache(MainActivity.this);
                    String recap = snap.buildWhereWereWeSummary();
                    modelInfo.setText(formatOfflineBanner(snap));
                    missionBody.setText(formatMissionContextLines(snap));
                    TextView u = words("You: " + getString(R.string.offline_where_were_we_button), 15f, true);
                    TextView a = words("Astra (cached context): " + recap, 15f, false);
                    a.setBackground(box(getColor(R.color.sun), 2f));
                    a.setTextColor(getColor(R.color.ink));
                    a.setPadding(dp(10), dp(8), dp(10), dp(8));
                    transcript.addView(a, 0);
                    transcript.addView(u, 0);
                    statusLine.setText("Instant local mission recap (offline cache)");
                    pttSpeechHelper.speakIfAllowed(MainActivity.this, recap);
                    Log.i("AstraOfflineUi", "Instant offline recap served replyLen=" + recap.length());
                };

        Button whereBtn = button(R.string.offline_where_were_we_button, false);
        whereBtn.setOnClickListener((View v) -> showInstantRecap.run());
        panel.addView(whereBtn);

        final Button sendBtn = button(R.string.offline_chat_send, true);
        final Runnable submitOffline =
                () -> {
                    if (offlineGenerating) return;
                    final String prompt =
                            input.getText() == null ? "" : input.getText().toString().trim();
                    if (prompt.isEmpty()) return;
                    input.setText("");
                    if (isWhereWereWePrompt(prompt)) {
                        showInstantRecap.run();
                        return;
                    }
                    offlineGenerating = true;
                    sendBtn.setEnabled(false);
                    statusLine.setText(R.string.offline_chat_thinking);

                    final TextView userBubble = words("You: " + prompt, 15f, true);
                    final TextView replyBubble = words("Astra (local): …", 15f, false);
                    replyBubble.setBackground(box(getColor(R.color.page), 2f));
                    replyBubble.setPadding(dp(10), dp(8), dp(10), dp(8));
                    transcript.addView(replyBubble, 0);
                    transcript.addView(userBubble, 0);

                    Thread t =
                            new Thread(
                                    () -> {
                                        OnDeviceLlmEngine.ReplyResult res =
                                                OnDeviceLlmEngine.generateOfflineReply(
                                                        MainActivity.this,
                                                        prompt,
                                                        64,
                                                        partial ->
                                                                root.post(
                                                                        () -> {
                                                                            if (alive()) {
                                                                                replyBubble.setText(
                                                                                        "Astra (local): "
                                                                                                + partial);
                                                                            }
                                                                        }));
                                        String finalReply =
                                                res.ok && !res.reply.isEmpty()
                                                        ? res.reply
                                                        : ("Error: "
                                                                + (res.error == null
                                                                        ? "Model unavailable"
                                                                        : res.error));
                                        String modelLabel =
                                                res.ok ? res.modelName : "on-device-unavailable";
                                        if (res.ok && !res.reply.isEmpty()) {
                                            OfflineTurnQueue.enqueue(
                                                    MainActivity.this,
                                                    prompt,
                                                    res.reply,
                                                    "offline",
                                                    modelLabel);
                                            CompanionStateStore.refreshOfflineCache(MainActivity.this);
                                            AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                                            VoiceWidgetProvider.refreshAll(MainActivity.this);
                                        }
                                        final CompanionStateStore.OfflineContextSummary updatedSummary =
                                                CompanionStateStore.refreshOfflineCache(MainActivity.this);
                                        Log.i(
                                                "AstraOfflineUi",
                                                "Offline turn ok="
                                                        + res.ok
                                                        + " model="
                                                        + modelLabel
                                                        + " tokens="
                                                        + res.generatedTokens
                                                        + " ms="
                                                        + res.durationMs
                                                        + " replyLen="
                                                        + finalReply.length()
                                                        + " queued="
                                                        + updatedSummary.queuedTurnCount);
                                        root.post(
                                                () -> {
                                                    offlineGenerating = false;
                                                    if (!alive()) return;
                                                    sendBtn.setEnabled(true);
                                                    replyBubble.setText(
                                                            "Astra (" + modelLabel + "): " + finalReply);
                                                    statusLine.setText(
                                                            res.ok
                                                                    ? ("Generated "
                                                                            + res.generatedTokens
                                                                            + " tokens in "
                                                                            + res.durationMs
                                                                            + " ms · Queued for PC sync")
                                                                    : finalReply);
                                                    modelInfo.setText(formatOfflineBanner(updatedSummary));
                                                    missionBody.setText(
                                                            formatMissionContextLines(updatedSummary));
                                                    if (res.ok && !res.reply.isEmpty()) {
                                                        pttSpeechHelper.speakIfAllowed(
                                                                MainActivity.this, res.reply);
                                                    }
                                                });
                                    },
                                    "astra-offline-chat");
                    t.setDaemon(true);
                    t.start();
                };
        sendBtn.setOnClickListener((View v) -> submitOffline.run());
        panel.addView(sendBtn);

        panel.addView(transcript);
        renderOfflineTranscript(transcript);

        Button syncBtn = button(R.string.offline_sync_now, false);
        syncBtn.setOnClickListener(
                (View v) -> {
                    statusLine.setText("Syncing queued turns to PC Station…");
                    OfflineSyncManager.syncNowAsync(
                            this,
                            (ok, synced, remaining, detail) ->
                                    root.post(
                                            () -> {
                                                if (!alive()) return;
                                                CompanionStateStore.OfflineContextSummary syncedSummary =
                                                        CompanionStateStore.refreshOfflineCache(
                                                                MainActivity.this);
                                                statusLine.setText(detail);
                                                modelInfo.setText(formatOfflineBanner(syncedSummary));
                                                missionBody.setText(
                                                        formatMissionContextLines(syncedSummary));
                                                renderOfflineTranscript(transcript);
                                                AstraStatusWidgetProvider.refreshAll(
                                                        MainActivity.this);
                                            }));
                });
        panel.addView(syncBtn);

        Button pttBtn = button(R.string.ptt_open_button, false);
        pttBtn.setOnClickListener((View v) -> showNativePtt(null));
        panel.addView(pttBtn);

        Button settingsBtn = button(R.string.companion_settings_button, false);
        settingsBtn.setOnClickListener((View v) -> showCompanionSettings());
        panel.addView(settingsBtn);

        Button reconnectBtn = button(R.string.offline_back_station, false);
        reconnectBtn.setOnClickListener((View v) -> showStation());
        panel.addView(reconnectBtn);

        // Security: prefill only — never auto-submit prompts from an exported Activity intent.
        if (autoPrompt != null && !autoPrompt.trim().isEmpty()) {
            input.setText(autoPrompt.trim());
        }
    }

    private String formatOfflineBanner(CompanionStateStore.OfflineContextSummary summary) {
        if (summary == null) {
            return getString(R.string.offline_mode_no_model_banner, 0);
        }
        if (summary.modelReady) {
            String modelTag = summary.modelLabel.isEmpty() ? "SmolLM2-135M" : summary.modelLabel;
            if (summary.queuedTurnCount == 1) {
                return getString(R.string.offline_mode_ready_banner_one, modelTag);
            }
            return getString(
                    R.string.offline_mode_ready_banner, modelTag, summary.queuedTurnCount);
        }
        return getString(R.string.offline_mode_no_model_banner, summary.queuedTurnCount);
    }

    private String formatMissionContextLines(CompanionStateStore.OfflineContextSummary summary) {
        if (summary == null || !summary.hasMissionContext()) {
            return getString(R.string.offline_mission_context_empty);
        }
        StringBuilder sb = new StringBuilder();
        if (!summary.activeObjectiveTitle.isEmpty()) {
            sb.append("Objective: ").append(summary.activeObjectiveTitle);
        }
        if (!summary.pendingRecoveryStep.isEmpty()) {
            if (sb.length() > 0) sb.append("\n");
            sb.append("Recovery: ").append(summary.pendingRecoveryStep);
        }
        if (!summary.pendingHandoffTitle.isEmpty()) {
            if (sb.length() > 0) sb.append("\n");
            sb.append("Handoff: ").append(summary.pendingHandoffTitle);
        }
        return sb.toString();
    }

    private static boolean isWhereWereWePrompt(String prompt) {
        if (prompt == null) return false;
        String lower = prompt.trim().toLowerCase(Locale.ROOT).replaceAll("[?!.,]+$", "").trim();
        return "where were we".equals(lower)
                || "catch me up".equals(lower)
                || "mission status".equals(lower)
                || "what were we doing".equals(lower);
    }

    /**
     * Native Push-to-Talk panel with crisp reply banner, opt-in spoken reply toggle (default OFF,
     * honors DND/mute), explicit state transitions (Listening… -> Sending… -> Replied / Station
     * unreachable — switched to Offline Astra), and automatic SmolLM2-135M fallback + OfflineTurnQueue.
     */
    private void showNativePtt(final String prefillPrompt) {
        screen = () -> showNativePtt(null);
        LinearLayout panel = sheet();

        final CompanionStateStore.OfflineContextSummary initialSummary =
                CompanionStateStore.refreshOfflineCache(this);

        LinearLayout headerRow = new LinearLayout(this);
        headerRow.setOrientation(LinearLayout.HORIZONTAL);
        headerRow.setGravity(Gravity.CENTER_VERTICAL);
        final ImageView face = new ImageView(this);
        face.setImageBitmap(
                AstraFaceRenderer.render(
                        CompanionStateStore.read(this).online
                                ? AstraFaceRenderer.Expression.HAPPY_CALM
                                : AstraFaceRenderer.Expression.OFFLINE,
                        180));
        LinearLayout.LayoutParams faceLp = new LinearLayout.LayoutParams(dp(64), dp(64));
        faceLp.setMargins(0, 0, dp(12), dp(8));
        headerRow.addView(face, faceLp);

        LinearLayout titleCol = new LinearLayout(this);
        titleCol.setOrientation(LinearLayout.VERTICAL);
        titleCol.addView(words(getString(R.string.ptt_title), 20f, true));
        final TextView statePill = words(getString(R.string.ptt_state_ready), 14f, true);
        statePill.setTextColor(getColor(R.color.ink));
        statePill.setBackground(box(getColor(R.color.sun), 2f));
        statePill.setPadding(dp(10), dp(6), dp(10), dp(6));
        titleCol.addView(statePill);
        headerRow.addView(
                titleCol,
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
        panel.addView(headerRow);

        // Crisp native PTT reply banner card
        final LinearLayout replyBannerCard = new LinearLayout(this);
        replyBannerCard.setOrientation(LinearLayout.VERTICAL);
        replyBannerCard.setBackground(box(getColor(R.color.page), 2f));
        replyBannerCard.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams replyCardLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        replyCardLp.setMargins(0, dp(6), 0, dp(8));

        final TextView replyBannerTitle = words(getString(R.string.ptt_state_ready), 13f, true);
        replyBannerTitle.setTextColor(getColor(R.color.soft));
        replyBannerTitle.setPadding(0, 0, 0, dp(4));
        replyBannerCard.addView(replyBannerTitle);

        final TextView replyBannerBody =
                words(
                        pttBannerReplyText.isEmpty()
                                ? formatOfflineBanner(initialSummary)
                                : ("Astra: " + pttBannerReplyText),
                        15f,
                        false);
        replyBannerBody.setPadding(0, 0, 0, dp(4));
        replyBannerCard.addView(replyBannerBody);

        final TextView offlineBannerNote = words(formatOfflineBanner(initialSummary), 12f, false);
        offlineBannerNote.setTextColor(getColor(R.color.soft));
        offlineBannerNote.setPadding(0, 0, 0, 0);
        replyBannerCard.addView(offlineBannerNote);
        panel.addView(replyBannerCard, replyCardLp);

        // Opt-in spoken reply toggle (default OFF; honors Station DND, system DND, & mute)
        final CheckBox spokenToggle = new CheckBox(this);
        spokenToggle.setText(R.string.ptt_spoken_toggle_label);
        spokenToggle.setTextColor(getColor(R.color.text));
        spokenToggle.setChecked(CompanionStateStore.isPttSpokenReplyEnabled(this));
        spokenToggle.setOnCheckedChangeListener(
                (btn, isChecked) -> {
                    CompanionStateStore.setPttSpokenReplyEnabled(MainActivity.this, isChecked);
                    if (!isChecked) pttSpeechHelper.stop();
                    refreshPttOverlaySpeakChip();
                });
        panel.addView(spokenToggle);

        final EditText pttInput = new EditText(this);
        pttInput.setHint(R.string.ptt_input_hint);
        pttInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        pttInput.setMinLines(2);
        pttInput.setTextColor(getColor(R.color.text));
        pttInput.setHintTextColor(getColor(R.color.soft));
        pttInput.setBackground(box(getColor(R.color.page), 2f));
        pttInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams pttInLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        pttInLp.setMargins(0, dp(8), 0, dp(8));
        panel.addView(pttInput, pttInLp);

        final Button voiceBtn = button(R.string.ptt_hold_voice_button, false);
        final Button opusStreamBtn = button(R.string.ptt_stream_opus_button, false);
        final Button bargeInBtn = button(R.string.ptt_barge_in_button, false);
        final Button sendPttBtn = button(R.string.ptt_send_button, true);
        bargeInBtn.setEnabled(false);

        voiceBtn.setOnClickListener(
                (View v) -> {
                    if (nativePttRecording) {
                        byte[] wav = stopNativePttVoiceCapture();
                        voiceBtn.setText(R.string.ptt_hold_voice_button);
                        if (wav == null) {
                            statePill.setText(R.string.ptt_state_ready);
                            replyBannerTitle.setText(R.string.ptt_state_ready);
                            replyBannerBody.setText("Hold a bit longer while speaking.");
                            return;
                        }
                        executeNativePttAudioAsync(
                                wav,
                                face,
                                statePill,
                                replyBannerTitle,
                                replyBannerBody,
                                offlineBannerNote,
                                sendPttBtn);
                    } else {
                        if (startNativePttVoiceCapture()) {
                            voiceBtn.setText(R.string.ptt_stop_voice_button);
                            statePill.setText(R.string.ptt_state_listening);
                            replyBannerTitle.setText(R.string.ptt_state_listening);
                            replyBannerBody.setText("Listening to microphone…");
                            face.setImageBitmap(
                                    AstraFaceRenderer.render(
                                            AstraFaceRenderer.Expression.FOCUSED_MISSION, 180));
                            showPttBanner(
                                    AstraFaceRenderer.Expression.FOCUSED_MISSION,
                                    getString(R.string.ptt_state_listening),
                                    "");
                            Log.i("AstraPtt", "PTT state=listening source=native");
                        } else {
                            replyBannerBody.setText("Allow microphone permission or type below.");
                        }
                    }
                });
        panel.addView(voiceBtn);

        opusStreamBtn.setOnClickListener(
                (View v) -> {
                    OpusVoiceStreamClient existing = opusStreamClient;
                    if (existing != null && existing.isActive()) {
                        if (existing.isCapturing()) {
                            // Phase 1: finish speaking — stop mic and send end-of-speech while
                            // keeping the pinned wss:// socket open to receive reply audio + reply-end.
                            opusStreamBtn.setText(R.string.ptt_stream_disconnect_button);
                            statePill.setText(R.string.ptt_state_sending);
                            replyBannerTitle.setText(R.string.ptt_state_sending);
                            replyBannerBody.setText(
                                    "Sent end-of-speech — waiting for Astra's audio reply…");
                            Thread endTurnThread =
                                    new Thread(
                                            () -> {
                                                existing.stopMicrophoneCapture();
                                                existing.sendEndOfSpeech();
                                            },
                                            "astra-opus-end-turn");
                            endTurnThread.setDaemon(true);
                            endTurnThread.start();
                            return;
                        }
                        // Phase 2: explicit disconnect after end-of-speech / reply playback.
                        opusStreamBtn.setText(R.string.ptt_stream_opus_button);
                        bargeInBtn.setEnabled(false);
                        Thread stopThread =
                                new Thread(
                                        () -> {
                                            existing.stopMicrophoneCapture();
                                            existing.close();
                                        },
                                        "astra-opus-stop");
                        stopThread.setDaemon(true);
                        stopThread.start();
                        opusStreamClient = null;
                        statePill.setText(R.string.ptt_state_ready);
                        replyBannerTitle.setText(R.string.ptt_state_ready);
                        return;
                    }
                    startOpusVoiceStreamFromPttUi(
                            face,
                            statePill,
                            replyBannerTitle,
                            replyBannerBody,
                            opusStreamBtn,
                            bargeInBtn,
                            voiceBtn);
                });
        panel.addView(opusStreamBtn);

        bargeInBtn.setOnClickListener(
                (View v) -> {
                    final OpusVoiceStreamClient activeStream = opusStreamClient;
                    if (activeStream == null || !activeStream.isActive()) return;
                    String interruptedLabel = getString(R.string.ptt_state_interrupted);
                    statePill.setText(interruptedLabel);
                    replyBannerTitle.setText(interruptedLabel);
                    Thread bargeThread =
                            new Thread(activeStream::triggerBargeIn, "astra-opus-barge-in");
                    bargeThread.setDaemon(true);
                    bargeThread.start();
                });
        panel.addView(bargeInBtn);

        sendPttBtn.setOnClickListener(
                (View v) -> {
                    if (pttInFlight) return;
                    String prompt =
                            pttInput.getText() == null ? "" : pttInput.getText().toString().trim();
                    if (prompt.isEmpty()) return;
                    pttInput.setText("");
                    executeNativePttTextAsync(
                            prompt,
                            face,
                            statePill,
                            replyBannerTitle,
                            replyBannerBody,
                            offlineBannerNote,
                            sendPttBtn);
                });
        panel.addView(sendPttBtn);

        Button offlineBtn = button(R.string.offline_open_button, false);
        offlineBtn.setOnClickListener((View v) -> showOfflineChat(null));
        panel.addView(offlineBtn);

        Button reconnectBtn = button(R.string.offline_back_station, false);
        reconnectBtn.setOnClickListener((View v) -> showStation());
        panel.addView(reconnectBtn);

        // Security: prefill only — never auto-submit prompts from an exported Activity intent.
        if (prefillPrompt != null && !prefillPrompt.trim().isEmpty()) {
            pttInput.setText(prefillPrompt.trim());
        }
    }

    private boolean startNativePttVoiceCapture() {
        cancelVoiceNow();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            return false;
        }
        int minBuf =
                AudioRecord.getMinBufferSize(
                        VOICE_RATE,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf > 0 ? minBuf * 2 : 6400, 6400);
        try {
            AudioFormat format =
                    new AudioFormat.Builder()
                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setSampleRate(VOICE_RATE)
                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                            .build();
            AudioRecord recorder =
                    new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.MIC)
                            .setAudioFormat(format)
                            .setBufferSizeInBytes(bufSize)
                            .build();
            if (recorder.getState() != AudioRecord.STATE_INITIALIZED) {
                recorder.release();
                return false;
            }
            ByteArrayOutputStream pcm = new ByteArrayOutputStream(32_000);
            voiceRecorder = recorder;
            voicePcm = pcm;
            voiceActive = true;
            nativePttRecording = true;
            recorder.startRecording();
            Thread t =
                    new Thread(
                            () -> {
                                byte[] chunk = new byte[2048];
                                while (voiceActive) {
                                    int n = recorder.read(chunk, 0, chunk.length);
                                    if (n > 0) {
                                        if (pcm.size() + n > MAX_VOICE_PCM_BYTES) break;
                                        pcm.write(chunk, 0, n);
                                    } else if (n < 0) {
                                        break;
                                    }
                                }
                            },
                            "astranavi-native-ptt-rec");
            voiceThread = t;
            t.start();
            return true;
        } catch (SecurityException | IllegalStateException | IllegalArgumentException err) {
            cancelVoiceNow();
            nativePttRecording = false;
            return false;
        }
    }

    private byte[] stopNativePttVoiceCapture() {
        nativePttRecording = false;
        AudioRecord recorder = voiceRecorder;
        Thread t = voiceThread;
        ByteArrayOutputStream pcm = voicePcm;
        voiceActive = false;
        voiceRecorder = null;
        voiceThread = null;
        voicePcm = null;
        if (recorder != null) {
            try {
                if (recorder.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    recorder.stop();
                }
            } catch (IllegalStateException ignored) {
                // already stopped
            }
            recorder.release();
        }
        if (t != null) {
            try {
                t.join(500L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (pcm == null || pcm.size() < 1600) return null;
        return wrapPcm16MonoWav(pcm.toByteArray());
    }

    private void startOpusVoiceStreamFromPttUi(
            final ImageView face,
            final TextView statePill,
            final TextView replyTitle,
            final TextView replyBody,
            final Button opusStreamBtn,
            final Button bargeInBtn,
            final Button fallbackVoiceBtn) {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            replyBody.setText("Allow microphone permission for 20ms Opus voice streaming.");
            return;
        }
        stopOpusVoiceStream();
        opusStreamBtn.setEnabled(false);
        statePill.setText(R.string.ptt_state_sending);
        replyTitle.setText(R.string.ptt_state_sending);
        replyBody.setText("Checking pinned Station voice stream capabilities…");

        Thread t =
                new Thread(
                        () -> {
                            final String at = prefs.getString(KEY_ADDRESS, null);
                            final String fp = prefs.getString(KEY_FINGERPRINT, null);
                            final String bearer = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
                            final String session = TokenVault.getToken(prefs, KEY_SESSION_TOKEN);
                            if (at == null || fp == null || bearer == null || bearer.isEmpty()) {
                                root.post(
                                        () -> {
                                            if (!alive()) return;
                                            opusStreamBtn.setEnabled(true);
                                            statePill.setText(R.string.ptt_state_ready);
                                            replyBody.setText("Pair with your PC Station first.");
                                        });
                                return;
                            }

                            OpusVoiceStreamClient.Capabilities caps =
                                    OpusVoiceStreamClient.probeCapabilities(
                                            at, fp, bearer, session);
                            if (!caps.reachable) {
                                root.post(
                                        () -> {
                                            if (!alive()) return;
                                            opusStreamBtn.setEnabled(true);
                                            statePill.setText(R.string.ptt_state_offline_fallback);
                                            replyTitle.setText(R.string.ptt_state_offline_fallback);
                                            replyBody.setText(
                                                    "Pinned TLS check failed or Station unreachable.");
                                        });
                                return;
                            }
                            if (!caps.supportsOpusWss) {
                                Log.i(
                                        "AstraOpusVoice",
                                        "Station lacks opus-wss-v1 (proto="
                                                + caps.protocolVersion
                                                + "), falling back to HTTP /api/companion/ptt");
                                root.post(
                                        () -> {
                                            if (!alive()) return;
                                            opusStreamBtn.setEnabled(true);
                                            replyBody.setText(
                                                    "Older Station detected — falling back to WAV PTT.");
                                            fallbackVoiceBtn.performClick();
                                        });
                                return;
                            }

                            OpusVoiceStreamClient client =
                                    new OpusVoiceStreamClient(
                                            MainActivity.this,
                                            new OpusVoiceStreamClient.Listener() {
                                                @Override
                                                public void onConnected(
                                                        String codec, int sampleRate) {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string
                                                                                .ptt_stream_stop_button);
                                                                bargeInBtn.setEnabled(true);
                                                                statePill.setText(
                                                                        R.string
                                                                                .ptt_state_streaming);
                                                                replyTitle.setText(
                                                                        R.string
                                                                                .ptt_state_streaming);
                                                                replyBody.setText(
                                                                        "Live pinned wss:// ("
                                                                                + codec
                                                                                + " "
                                                                                + sampleRate
                                                                                + " Hz, 20ms)");
                                                                face.setImageBitmap(
                                                                        AstraFaceRenderer.render(
                                                                                AstraFaceRenderer
                                                                                        .Expression
                                                                                        .FOCUSED_MISSION,
                                                                                180));
                                                            });
                                                }

                                                @Override
                                                public void onLaneChanged(
                                                        String lane, String reason) {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                replyTitle.setText(
                                                                        getString(
                                                                                        R.string
                                                                                                .ptt_state_streaming)
                                                                                + " ["
                                                                                + lane
                                                                                + "]");
                                                            });
                                                }

                                                @Override
                                                public void onAudioReplyChunk(
                                                        int decodedBytes, int frameCount) {
                                                    if (frameCount == 1 || frameCount % 25 == 0) {
                                                        root.post(
                                                                () -> {
                                                                    if (!alive()) return;
                                                                    replyBody.setText(
                                                                            "Streaming audio reply (frames="
                                                                                    + frameCount
                                                                                    + ")");
                                                                });
                                                    }
                                                }

                                                @Override
                                                public void onInterrupted() {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                statePill.setText(
                                                                        R.string
                                                                                .ptt_state_interrupted);
                                                                replyTitle.setText(
                                                                        R.string
                                                                                .ptt_state_interrupted);
                                                                replyBody.setText(
                                                                        "Barge-in confirmed by Station.");
                                                            });
                                                }

                                                @Override
                                                public void onTurnComplete(String mood) {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                statePill.setText(
                                                                        R.string.ptt_state_replied);
                                                                replyTitle.setText(
                                                                        R.string.ptt_state_replied);
                                                                replyBody.setText(
                                                                        "Turn complete — tap Disconnect Opus Stream to close.");
                                                                face.setImageBitmap(
                                                                        AstraFaceRenderer.render(
                                                                                AstraFaceRenderer
                                                                                        .Expression
                                                                                        .HAPPY_CALM,
                                                                                180));
                                                            });
                                                }

                                                @Override
                                                public void onFallbackToHttpPtt(String reason) {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                opusStreamClient = null;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string
                                                                                .ptt_stream_opus_button);
                                                                bargeInBtn.setEnabled(false);
                                                                replyBody.setText(
                                                                        "Switching to HTTP WAV PTT ("
                                                                                + reason
                                                                                + ")");
                                                                fallbackVoiceBtn.performClick();
                                                            });
                                                }

                                                @Override
                                                public void onClosed(int code, String closeKind) {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                opusStreamClient = null;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string
                                                                                .ptt_stream_opus_button);
                                                                bargeInBtn.setEnabled(false);
                                                                statePill.setText(
                                                                        R.string.ptt_state_ready);
                                                                replyBody.setText(
                                                                        "Voice stream closed ("
                                                                                + closeKind
                                                                                + ")");
                                                            });
                                                }

                                                @Override
                                                public void onError(String reason) {
                                                    root.post(
                                                            () -> {
                                                                if (!alive()) return;
                                                                opusStreamClient = null;
                                                                opusStreamBtn.setEnabled(true);
                                                                opusStreamBtn.setText(
                                                                        R.string
                                                                                .ptt_stream_opus_button);
                                                                bargeInBtn.setEnabled(false);
                                                                statePill.setText(
                                                                        R.string.ptt_state_ready);
                                                                replyBody.setText(
                                                                        "Voice stream error: "
                                                                                + reason);
                                                            });
                                                }
                                            });
                            opusStreamClient = client;
                            boolean ok = client.connect(at, fp, bearer, session, true);
                            if (!ok && opusStreamClient == client) {
                                opusStreamClient = null;
                            }
                        },
                        "astra-opus-connect");
        t.setDaemon(true);
        t.start();
    }

    private void stopOpusVoiceStream() {
        final OpusVoiceStreamClient client = opusStreamClient;
        opusStreamClient = null;
        if (client != null) {
            client.stopMicrophoneCapture();
            Thread t = new Thread(client::close, "astra-opus-teardown");
            t.setDaemon(true);
            t.start();
        }
    }

    private void executeNativePttTextAsync(
            final String prompt,
            final ImageView face,
            final TextView statePill,
            final TextView replyTitle,
            final TextView replyBody,
            final TextView offlineNote,
            final Button sendBtn) {
        pttInFlight = true;
        sendBtn.setEnabled(false);
        final String sendingLabel = getString(R.string.ptt_state_sending);
        statePill.setText(sendingLabel);
        replyTitle.setText(sendingLabel);
        replyBody.setText("Sending to PC Station…");
        face.setImageBitmap(
                AstraFaceRenderer.render(AstraFaceRenderer.Expression.FOCUSED_MISSION, 180));
        showPttBanner(AstraFaceRenderer.Expression.FOCUSED_MISSION, sendingLabel, "");
        Log.i("AstraPtt", "PTT state=sending source=native promptLen=" + prompt.length());

        Thread t =
                new Thread(
                        () -> {
                            String at = prefs.getString(KEY_ADDRESS, null);
                            String fp = prefs.getString(KEY_FINGERPRINT, null);
                            String bearer = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
                            String session = TokenVault.getToken(prefs, KEY_SESSION_TOKEN);

                            boolean stationOk = false;
                            String stationReply = "";
                            String stationMood = "happy";
                            String fallbackReason = "unreachable";

                            if (at != null
                                    && fp != null
                                    && bearer != null
                                    && !bearer.isEmpty()
                                    && session != null
                                    && UNLOCK_KEY.matcher(session).matches()) {
                                HttpsURLConnection conn = null;
                                try {
                                    conn = PinnedTls.openPinned(at, fp, "/api/companion/ptt");
                                    conn.setConnectTimeout(4_000);
                                    conn.setReadTimeout(8_000);
                                    conn.setRequestMethod("POST");
                                    conn.setDoOutput(true);
                                    conn.setRequestProperty("Authorization", "Bearer " + bearer);
                                    conn.setRequestProperty("X-Session", session);
                                    conn.setRequestProperty("Content-Type", "application/json");
                                    conn.setRequestProperty("Accept", "application/json");
                                    byte[] payload =
                                            new JSONObject()
                                                    .put("text", prompt)
                                                    .put("waitForReplyMs", 8_000)
                                                    .toString()
                                                    .getBytes(StandardCharsets.UTF_8);
                                    conn.setFixedLengthStreamingMode(payload.length);
                                    try (OutputStream out = conn.getOutputStream()) {
                                        out.write(payload);
                                    }
                                    int status = conn.getResponseCode();
                                    if (status >= 200 && status < 300) {
                                        JSONObject json =
                                                new JSONObject(readStreamFully(conn.getInputStream()));
                                        stationReply = json.optString("reply", "").trim();
                                        stationMood = json.optString("mood", "happy").trim();
                                        stationOk = true;
                                    } else {
                                        fallbackReason = "http-" + status;
                                    }
                                } catch (Exception err) {
                                    fallbackReason = err.getClass().getSimpleName();
                                } finally {
                                    if (conn != null) conn.disconnect();
                                }
                            } else {
                                fallbackReason = "unpaired-or-no-session";
                            }

                            if (stationOk) {
                                final String reply =
                                        stationReply.isEmpty() ? "Heard you!" : stationReply;
                                final String mood = stationMood.isEmpty() ? "happy" : stationMood;
                                CompanionStateStore.updateMood(MainActivity.this, mood, mood);
                                AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                                VoiceWidgetProvider.refreshAll(MainActivity.this);
                                Log.i(
                                        "AstraPtt",
                                        "PTT state=replied source=station replyLen="
                                                + reply.length());
                                root.post(
                                        () -> {
                                            pttInFlight = false;
                                            if (!alive()) return;
                                            sendBtn.setEnabled(true);
                                            String replied = getString(R.string.ptt_state_replied);
                                            face.setImageBitmap(
                                                    AstraFaceRenderer.render(
                                                            AstraFaceRenderer.Expression.HAPPY_CALM,
                                                            180));
                                            statePill.setText(replied);
                                            replyTitle.setText(replied);
                                            replyBody.setText("Astra: " + reply);
                                            showPttBanner(
                                                    AstraFaceRenderer.Expression.HAPPY_CALM,
                                                    replied,
                                                    reply);
                                            pttSpeechHelper.speakIfAllowed(MainActivity.this, reply);
                                        });
                                return;
                            }

                            // Graceful automatic fallback to local SmolLM2-135M when Station is unreachable
                            CompanionStateStore.markOffline(MainActivity.this);
                            CompanionStateStore.refreshOfflineCache(MainActivity.this);
                            AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                            VoiceWidgetProvider.refreshAll(MainActivity.this);
                            final String fallbackLabel =
                                    getString(R.string.ptt_state_offline_fallback);
                            Log.i(
                                    "AstraPtt",
                                    "PTT state=offline_fallback reason=" + fallbackReason);
                            root.post(
                                    () -> {
                                        if (!alive()) return;
                                        face.setImageBitmap(
                                                AstraFaceRenderer.render(
                                                        AstraFaceRenderer.Expression.OFFLINE, 180));
                                        statePill.setText(fallbackLabel);
                                        replyTitle.setText(fallbackLabel);
                                        replyBody.setText(getString(R.string.offline_chat_thinking));
                                        showPttBanner(
                                                AstraFaceRenderer.Expression.OFFLINE,
                                                fallbackLabel,
                                                getString(R.string.offline_chat_thinking));
                                    });

                            OnDeviceLlmEngine.ReplyResult res =
                                    OnDeviceLlmEngine.generateOfflineReply(
                                            MainActivity.this,
                                            prompt,
                                            64,
                                            partial ->
                                                    root.post(
                                                            () -> {
                                                                if (alive()) {
                                                                    replyBody.setText(
                                                                            "Astra (local): "
                                                                                    + partial);
                                                                    showPttBanner(
                                                                            AstraFaceRenderer
                                                                                    .Expression
                                                                                    .OFFLINE,
                                                                            fallbackLabel,
                                                                            partial);
                                                                }
                                                            }));
                            String modelLabel = res.ok ? res.modelName : "on-device-unavailable";
                            String finalReply =
                                    res.ok && !res.reply.isEmpty()
                                            ? res.reply
                                            : ("Error: "
                                                    + (res.error == null
                                                            ? "Model unavailable"
                                                            : res.error));
                            if (res.ok && !res.reply.isEmpty()) {
                                OfflineTurnQueue.enqueue(
                                        MainActivity.this, prompt, res.reply, "offline", modelLabel);
                                AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                                VoiceWidgetProvider.refreshAll(MainActivity.this);
                            }
                            final CompanionStateStore.OfflineContextSummary updatedSummary =
                                    CompanionStateStore.refreshOfflineCache(MainActivity.this);
                            Log.i(
                                    "AstraPtt",
                                    "PTT offline fallback ok="
                                            + res.ok
                                            + " model="
                                            + modelLabel
                                            + " tokens="
                                            + res.generatedTokens
                                            + " ms="
                                            + res.durationMs
                                            + " replyLen="
                                            + finalReply.length()
                                            + " queued="
                                            + updatedSummary.queuedTurnCount);
                            root.post(
                                    () -> {
                                        pttInFlight = false;
                                        if (!alive()) return;
                                        sendBtn.setEnabled(true);
                                        statePill.setText(fallbackLabel);
                                        replyTitle.setText(fallbackLabel);
                                        replyBody.setText(
                                                "Astra (" + modelLabel + "): " + finalReply);
                                        offlineNote.setText(formatOfflineBanner(updatedSummary));
                                        showPttBanner(
                                                AstraFaceRenderer.Expression.OFFLINE,
                                                fallbackLabel,
                                                finalReply);
                                        if (res.ok && !res.reply.isEmpty()) {
                                            pttSpeechHelper.speakIfAllowed(
                                                    MainActivity.this, res.reply);
                                        }
                                    });
                        },
                        "astra-native-ptt-text");
        t.setDaemon(true);
        t.start();
    }

    private void executeNativePttAudioAsync(
            final byte[] wavBytes,
            final ImageView face,
            final TextView statePill,
            final TextView replyTitle,
            final TextView replyBody,
            final TextView offlineNote,
            final Button sendBtn) {
        pttInFlight = true;
        sendBtn.setEnabled(false);
        final String sendingLabel = getString(R.string.ptt_state_sending);
        statePill.setText(sendingLabel);
        replyTitle.setText(sendingLabel);
        replyBody.setText("Sending voice clip to PC Station…");
        showPttBanner(AstraFaceRenderer.Expression.FOCUSED_MISSION, sendingLabel, "");
        Log.i("AstraPtt", "PTT state=sending source=native-audio bytes=" + wavBytes.length);

        Thread t =
                new Thread(
                        () -> {
                            String at = prefs.getString(KEY_ADDRESS, null);
                            String fp = prefs.getString(KEY_FINGERPRINT, null);
                            String bearer = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
                            String session = TokenVault.getToken(prefs, KEY_SESSION_TOKEN);
                            boolean stationOk = false;
                            String stationReply = "";
                            String stationMood = "happy";
                            if (at != null
                                    && fp != null
                                    && bearer != null
                                    && !bearer.isEmpty()
                                    && session != null
                                    && UNLOCK_KEY.matcher(session).matches()) {
                                HttpsURLConnection conn = null;
                                try {
                                    conn = PinnedTls.openPinned(at, fp, "/api/companion/ptt");
                                    conn.setConnectTimeout(4_000);
                                    conn.setReadTimeout(10_000);
                                    conn.setRequestMethod("POST");
                                    conn.setDoOutput(true);
                                    conn.setRequestProperty("Authorization", "Bearer " + bearer);
                                    conn.setRequestProperty("X-Session", session);
                                    conn.setRequestProperty("Content-Type", "application/json");
                                    conn.setRequestProperty("Accept", "application/json");
                                    byte[] payload =
                                            new JSONObject()
                                                    .put(
                                                            "audioBase64",
                                                            Base64.encodeToString(
                                                                    wavBytes, Base64.NO_WRAP))
                                                    .put("mimeType", "audio/wav")
                                                    .put("waitForReplyMs", 8_000)
                                                    .toString()
                                                    .getBytes(StandardCharsets.UTF_8);
                                    conn.setFixedLengthStreamingMode(payload.length);
                                    try (OutputStream out = conn.getOutputStream()) {
                                        out.write(payload);
                                    }
                                    int status = conn.getResponseCode();
                                    if (status >= 200 && status < 300) {
                                        JSONObject json =
                                                new JSONObject(readStreamFully(conn.getInputStream()));
                                        stationReply = json.optString("reply", "").trim();
                                        stationMood = json.optString("mood", "happy").trim();
                                        stationOk = true;
                                    }
                                } catch (Exception ignored) {
                                    stationOk = false;
                                } finally {
                                    if (conn != null) conn.disconnect();
                                }
                            }

                            if (stationOk) {
                                final String reply =
                                        stationReply.isEmpty() ? "Heard you!" : stationReply;
                                CompanionStateStore.updateMood(
                                        MainActivity.this, stationMood, stationMood);
                                Log.i(
                                        "AstraPtt",
                                        "PTT state=replied source=native-audio replyLen="
                                                + reply.length());
                                root.post(
                                        () -> {
                                            pttInFlight = false;
                                            if (!alive()) return;
                                            sendBtn.setEnabled(true);
                                            String replied = getString(R.string.ptt_state_replied);
                                            face.setImageBitmap(
                                                    AstraFaceRenderer.render(
                                                            AstraFaceRenderer.Expression.HAPPY_CALM,
                                                            180));
                                            statePill.setText(replied);
                                            replyTitle.setText(replied);
                                            replyBody.setText("Astra: " + reply);
                                            showPttBanner(
                                                    AstraFaceRenderer.Expression.HAPPY_CALM,
                                                    replied,
                                                    reply);
                                            pttSpeechHelper.speakIfAllowed(MainActivity.this, reply);
                                        });
                            } else {
                                CompanionStateStore.markOffline(MainActivity.this);
                                CompanionStateStore.OfflineContextSummary summary =
                                        CompanionStateStore.refreshOfflineCache(MainActivity.this);
                                AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                                VoiceWidgetProvider.refreshAll(MainActivity.this);
                                Log.i("AstraPtt", "PTT state=offline_fallback source=native-audio");
                                root.post(
                                        () -> {
                                            pttInFlight = false;
                                            if (!alive()) return;
                                            sendBtn.setEnabled(true);
                                            String fallback =
                                                    getString(R.string.ptt_state_offline_fallback);
                                            face.setImageBitmap(
                                                    AstraFaceRenderer.render(
                                                            AstraFaceRenderer.Expression.OFFLINE,
                                                            180));
                                            statePill.setText(fallback);
                                            replyTitle.setText(fallback);
                                            replyBody.setText(formatOfflineBanner(summary));
                                            offlineNote.setText(formatOfflineBanner(summary));
                                            showPttBanner(
                                                    AstraFaceRenderer.Expression.OFFLINE,
                                                    fallback,
                                                    formatOfflineBanner(summary));
                                            showOfflineChat(null);
                                        });
                            }
                        },
                        "astra-native-ptt-audio");
        t.setDaemon(true);
        t.start();
    }

    private void applyPttStateFromBridge(String rawState) {
        if (rawState == null) return;
        String lower = rawState.trim().toLowerCase(Locale.ROOT);
        if ("listening".equals(lower)) {
            showPttBanner(
                    AstraFaceRenderer.Expression.FOCUSED_MISSION,
                    getString(R.string.ptt_state_listening),
                    "");
        } else if ("sending".equals(lower)) {
            showPttBanner(
                    AstraFaceRenderer.Expression.FOCUSED_MISSION,
                    getString(R.string.ptt_state_sending),
                    "");
        } else if ("replied".equals(lower)) {
            showPttBanner(
                    AstraFaceRenderer.Expression.HAPPY_CALM,
                    getString(R.string.ptt_state_replied),
                    pttBannerReplyText);
        } else if ("offline".equals(lower) || "unreachable".equals(lower)) {
            showPttBanner(
                    AstraFaceRenderer.Expression.OFFLINE,
                    getString(R.string.ptt_state_offline_fallback),
                    pttBannerReplyText);
        } else if ("idle".equals(lower) || "dismiss".equals(lower)) {
            dismissPttBanner();
        }
    }

    private void handlePttReplyBanner(String reply, String mood, boolean offline) {
        String clean = reply == null ? "" : reply.trim();
        if (clean.isEmpty()) return;
        AstraFaceRenderer.Expression expr =
                offline
                        ? AstraFaceRenderer.Expression.OFFLINE
                        : AstraFaceRenderer.Expression.HAPPY_CALM;
        String stateLabel =
                offline
                        ? getString(R.string.ptt_state_offline_fallback)
                        : getString(R.string.ptt_state_replied);
        showPttBanner(expr, stateLabel, clean);
        Log.i(
                "AstraPtt",
                "PTT banner updated offline="
                        + offline
                        + " mood="
                        + (mood == null ? "happy" : mood)
                        + " replyLen="
                        + clean.length());
        pttSpeechHelper.speakIfAllowed(this, clean);
    }

    private void triggerMidPttOfflineFallback(String fallbackPrompt) {
        CompanionStateStore.markOffline(this);
        CompanionStateStore.refreshOfflineCache(this);
        AstraStatusWidgetProvider.refreshAll(this);
        VoiceWidgetProvider.refreshAll(this);
        String fallbackLabel = getString(R.string.ptt_state_offline_fallback);
        showPttBanner(AstraFaceRenderer.Expression.OFFLINE, fallbackLabel, "");
        Log.i("AstraPtt", "PTT state=offline_fallback source=bridge");
        showOfflineChat(fallbackPrompt);
    }

    private void showPttBanner(
            AstraFaceRenderer.Expression expr, String stateText, String replyText) {
        if (!alive() || root == null) return;
        pttBannerExpr = expr == null ? AstraFaceRenderer.Expression.HAPPY_CALM : expr;
        pttBannerStateText = stateText == null ? "" : stateText;
        pttBannerReplyText = replyText == null ? "" : replyText;
        pttBannerVisible = true;
        ensurePttOverlayView();
        pttOverlayFaceView.setImageBitmap(AstraFaceRenderer.render(pttBannerExpr, 96));
        pttOverlayStateView.setText(pttBannerStateText);
        if (pttBannerReplyText.isEmpty()) {
            pttOverlayReplyView.setVisibility(View.GONE);
        } else {
            pttOverlayReplyView.setVisibility(View.VISIBLE);
            pttOverlayReplyView.setText(pttBannerReplyText);
        }
        refreshPttOverlaySpeakChip();
        attachPttOverlayIfVisible();
    }

    private void dismissPttBanner() {
        pttBannerVisible = false;
        pttSpeechHelper.stop();
        if (pttOverlayBanner != null && pttOverlayBanner.getParent() instanceof ViewGroup) {
            ((ViewGroup) pttOverlayBanner.getParent()).removeView(pttOverlayBanner);
        }
    }

    private void ensurePttOverlayView() {
        if (pttOverlayBanner != null) return;
        LinearLayout card = new LinearLayout(this);
        card.setOrientation(LinearLayout.VERTICAL);
        card.setFilterTouchesWhenObscured(true);
        card.setBackground(raised(box(getColor(R.color.card), 2.5f), getColor(R.color.text), dp(4)));
        card.setPadding(dp(12), dp(10), dp(14), dp(12));
        card.setElevation(dp(8));

        LinearLayout topRow = new LinearLayout(this);
        topRow.setOrientation(LinearLayout.HORIZONTAL);
        topRow.setGravity(Gravity.CENTER_VERTICAL);

        pttOverlayFaceView = new ImageView(this);
        LinearLayout.LayoutParams fLp = new LinearLayout.LayoutParams(dp(36), dp(36));
        fLp.setMargins(0, 0, dp(8), 0);
        topRow.addView(pttOverlayFaceView, fLp);

        pttOverlayStateView = words("", 13f, true);
        pttOverlayStateView.setPadding(0, 0, dp(8), 0);
        topRow.addView(
                pttOverlayStateView,
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        pttOverlaySpeakBtn = new Button(this);
        pttOverlaySpeakBtn.setAllCaps(false);
        pttOverlaySpeakBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        pttOverlaySpeakBtn.setTypeface(Typeface.DEFAULT_BOLD);
        pttOverlaySpeakBtn.setTextColor(getColor(R.color.ink));
        pttOverlaySpeakBtn.setBackground(box(getColor(R.color.sun), 1.5f));
        pttOverlaySpeakBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        pttOverlaySpeakBtn.setMinHeight(dp(32));
        pttOverlaySpeakBtn.setMinimumHeight(dp(32));
        pttOverlaySpeakBtn.setOnClickListener(
                (View v) -> {
                    boolean next = !CompanionStateStore.isPttSpokenReplyEnabled(MainActivity.this);
                    CompanionStateStore.setPttSpokenReplyEnabled(MainActivity.this, next);
                    if (!next) pttSpeechHelper.stop();
                    refreshPttOverlaySpeakChip();
                });
        LinearLayout.LayoutParams chipLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        chipLp.setMargins(0, 0, dp(6), 0);
        topRow.addView(pttOverlaySpeakBtn, chipLp);

        Button closeBtn = new Button(this);
        closeBtn.setText(R.string.ptt_dismiss_button);
        closeBtn.setAllCaps(false);
        closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        closeBtn.setTextColor(getColor(R.color.text));
        closeBtn.setBackground(box(getColor(R.color.page), 1.5f));
        closeBtn.setPadding(dp(8), dp(4), dp(8), dp(4));
        closeBtn.setMinHeight(dp(32));
        closeBtn.setMinimumHeight(dp(32));
        closeBtn.setOnClickListener((View v) -> dismissPttBanner());
        topRow.addView(
                closeBtn,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        card.addView(topRow);

        pttOverlayReplyView = words("", 14f, false);
        pttOverlayReplyView.setPadding(0, dp(6), 0, 0);
        pttOverlayReplyView.setMaxLines(4);
        card.addView(pttOverlayReplyView);

        pttOverlayBanner = card;
    }

    private void refreshPttOverlaySpeakChip() {
        if (pttOverlaySpeakBtn == null) return;
        boolean on = CompanionStateStore.isPttSpokenReplyEnabled(this);
        pttOverlaySpeakBtn.setText(on ? R.string.ptt_spoken_chip_on : R.string.ptt_spoken_chip_off);
    }

    private void attachPttOverlayIfVisible() {
        if (!pttBannerVisible || root == null) return;
        ensurePttOverlayView();
        if (pttOverlayBanner.getParent() instanceof ViewGroup) {
            ((ViewGroup) pttOverlayBanner.getParent()).removeView(pttOverlayBanner);
        }
        FrameLayout.LayoutParams lp =
                new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.TOP);
        lp.setMargins(dp(12), dp(10), dp(12), 0);
        root.addView(pttOverlayBanner, lp);
        pttOverlayBanner.bringToFront();
    }

    private void renderOfflineTranscript(LinearLayout container) {
        container.removeAllViews();
        List<OfflineTurnQueue.Turn> turns = OfflineTurnQueue.recent(this, 8);
        for (OfflineTurnQueue.Turn t : turns) {
            TextView u = words("You: " + t.said, 14f, true);
            u.setPadding(0, dp(4), 0, dp(2));
            container.addView(u);
            String tag = t.synced ? " [synced]" : " [pending sync]";
            TextView a = words("Astra (" + t.model + ")" + tag + ": " + t.reply, 14f, false);
            a.setBackground(box(getColor(R.color.page), 1.5f));
            a.setPadding(dp(8), dp(6), dp(8), dp(6));
            container.addView(a);
        }
    }

    /** Native Phone Senses (opt-in Notification Forwarding & Home/Away Presence) + Offline AI panel. */
    private void showCompanionSettings() {
        screen = this::showCompanionSettings;
        LinearLayout panel = sheet();
        panel.addView(words(getString(R.string.companion_settings_title), 22f, true));

        // 1. Notification Forwarding (strictly opt-in, OFF by default)
        panel.addView(words(getString(R.string.notif_section_title), 17f, true));
        final CheckBox notifToggle = new CheckBox(this);
        notifToggle.setText(R.string.notif_toggle_label);
        notifToggle.setTextColor(getColor(R.color.text));
        notifToggle.setChecked(CompanionStateStore.isNotifForwardEnabled(this));
        panel.addView(notifToggle);

        TextView listenerStatus =
                words(
                        "Notification Listener: "
                                + (AstraNotificationListenerService.isListenerConnected()
                                        ? "Connected"
                                        : "Not granted yet"),
                        13f,
                        false);
        listenerStatus.setTextColor(getColor(R.color.soft));
        panel.addView(listenerStatus);

        final EditText allowlistInput = new EditText(this);
        allowlistInput.setHint(R.string.notif_allowlist_hint);
        allowlistInput.setText(prefs.getString(CompanionStateStore.KEY_NOTIF_ALLOWLIST, ""));
        allowlistInput.setTextColor(getColor(R.color.text));
        allowlistInput.setHintTextColor(getColor(R.color.soft));
        allowlistInput.setBackground(box(getColor(R.color.page), 2f));
        allowlistInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        panel.addView(allowlistInput);

        Button openNotifAccess = button(R.string.notif_access_button, false);
        openNotifAccess.setOnClickListener((View v) -> launchNotificationAccessSettings());
        panel.addView(openNotifAccess);

        // 2. Home / Away Presence (strictly opt-in, OFF by default)
        panel.addView(words(getString(R.string.presence_section_title), 17f, true));
        final CheckBox presenceToggle = new CheckBox(this);
        presenceToggle.setText(R.string.presence_toggle_label);
        presenceToggle.setTextColor(getColor(R.color.text));
        presenceToggle.setChecked(CompanionStateStore.isPresenceEnabled(this));
        panel.addView(presenceToggle);

        final EditText ssidInput = new EditText(this);
        ssidInput.setHint(R.string.presence_ssid_hint);
        ssidInput.setText(prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_SSID, ""));
        ssidInput.setTextColor(getColor(R.color.text));
        ssidInput.setHintTextColor(getColor(R.color.soft));
        ssidInput.setBackground(box(getColor(R.color.page), 2f));
        ssidInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        panel.addView(ssidInput);

        final EditText btInput = new EditText(this);
        btInput.setHint(R.string.presence_bt_hint);
        btInput.setText(prefs.getString(CompanionStateStore.KEY_PRESENCE_HOME_BT, ""));
        btInput.setTextColor(getColor(R.color.text));
        btInput.setHintTextColor(getColor(R.color.soft));
        btInput.setBackground(box(getColor(R.color.page), 2f));
        btInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        LinearLayout.LayoutParams btLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        btLp.setMargins(0, dp(8), 0, dp(8));
        panel.addView(btInput, btLp);

        // 2b. Push-to-Talk & Spoken Replies (strictly opt-in, OFF by default; honors DND & mute)
        panel.addView(words(getString(R.string.ptt_section_title), 17f, true));
        final CheckBox pttSpokenToggle = new CheckBox(this);
        pttSpokenToggle.setText(R.string.ptt_spoken_toggle_label);
        pttSpokenToggle.setTextColor(getColor(R.color.text));
        pttSpokenToggle.setChecked(CompanionStateStore.isPttSpokenReplyEnabled(this));
        panel.addView(pttSpokenToggle);

        final TextView savedStatus =
                words(
                        "Presence state: "
                                + prefs.getString(CompanionStateStore.KEY_PRESENCE_STATE, "unknown")
                                + " · "
                                + formatOfflineBanner(CompanionStateStore.refreshOfflineCache(this)),
                        13f,
                        false);
        savedStatus.setTextColor(getColor(R.color.soft));
        panel.addView(savedStatus);

        Button saveBtn = button(R.string.save_settings, true);
        saveBtn.setOnClickListener(
                (View v) -> {
                    CompanionStateStore.setNotifForwardConfig(
                            this,
                            notifToggle.isChecked(),
                            allowlistInput.getText() == null
                                    ? ""
                                    : allowlistInput.getText().toString(),
                            null);
                    applyPresenceConfigNow(
                            presenceToggle.isChecked(),
                            ssidInput.getText() == null ? "" : ssidInput.getText().toString(),
                            null,
                            btInput.getText() == null ? "" : btInput.getText().toString());
                    CompanionStateStore.setPttSpokenReplyEnabled(
                            this, pttSpokenToggle.isChecked());
                    if (!pttSpokenToggle.isChecked()) pttSpeechHelper.stop();
                    refreshPttOverlaySpeakChip();
                    savedStatus.setText("Saved opt-in senses & PTT configuration.");
                });
        panel.addView(saveBtn);

        Button checkPresenceBtn = button(R.string.presence_check_now, false);
        checkPresenceBtn.setOnClickListener(
                (View v) -> {
                    PresenceMonitorService.evaluateAsync(this, true);
                    savedStatus.setText("Triggered presence evaluation.");
                });
        panel.addView(checkPresenceBtn);

        // 3. Guided Tailscale / WireGuard Private Mesh Pairing (strict 64-hex TLS pin required)
        panel.addView(words(getString(R.string.mesh_section_title), 17f, true));
        String currentAddr = address();
        String currentFp = prefs.getString(KEY_FINGERPRINT, null);
        String currentMesh = prefs.getString(CompanionStateStore.KEY_MESH_TYPE, "lan");
        final TextView meshStatus =
                words(
                        "Current: "
                                + (currentAddr == null ? "Not paired" : ("https://" + currentAddr))
                                + " · Mode: "
                                + currentMesh
                                + (currentFp != null && currentFp.length() >= 12
                                        ? (" · Pin: " + currentFp.substring(0, 8) + "…" + currentFp.substring(currentFp.length() - 8))
                                        : " · Unpinned"),
                        13f,
                        false);
        meshStatus.setTextColor(getColor(R.color.soft));
        panel.addView(meshStatus);

        final CheckBox meshTailscaleToggle = new CheckBox(this);
        meshTailscaleToggle.setText(R.string.mesh_type_tailscale);
        meshTailscaleToggle.setTextColor(getColor(R.color.text));
        meshTailscaleToggle.setChecked(!"wireguard".equalsIgnoreCase(currentMesh));
        panel.addView(meshTailscaleToggle);

        final TextView meshVpnHint = words(getString(R.string.mesh_vpn_hint), 13f, true);
        meshVpnHint.setTextColor(getColor(R.color.ink));
        meshVpnHint.setBackground(box(getColor(R.color.sun), 2f));
        meshVpnHint.setPadding(dp(10), dp(8), dp(10), dp(8));
        LinearLayout.LayoutParams vpnHintLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        vpnHintLp.setMargins(0, dp(4), 0, dp(8));
        final boolean vpnActiveNow = PrivateMeshValidator.isActiveVpnTransport(this);
        meshVpnHint.setVisibility(
                meshTailscaleToggle.isChecked() && !vpnActiveNow ? View.VISIBLE : View.GONE);
        meshTailscaleToggle.setOnCheckedChangeListener(
                (btn, isChecked) ->
                        meshVpnHint.setVisibility(
                                isChecked && !PrivateMeshValidator.isActiveVpnTransport(this)
                                        ? View.VISIBLE
                                        : View.GONE));
        panel.addView(meshVpnHint, vpnHintLp);

        Button scanMeshQrBtn = button(R.string.mesh_scan_qr_button, false);
        scanMeshQrBtn.setOnClickListener((View v) -> launchQrScanner());
        panel.addView(scanMeshQrBtn);

        final EditText meshAddrInput = new EditText(this);
        meshAddrInput.setHint(R.string.mesh_addr_hint);
        meshAddrInput.setSingleLine(true);
        meshAddrInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        if (currentAddr != null && !currentAddr.isEmpty()) {
            meshAddrInput.setText("https://" + currentAddr);
        }
        meshAddrInput.setTextColor(getColor(R.color.text));
        meshAddrInput.setHintTextColor(getColor(R.color.soft));
        meshAddrInput.setBackground(box(getColor(R.color.page), 2f));
        meshAddrInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        panel.addView(meshAddrInput);

        final EditText meshFpInput = new EditText(this);
        meshFpInput.setHint(R.string.mesh_fp_hint);
        meshFpInput.setSingleLine(true);
        if (currentFp != null && !currentFp.isEmpty()) {
            meshFpInput.setText(currentFp);
        }
        meshFpInput.setTextColor(getColor(R.color.text));
        meshFpInput.setHintTextColor(getColor(R.color.soft));
        meshFpInput.setBackground(box(getColor(R.color.page), 2f));
        meshFpInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        LinearLayout.LayoutParams meshFieldLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        meshFieldLp.setMargins(0, dp(8), 0, 0);
        panel.addView(meshFpInput, meshFieldLp);

        final EditText meshTokenInput = new EditText(this);
        meshTokenInput.setHint(R.string.mesh_token_hint);
        meshTokenInput.setSingleLine(true);
        meshTokenInput.setTextColor(getColor(R.color.text));
        meshTokenInput.setHintTextColor(getColor(R.color.soft));
        meshTokenInput.setBackground(box(getColor(R.color.page), 2f));
        meshTokenInput.setPadding(dp(10), dp(8), dp(10), dp(8));
        panel.addView(meshTokenInput, new LinearLayout.LayoutParams(meshFieldLp));

        Button saveMeshBtn = button(R.string.mesh_save_verify, true);
        saveMeshBtn.setOnClickListener(
                (View v) -> {
                    String rawAddr =
                            meshAddrInput.getText() == null
                                    ? ""
                                    : meshAddrInput.getText().toString();
                    String rawFp =
                            meshFpInput.getText() == null ? "" : meshFpInput.getText().toString();
                    String rawToken =
                            meshTokenInput.getText() == null
                                    ? ""
                                    : meshTokenInput.getText().toString();
                    String meshType = meshTailscaleToggle.isChecked() ? "tailscale" : "wireguard";
                    PrivateMeshValidator.ParseResult parsed =
                            PrivateMeshValidator.validateMeshConfig(
                                    rawAddr, rawFp, meshType, rawToken);
                    if (!parsed.ok) {
                        Log.w("AstraMesh", "Rejected manual mesh config: " + parsed.error);
                        meshStatus.setText("Rejected: " + parsed.error);
                        return;
                    }
                    confirmMeshPairing(parsed.target, meshStatus);
                });
        panel.addView(saveMeshBtn);

        Button testMeshBtn = button(R.string.mesh_test_button, false);
        testMeshBtn.setOnClickListener(
                (View v) -> {
                    final String savedAt = address();
                    final String savedFp = prefs.getString(KEY_FINGERPRINT, null);
                    final String savedBearer = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
                    if (savedAt == null || savedFp == null) {
                        meshStatus.setText("No pinned Station configured yet.");
                        return;
                    }
                    meshStatus.setText("Testing pinned TLS reachability to https://" + savedAt + "…");
                    Thread probeThread =
                            new Thread(
                                    () -> {
                                        PinnedTls.ProbeResult probe =
                                                PinnedTls.probeReachability(
                                                        savedAt, savedFp, savedBearer);
                                        root.post(
                                                () -> {
                                                    if (!alive()) return;
                                                    meshStatus.setText(
                                                            probe.reachable
                                                                    ? ("Mesh OK: " + probe.detail)
                                                                    : ("Mesh unreachable: "
                                                                            + probe.detail));
                                                });
                                    },
                                    "astra-mesh-test");
                    probeThread.setDaemon(true);
                    probeThread.start();
                });
        panel.addView(testMeshBtn);

        Button offlineBtn = button(R.string.offline_open_button, false);
        offlineBtn.setOnClickListener((View v) -> showOfflineChat(null));
        panel.addView(offlineBtn);

        Button pinWidgetBtn = button(R.string.pin_status_widget, false);
        pinWidgetBtn.setOnClickListener((View v) -> requestPinStatusWidget());
        panel.addView(pinWidgetBtn);

        Button backBtn = button(R.string.offline_back_station, false);
        backBtn.setOnClickListener((View v) -> showStation());
        panel.addView(backBtn);
    }

    private void enqueueNativeOutbox(String text) {
        String clipped = text.length() > 2000 ? text.substring(0, 2000) : text;
        synchronized (outboxLock) {
            JSONArray list = new JSONArray();
            try {
                String raw = prefs.getString(KEY_OUTBOX, null);
                if (raw != null && raw.startsWith("[")) list = new JSONArray(raw);
            } catch (Exception ignored) {
                list = new JSONArray();
            }
            JSONArray trimmed = new JSONArray();
            int start = Math.max(0, list.length() - (MAX_OUTBOX - 1));
            for (int i = start; i < list.length(); i++) {
                String entry = list.optString(i, "").trim();
                if (!entry.isEmpty()) trimmed.put(entry);
            }
            trimmed.put(clipped);
            prefs.edit().putString(KEY_OUTBOX, trimmed.toString()).apply();
        }
    }

    private void updateNativeOutboxLabel(TextView label) {
        int count = 0;
        synchronized (outboxLock) {
            try {
                String raw = prefs.getString(KEY_OUTBOX, null);
                if (raw != null && raw.startsWith("[")) count = new JSONArray(raw).length();
            } catch (Exception ignored) {
                count = 0;
            }
        }
        if (count <= 0) {
            label.setText("");
        } else if (count == 1) {
            label.setText(R.string.outbox_count_one);
        } else {
            label.setText(getString(R.string.outbox_count_many, count));
        }
    }

    // ---------------------------------------------------------------- fingerprints

    private static String upper(String text) {
        return text == null ? null : text.replace(":", "").toUpperCase(Locale.ROOT);
    }

    /** The SHA-256 fingerprint of a certificate as 64 hex digits, or null when it cannot be read. */
    private static String fingerprintOf(SslCertificate certificate) {
        try {
            X509Certificate real = certificate == null ? null : certificate.getX509Certificate();
            if (real == null) return null;
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(real.getEncoded());
            StringBuilder hex = new StringBuilder(64);
            for (byte part : digest) hex.append(String.format(Locale.ROOT, "%02X", part));
            return hex.toString();
        } catch (Exception problem) {
            return null;
        }
    }

    /**
     * The last sixteen pairs of a fingerprint, written the way her Settings show them, in
     * two rows so they can be compared by eye.
     */
    private static String tail(String print) {
        String end = print.substring(Math.max(0, print.length() - 32));
        StringBuilder shown = new StringBuilder();
        for (int index = 0; index < end.length(); index += 2) {
            if (index == 16) shown.append(":\n");
            else if (shown.length() > 0) shown.append(':');
            shown.append(end, index, Math.min(end.length(), index + 2));
        }
        return shown.toString();
    }
}
