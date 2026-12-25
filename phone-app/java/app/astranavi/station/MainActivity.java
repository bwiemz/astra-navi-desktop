package app.astranavi.station;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.app.NotificationManager;
import android.appwidget.AppWidgetManager;
import android.bluetooth.BluetoothDevice;
import android.content.ClipData;
import android.content.ComponentName;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.MediaStore;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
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
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.Toast;
import app.astranavi.station.llm.OnDeviceLlmEngine;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.UnrecoverableKeyException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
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
    static final String ACTION_EDGE_HARDWARE_AUDIT = "app.astranavi.station.EDGE_HARDWARE_AUDIT";
    static final String KEY_EDGE_HARDWARE_AUDIT = "edge_hardware_audit_json";
    static final String EXTRA_OFFLINE_PROMPT = "app.astranavi.station.OFFLINE_PROMPT";
    static final String EXTRA_PTT_PROMPT = "app.astranavi.station.PTT_PROMPT";
    static final String EXTRA_HANDOFF_TICKET_ID = "app.astranavi.station.HANDOFF_TICKET_ID";
    static final String EXTRA_HANDOFF_NOTIFY_ID = "app.astranavi.station.HANDOFF_NOTIFY_ID";
    private static final Pattern HANDOFF_TICKET_ID = Pattern.compile("^[A-Za-z0-9_-]{8,96}$");
    private static final String KEY_ALLOW_CAPTURE_DEBUG = "allow_capture_for_debug";
    static final Pattern DEVICE_TOKEN = Pattern.compile("^[A-Za-z0-9_-]{20,100}$");
    private static final int REQ_RECORD_AUDIO = 101;
    private static final int REQ_POST_NOTIFICATIONS = 102;
    private static final int REQ_CAMERA = 103;
    private static final int REQ_CAMERA_CAPTURE = 104;
    private static final int REQ_WEB_MEDIA_PERMS = 105;
    private static final int REQ_PRESENCE_PERMS = 106;
    private static final int REQ_QR_SCAN = 107;
    private static final int REQ_PRESENCE_BACKGROUND_LOCATION = 108;
    private static final int REQ_WIFI_NAME = 109;
    private static final int MAX_CAMERA_UPLOAD_BYTES = 2 * 1024 * 1024;
    /** How long her page may take to begin. The phone itself would wait minutes for a PC that is off. */
    private static final long OPENING_MS = 15_000L;
    /** The same for a PC that has just answered: then it is only the way to it that is slow. */
    private static final long OPENING_SLOWLY_MS = 60_000L;
    /** Her page has held when it has been up for this long. */
    private static final long HELD_MS = 60_000L;

    /** Where the key that seals the sign-in key lives: in the phone's own keystore, never in a file. */
    private static final String KEYSTORE = "AndroidKeyStore";
    private static final String SEAL_ALIAS = "station-unlock";
    /** The sign-in key as sealed, and what its sealing started from; both useless without the check. */
    private static final String KEY_SEALED = "unlock.sealed";
    private static final String KEY_SEAL_START = "unlock.start";
    /** The key her PC hands out for signing in by the phone's own check. */
    static final Pattern UNLOCK_KEY = Pattern.compile("^[A-Za-z0-9_-]{40,50}$");

    SharedPreferences prefs;
    FrameLayout root;
    /** This app's own screens, over her page. */
    ScreenStack screens;
    final PairingFlow pairing = new PairingFlow(this);
    private WebView web;
    /** A pairing code handed over by a link, used on the next load and then forgotten. */
    private String pendingCode;
    /** A PC-lock handoff ticket ID waiting to be claimed once her pinned page is ready. */
    private String pendingHandoffTicketId;
    /** The question on screen, if any, so it can be taken down with the app. */
    private Dialog asking;
    /** Prominent background-location disclosure dialog, if currently showing. */
    private AlertDialog bgLocationDisclosureDialog;
    /** Whether the phone was in its dark mode when the colours were last read. */
    private boolean night;
    /** Told the name of the Wi-Fi once it may be read. */
    private WifiName wantsWifi;
    /** Takes her page away again when it has not begun to open in time. */
    private final Runnable tooSlow = this::openingFailed;
    private boolean opening;
    /** The PC had just answered when her page was last opened. */
    private boolean pcAnswered;
    private long openedAt;
    /** The phone's fingerprint or face check, while it is up, so it can be taken down. */
    private CancellationSignal checking;
    /** Ends the check that is up as not passed, telling whoever asked for it; null when none is up. */
    private Runnable endChecking;
    /** The app has been off the screen since her page was last told it was in front. */
    private boolean wasAway;
    private final VoiceCaptureController voiceCapture = new VoiceCaptureController();
    private WebView voiceTargetPage;
    private boolean pendingVoiceStart;
    private String pendingCameraRequestId;
    private String pendingCameraOrigin;
    private String pendingCameraBearer;
    private WebView pendingCameraPage;
    private File pendingCameraOutputFile;
    private boolean cameraCaptureInFlight;
    private PermissionRequest pendingWebPermRequest;
    private String[] pendingWebPermResources;
    private ConnectivityManager.NetworkCallback presenceNetCallback;
    private PresenceReceiver dynamicBtReceiver;
    final PttSpeechHelper pttSpeechHelper = new PttSpeechHelper();
    OpusVoiceStreamClient opusStreamClient;

    /** Takes the name of the Wi-Fi this phone is on; null when it may not be read. */
    interface WifiName {
        void is(String name);
    }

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
        // A guest mode or a list of people kept on the phone would bind nobody: her PC never hears of it.
        prefs.edit().remove("household_guest_mode_enabled").remove("household_members_v1").apply();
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
        FrameLayout own = new FrameLayout(this);
        root.addView(own, everywhere());
        screens = new ScreenStack(this, own, this::stackChanged);
        screens.onBack = this::goBack;
        // Android may answer this at once, on a thread of its own, and the answer goes to a screen.
        registerPresenceMonitors();
        paintBars();
        noteVoiceIntent(getIntent());
        noteHandoffIntent(getIntent());
        if (!handleCompanionIntent(getIntent()) && !pairing.takeLink(getIntent())) render();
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
        if (pairing.takeLink(intent)) return;
        if (hasHandoff) {
            String at = address();
            if (web != null && at != null && herPage(web, "https://" + at)) {
                screens.clear();
                dispatchPendingHandoff(web);
            } else {
                render();
            }
            return;
        }
        if (pendingVoiceStart && !opening && prefs.getString(KEY_FINGERPRINT, null) != null) {
            pendingVoiceStart = false;
            if (web != null) {
                screens.clear();
                startVoiceNow(web);
            } else {
                showNativePtt(null);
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
            StepUpNonceResult stepUpCheck =
                    consumeValidStepUpNonce(nonce, targetId, isRecovery, hasAllow, allow);
            if (stepUpCheck == StepUpNonceResult.EXPIRED) {
                Log.i("AstraApproval", "Biometric step-up notification expired; nothing sent");
                NotificationManager nm = getSystemService(NotificationManager.class);
                if (nm != null) nm.cancel(ApprovalActionReceiver.STEP_UP_NOTIFY_ID);
                render();
                Toast.makeText(
                                this,
                                R.string.approval_toast_stepup_expired,
                                Toast.LENGTH_LONG)
                        .show();
                return true;
            }
            if (stepUpCheck != StepUpNonceResult.VALID) {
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
            pairing.handleScannedQrPayload(payload);
            return true;
        }
        if (ACTION_EDGE_HARDWARE_AUDIT.equals(action)) {
            runReadOnlyEdgeHardwareAudit();
            showCompanionSettings();
            return true;
        }
        return false;
    }

    /**
     * Read-only diagnostic matrix evaluating EdgeModelCatalog tiering across 6 GB / 8 GB / 12 GB
     * profiles and verifying the SELinux W^X guard rejects shared objects inside filesDir.
     */
    private void runReadOnlyEdgeHardwareAudit() {
        try {
            EdgeModelCatalog.HardwareSelection tier6 =
                    EdgeModelCatalog.evaluateHardware(
                            6_000_000_000L, PowerManager.THERMAL_STATUS_NONE, 85, true, false);
            EdgeModelCatalog.HardwareSelection tier8 =
                    EdgeModelCatalog.evaluateHardware(
                            8_000_000_000L, PowerManager.THERMAL_STATUS_NONE, 85, true, false);
            EdgeModelCatalog.HardwareSelection tier12Off =
                    EdgeModelCatalog.evaluateHardware(
                            12_000_000_000L, PowerManager.THERMAL_STATUS_NONE, 85, true, false);
            EdgeModelCatalog.HardwareSelection tier12On =
                    EdgeModelCatalog.evaluateHardware(
                            12_000_000_000L, PowerManager.THERMAL_STATUS_NONE, 85, true, true);
            EdgeModelCatalog.HardwareSelection pureJava =
                    EdgeModelCatalog.evaluateHardware(
                            12_000_000_000L, PowerManager.THERMAL_STATUS_NONE, 85, false, true);
            EdgeModelCatalog.HardwareSelection lowBattery =
                    EdgeModelCatalog.evaluateHardware(
                            12_000_000_000L, PowerManager.THERMAL_STATUS_NONE, 15, true, true);
            File bogusSo = new File(new File(getFilesDir(), "models"), "evil.so");
            boolean filesDirSoBlocked = !EdgeModelCatalog.isSafeReadOnlyWeightFile(this, bogusSo);
            JSONObject report =
                    new JSONObject()
                            .put("tier6Model", tier6.recommendedModel.id)
                            .put("tier8Model", tier8.recommendedModel.id)
                            .put("tier12OptOutModel", tier12Off.recommendedModel.id)
                            .put("tier12OptInModel", tier12On.recommendedModel.id)
                            .put("pureJavaModel", pureJava.recommendedModel.id)
                            .put("lowBatteryModel", lowBattery.recommendedModel.id)
                            .put("filesDirSoBlocked", filesDirSoBlocked)
                            .put("nativeEdgeAvailable", EdgeRuntimeBridge.isNativeEdgeAvailable())
                            .put("trimUnloadCount", EdgeRuntimeBridge.getTrimUnloadCount());
            prefs.edit().putString(KEY_EDGE_HARDWARE_AUDIT, report.toString()).apply();
            Log.i("AstraEdgeAudit", "Edge audit recorded: " + report.toString());
        } catch (Exception ignored) {
            // read-only diagnostic
        }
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

    @SuppressWarnings("deprecation")
    void launchQrScanner() {
        launchQrScanner(false);
    }

    /** With a word about the VPN when the PC is to be reached from outside the home network. */
    @SuppressWarnings("deprecation")
    void launchQrScanner(boolean away) {
        cameraCaptureInFlight = true;
        try {
            Intent scan = new Intent(this, QrScannerActivity.class);
            startActivityForResult(scan.putExtra(QrScannerActivity.EXTRA_AWAY, away), REQ_QR_SCAN);
        } catch (RuntimeException err) {
            cameraCaptureInFlight = false;
            Log.w("AstraQrScanner", "Unable to launch QrScannerActivity");
        }
    }

    private enum StepUpNonceResult {
        VALID,
        EXPIRED,
        INVALID
    }

    /**
     * Verifies and consumes the single-use SecureRandom step-up nonce minted by non-exported
     * ApprovalActionReceiver. Fails closed and immediately clears the stored record on read so
     * third-party apps cannot forge or replay ACTION_BIOMETRIC_STEP_UP on exported MainActivity.
     * Distinguishes a legitimately signed expired notification (EXPIRED) from unauthenticated
     * intents (INVALID) only after constant-time nonce and bound-field verification succeeds.
     */
    private StepUpNonceResult consumeValidStepUpNonce(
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
                || !targetId.equals(storedId)) {
            return StepUpNonceResult.INVALID;
        }
        if (!MessageDigest.isEqual(
                nonce.getBytes(StandardCharsets.UTF_8),
                storedNonce.getBytes(StandardCharsets.UTF_8))) {
            return StepUpNonceResult.INVALID;
        }
        if (expiresAt <= System.currentTimeMillis()) {
            return StepUpNonceResult.EXPIRED;
        }
        return StepUpNonceResult.VALID;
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

    void requestPinStatusWidget() {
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
                                root.post(
                                        () -> {
                                            ScreenStack.Screen top = screens.top();
                                            if (top != null) top.networkBack();
                                        });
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
     * The phone went into or out of its dark mode, was turned, or shows another language or size of
     * type. The app is not started again for that (her page would lose its place), so what it
     * draws itself is drawn again here.
     */
    @Override
    public void onConfigurationChanged(Configuration now) {
        super.onConfigurationChanged(now);
        boolean dark = getResources().getBoolean(R.bool.night);
        if (dark != night) {
            night = dark;
            paintBars();
            root.setBackgroundColor(getColor(R.color.page));
            if (web != null) web.setBackgroundColor(getColor(R.color.page));
        }
        voiceCapture.forgetViews();
        screens.redraw();
        attachPttOverlayIfVisible();
    }

    /**
     * The two bars of the phone take the colour of the page and dark or light signs to match. From
     * Android 15 the bars are see-through and only the signs are up to the app; before that the
     * colour is set here too, and on Android 10 the signs by the older flags.
     */
    @SuppressWarnings("deprecation")
    private void paintBars() {
        Window window = getWindow();
        window.setStatusBarColor(getColor(R.color.page));
        window.setNavigationBarColor(getColor(R.color.page));
        Ui.barSigns(window, !night);
    }

    // ---------------------------------------------------------------- Back

    private static FrameLayout.LayoutParams everywhere() {
        return new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    /** True when something is on the display: her page or a screen of this app's own. */
    boolean hasScreen() {
        return web != null || !screens.isEmpty();
    }

    /** Whether Back has somewhere to go inside the app: a screen below, or back within her page. */
    private boolean canGoBack() {
        ScreenStack.Screen top = screens.top();
        if (top == null) return web != null && web.canGoBack();
        boolean first = top instanceof OpeningScreen || top instanceof SetupScreen;
        return screens.depth() > 1 || (web != null && !first);
    }

    private void goBack() {
        if (screens.isEmpty()) {
            if (web != null) web.goBack();
        } else if (screens.depth() == 1 && opening) {
            // Her page has not shown yet who it is: it stays covered.
            screens.replace(new OpeningScreen(this));
        } else {
            screens.back();
        }
    }

    /** The arrow at the top of a screen. There is always somewhere it leads. */
    void goUp() {
        if (canGoBack()) goBack();
        else render();
    }

    /** Called when a screen has come or gone, and when her page has moved within itself. */
    private void stackChanged() {
        if (web != null) {
            boolean covered = !screens.isEmpty();
            web.setVisibility(covered && !opening ? View.INVISIBLE : View.VISIBLE);
            web.setImportantForAccessibility(
                    covered
                            ? View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                            : View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
            // The other screens show what waits for the PC too: it may have been changed there.
            if (!covered) {
                web.evaluateJavascript("window.astraNaviWaiting && window.astraNaviWaiting()", null);
            }
        }
        screens.listen(canGoBack());
        attachPttOverlayIfVisible();
    }

    /** Before Android 13; from then on the phone asks {@link ScreenStack} instead. */
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (canGoBack()) goBack();
        else super.onBackPressed();
    }

    /**
     * The app has left the screen. Her page is told to sign out, so that whoever opens the
     * app next has to be let in again. (The phone's own check does not count as leaving:
     * it is drawn over the app, which stays where it is.)
     */
    @Override
    protected void onStop() {
        screens.onStop();
        PhoneWearRelayService.stopBluetoothRelayListener();
        denyPendingWebPermission();
        cancelVoiceNow();
        stopOpusVoiceStream();
        pttSpeechHelper.setInFront(false);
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
        pttSpeechHelper.setInFront(true);
        PhoneWearRelayService.startBluetoothRelayListener(getApplicationContext());
        if (wasAway && web != null) {
            web.evaluateJavascript("window.astraNaviShown && window.astraNaviShown()", null);
        }
        wasAway = false;
        screens.onStart();
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        EdgeRuntimeBridge.unloadForMemoryPressure(level);
    }

    @Override
    protected void onDestroy() {
        unregisterPresenceMonitors();
        root.removeCallbacks(tooSlow);
        PhoneWearRelayService.stopBluetoothRelayListener();
        denyPendingWebPermission();
        cancelVoiceNow();
        stopOpusVoiceStream();
        pttSpeechHelper.shutdown();
        endCheck();
        if (asking != null) asking.dismiss();
        asking = null;
        if (bgLocationDisclosureDialog != null) bgLocationDisclosureDialog.dismiss();
        bgLocationDisclosureDialog = null;
        dropWeb();
        super.onDestroy();
    }

    /** True while the app is still there to be drawn on. */
    boolean alive() {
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

    String address() {
        return prefs.getString(KEY_ADDRESS, null);
    }

    boolean isPairedWith(String at, String print) {
        return at.equals(address()) && print.equals(prefs.getString(KEY_FINGERPRINT, null));
    }

    /** True when this phone is paired already, and with a PC that has another certificate. */
    boolean belongsToAnother(String print) {
        String mine = prefs.getString(KEY_FINGERPRINT, null);
        return mine != null && !mine.equals(print);
    }

    /** What a person has written or said here that has not reached the PC yet. */
    int waitingForPc() {
        return nativeOutbox().size() + OfflineTurnQueue.pendingCount(this);
    }

    void render() {
        if (address() == null) showSetup();
        else showStation();
    }

    /** Points the app at a PC the person has said yes to. Only {@link PairingFlow} may ask for it. */
    void adopt(String at, String print, String code) {
        // What waits here was written for the PC with this certificate, wherever that PC is now. It
        // goes to no other one; written before there was any, it is for the first.
        if (belongsToAnother(print)) {
            ForPc.leave(
                    () -> {
                        Outbox.clear(prefs);
                        OfflineTurnQueue.clearAll(this);
                        CompanionStateStore.forgetPc(this);
                        belongTo(at, print);
                    });
            AstraStatusWidgetProvider.refreshAll(this);
            VoiceWidgetProvider.refreshAll(this);
        } else {
            belongTo(at, print);
        }
        pendingCode = code;
        showStation();
    }

    private void belongTo(String at, String print) {
        // A sign-in key was made for one PC. Pointed at another, or at another certificate,
        // the app must not hold it out: the new page could ask for it.
        if (!isPairedWith(at, print)) {
            forgetUnlock();
            AlertPollerService.cancel(this);
            TokenVault.clearToken(prefs, KEY_ALERT_TOKEN);
            TokenVault.clearToken(prefs, KEY_SESSION_TOKEN);
            prefs.edit()
                    .remove(KEY_ALERT_ENABLED)
                    .remove(KEY_FRESH_AUTH_AT)
                    .remove(KEY_LAST_ALERT_ID)
                    .apply();
        }
        prefs.edit().putString(KEY_ADDRESS, at).putString(KEY_FINGERPRINT, print).apply();
    }

    // ---------------------------------------------------------------- her page

    void showStation() {
        openStation(false);
    }

    /** Opens her page once the PC has been heard from. */
    void showStationThatAnswers() {
        openStation(true);
    }

    private void openStation(boolean answered) {
        final String at = address();
        if (at == null) {
            showSetup();
            return;
        }
        pcAnswered = answered;
        dropWeb();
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
            public void doUpdateVisitedHistory(WebView view, String url, boolean isReload) {
                if (view == web) root.post(MainActivity.this::stackChanged);
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                if (view == web && herPage(view, origin)) opened();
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
                        opened();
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
                        showProblem(at, false);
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
                    if (alive() && view == web) openingFailed();
                });
            }
        });
        root.addView(web, 0, everywhere());
        opening = true;
        // Until the PC has shown who it is, the screen that asked for it stays. After that a page
        // that is on its way says so, and is given up on long before the phone itself would.
        if (prefs.getString(KEY_FINGERPRINT, null) != null) {
            screens.reset(new OpeningScreen(this));
        } else {
            setupScreen().connecting(at);
        }
        root.postDelayed(tooSlow, answered ? OPENING_SLOWLY_MS : OPENING_MS);
        attachPttOverlayIfVisible();
        String code = pendingCode;
        pendingCode = null;
        web.loadUrl(origin + "/" + (code == null ? "" : "#pair=" + code));
    }

    /** Her page has something to show: whatever waited over it goes. */
    private void opened() {
        root.removeCallbacks(tooSlow);
        if (!opening) return;
        opening = false;
        openedAt = SystemClock.elapsedRealtime();
        web.clearHistory();
        if (screens.top() instanceof OpeningScreen) screens.clear();
        else stackChanged();
    }

    /** Nothing answers at her address. */
    private void openingFailed() {
        if (!alive() || web == null) return;
        String at = address();
        CompanionStateStore.markOffline(this);
        CompanionStateStore.refreshOfflineCache(this);
        AstraStatusWidgetProvider.refreshAll(this);
        VoiceWidgetProvider.refreshAll(this);
        boolean wantedToTalk = pendingVoiceStart;
        pendingVoiceStart = false;
        if (prefs.getString(KEY_FINGERPRINT, null) == null) {
            // Nothing has been paired yet: that address is not worth keeping.
            dropWeb();
            prefs.edit().remove(KEY_ADDRESS).apply();
            setupScreen().nothingAt(at);
            return;
        }
        showProblem(at, false);
        if (wantedToTalk) showNativePtt(null);
    }

    /** Asks an address that was typed or found for its certificate; see {@link #askWhetherItIsHer}. */
    void connectUnpinned(String at) {
        // Whatever answers there is not yet known to be the PC a kept key was made for.
        forgetUnlock();
        prefs.edit()
                .putString(KEY_ADDRESS, at)
                .putString(CompanionStateStore.KEY_MESH_TYPE, "lan")
                .remove(KEY_FINGERPRINT)
                .apply();
        showStation();
    }

    // ---------------------------------------------------------------- the phone's own check

    /**
     * What her page may ask of the app. The page calls these off the main thread; whatever
     * does something is handed to the main thread and checked there first.
     */
    private final class Bridge {
        private final WebView page;
        private final String origin;
        /** What the page keeps or reads here is that PC's, and this phone may leave it any time. */
        private final ForPc pc = ForPc.now();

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

        /** The messages that wait for the PC, see {@link Outbox#json}. */
        @JavascriptInterface
        public String waitingMessages() {
            String[] all = {"[]"};
            pc.whileStill(() -> all[0] = Outbox.json(prefs));
            return all[0];
        }

        @JavascriptInterface
        public void keepMessage(String id, String text) {
            if (id == null || text == null) return;
            pc.whileStill(() -> Outbox.keep(prefs, new Outbox.Message(id, text)));
        }

        /** The PC has it, or the person took it back. */
        @JavascriptInterface
        public void dropMessage(String id) {
            pc.whileStill(() -> Outbox.drop(prefs, id));
        }

        /** Asked by pages up to beta 7 only: they keep what waits themselves. */
        @JavascriptInterface
        public String takeNativeOutbox() {
            String[] words = {"[]"};
            pc.whileStill(() -> words[0] = Outbox.takeWords(prefs));
            return words[0];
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
        public void setDeviceToken(final String bearerToken) {
            root.post(() -> {
                if (herPage(page, origin)) setDeviceTokenNow(bearerToken);
            });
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

        /** Not the names of his home Wi-Fi and Bluetooth: they are his network's, and stay here. */
        @JavascriptInterface
        public String getCompanionSensesConfig() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return "{}";
            try {
                return new JSONObject()
                        .put("notificationsEnabled", CompanionStateStore.isNotifForwardEnabled(MainActivity.this))
                        .put("notificationListenerBound", AstraNotificationListenerService.isListenerConnected())
                        .put("notificationAllowlist", prefs.getString(CompanionStateStore.KEY_NOTIF_ALLOWLIST, ""))
                        .put("presenceEnabled", CompanionStateStore.isPresenceEnabled(MainActivity.this))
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
        public String getOfflineStatus() {
            if (prefs.getString(KEY_FINGERPRINT, null) == null) return "{}";
            try {
                CompanionStateStore.OfflineContextSummary summary =
                        CompanionStateStore.refreshOfflineCache(MainActivity.this);
                EdgeModelCatalog.HardwareSelection hw =
                        EdgeModelCatalog.probeDevice(
                                MainActivity.this, EdgeRuntimeBridge.isNativeEdgeAvailable());
                return new JSONObject()
                        .put("modelReady", summary.modelReady)
                        .put("modelLabel", summary.modelLabel)
                        .put("modelSummary", OnDeviceLlmEngine.modelStatusSummary(MainActivity.this))
                        .put("queuedTurns", summary.queuedTurnCount)
                        .put("queuedTurnCount", summary.queuedTurnCount)
                        .put("activeObjectiveTitle", summary.activeObjectiveTitle)
                        .put("pendingRecoveryStep", summary.pendingRecoveryStep)
                        .put("pendingHandoffTitle", summary.pendingHandoffTitle)
                        .put("edgeTier", hw.tier.name())
                        .put("recommendedEdgeModel", hw.recommendedModel.id)
                        .put("nativeEdgeAvailable", EdgeRuntimeBridge.isNativeEdgeAvailable())
                        .put("trimUnloadCount", EdgeRuntimeBridge.getTrimUnloadCount())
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
                voiceCapture.refreshSpeakChip(MainActivity.this);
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

    private void setDeviceTokenNow(String bearerToken) {
        if (bearerToken == null || bearerToken.isEmpty()) {
            TokenVault.clearToken(prefs, KEY_ALERT_TOKEN);
            prefs.edit()
                    .remove(KEY_ALERT_ENABLED)
                    .remove(KEY_LAST_ALERT_ID)
                    .apply();
            AlertPollerService.cancel(this);
            PresenceMonitorService.cancel(this);
            return;
        }
        if (!DEVICE_TOKEN.matcher(bearerToken).matches()) {
            return;
        }
        if (TokenVault.putToken(prefs, KEY_ALERT_TOKEN, bearerToken)) {
            if (CompanionStateStore.isPresenceEnabled(this)
                    && prefs.getString(KEY_ADDRESS, null) != null
                    && prefs.getString(KEY_FINGERPRINT, null) != null) {
                PresenceMonitorService.schedule(this);
            }
        }
    }

    private void setAlertPollingNow(boolean on, String token) {
        if (!on) {
            prefs.edit()
                    .remove(KEY_ALERT_ENABLED)
                    .remove(KEY_LAST_ALERT_ID)
                    .apply();
            AlertPollerService.cancel(this);
            return;
        }
        boolean hasToken = false;
        if (token != null && DEVICE_TOKEN.matcher(token).matches()) {
            hasToken = TokenVault.putToken(prefs, KEY_ALERT_TOKEN, token);
        } else {
            String existing = TokenVault.getToken(prefs, KEY_ALERT_TOKEN);
            hasToken = existing != null && DEVICE_TOKEN.matcher(existing).matches();
        }
        if (!hasToken) {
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

    /** Her page shows these words where the button was pressed. */
    private void tellVoiceError(WebView page, int words) {
        tell(
                page,
                "window.astraNaviVoiceError && window.astraNaviVoiceError("
                        + JSONObject.quote(getString(words))
                        + ")");
    }

    private void tellCameraError(WebView page, int words) {
        tell(
                page,
                "window.astraNaviCameraError && window.astraNaviCameraError("
                        + JSONObject.quote(getString(words))
                        + ")");
    }

    private void startVoiceNow(WebView page) {
        cancelVoiceNow();
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            voiceTargetPage = page;
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            tellVoiceError(page, R.string.page_mic_allow);
            return;
        }
        if (!voiceCapture.startCapture(this, false, "astranavi-voice-rec")) {
            tellVoiceError(page, R.string.page_mic_busy);
            return;
        }
        voiceTargetPage = page;
        showPttBanner(
                AstraFaceRenderer.Expression.FOCUSED_MISSION,
                getString(R.string.ptt_state_listening),
                "");
        Log.i("AstraPtt", "PTT state=listening source=webview");
    }

    private void stopVoiceNow(WebView page) {
        voiceTargetPage = null;
        byte[] wav = voiceCapture.stopCaptureToWav();
        if (wav == null) {
            tellVoiceError(page, R.string.page_mic_short);
            return;
        }
        String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
        showPttBanner(
                AstraFaceRenderer.Expression.FOCUSED_MISSION,
                getString(R.string.ptt_state_sending),
                "");
        Log.i("AstraPtt", "PTT state=sending source=webview audioBytes=" + wav.length);
        tell(page, "window.astraNaviVoiceReady && window.astraNaviVoiceReady(" + JSONObject.quote(b64) + ")");
    }

    void cancelVoiceNow() {
        voiceTargetPage = null;
        voiceCapture.cancelCapture();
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

    void launchNotificationAccessSettings() {
        try {
            startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
        } catch (Exception ignored) {
            // fallback if settings activity unavailable
        }
    }

    /** Reads the name of the Wi-Fi this phone is on; the phone asks for its permission first. */
    void useThisWifi(WifiName then) {
        wantsWifi = then;
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(
                    new String[] {
                        Manifest.permission.ACCESS_FINE_LOCATION,
                        Manifest.permission.ACCESS_COARSE_LOCATION
                    },
                    REQ_WIFI_NAME);
            return;
        }
        tellWifiName();
    }

    private void tellWifiName() {
        WifiName then = wantsWifi;
        wantsWifi = null;
        if (then == null) return;
        boolean may =
                checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                        == PackageManager.PERMISSION_GRANTED;
        then.is(may ? PresenceMonitorService.currentWifiName(this) : null);
    }

    void applyPresenceConfigNow(boolean enabled, String homeSsid, String homeBtName) {
        CompanionStateStore.setPresenceConfig(this, enabled, homeSsid, homeBtName, -1L);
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
        } else {
            maybeRequestBackgroundLocationForPresence();
        }
        PresenceMonitorService.schedule(this);
        PresenceMonitorService.checkNow(this);
    }

    /**
     * Android 10+ (API 29) forbids requesting ACCESS_BACKGROUND_LOCATION alongside
     * ACCESS_FINE_LOCATION; it must be requested separately after foreground location is granted,
     * and Google Play requires an explicit in-app Prominent Disclosure modal before showing the
     * OS background-location prompt.
     */
    private void maybeRequestBackgroundLocationForPresence() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return;
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        if (checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                != PackageManager.PERMISSION_GRANTED) {
            showBackgroundLocationProminentDisclosure();
        }
    }

    private void showBackgroundLocationProminentDisclosure() {
        if (isFinishing() || isDestroyed()) return;
        if (bgLocationDisclosureDialog != null && bgLocationDisclosureDialog.isShowing()) {
            return;
        }
        bgLocationDisclosureDialog =
                new AlertDialog.Builder(this)
                        .setTitle(R.string.presence_bg_disclosure_title)
                        .setMessage(R.string.presence_bg_disclosure_body)
                        .setCancelable(false)
                        .setPositiveButton(
                                R.string.presence_bg_disclosure_accept,
                                (dialog, which) -> {
                                    bgLocationDisclosureDialog = null;
                                    CompanionStateStore.setBackgroundLocationDisclosureAccepted(
                                            this, true);
                                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                                            && checkSelfPermission(
                                                            Manifest.permission
                                                                    .ACCESS_BACKGROUND_LOCATION)
                                                    != PackageManager.PERMISSION_GRANTED) {
                                        requestPermissions(
                                                new String[] {
                                                    Manifest.permission.ACCESS_BACKGROUND_LOCATION
                                                },
                                                REQ_PRESENCE_BACKGROUND_LOCATION);
                                    }
                                })
                        .setNegativeButton(
                                R.string.presence_bg_disclosure_decline,
                                (dialog, which) -> {
                                    bgLocationDisclosureDialog = null;
                                    CompanionStateStore.setBackgroundLocationDisclosureAccepted(
                                            this, false);
                                    Toast.makeText(
                                                    this,
                                                    R.string.presence_bg_disclosure_declined_status,
                                                    Toast.LENGTH_LONG)
                                            .show();
                                })
                        .create();
        bgLocationDisclosureDialog.show();
    }

    @Override
    public void onRequestPermissionsResult(
            int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO && voiceTargetPage != null) {
            boolean granted =
                    grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (!granted) {
                tellVoiceError(voiceTargetPage, R.string.page_mic_refused);
            }
            voiceTargetPage = null;
        } else if (requestCode == REQ_RECORD_AUDIO && screens.top() instanceof TalkScreen) {
            ((TalkScreen) screens.top()).microphoneAnswered();
        } else if (requestCode == REQ_CAMERA && pendingCameraPage != null) {
            boolean granted =
                    grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
            if (granted) {
                launchCameraCapture();
            } else {
                tellCameraError(pendingCameraPage, R.string.page_camera_allow);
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
        } else if (requestCode == REQ_WIFI_NAME) {
            tellWifiName();
        } else if (requestCode == REQ_PRESENCE_PERMS) {
            if (CompanionStateStore.isPresenceEnabled(this)) {
                maybeRequestBackgroundLocationForPresence();
                PresenceMonitorService.checkNow(this);
            }
        } else if (requestCode == REQ_PRESENCE_BACKGROUND_LOCATION) {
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
                    pairing.handleScannedQrPayload(payload);
                }
            } else if (resultCode == QrScannerActivity.RESULT_TYPE) {
                pairing.typeInstead();
            }
            return;
        }
        if (requestCode != REQ_CAMERA_CAPTURE) return;
        final WebView targetPage = pendingCameraPage;
        final String targetOrigin = pendingCameraOrigin;
        final String reqId = pendingCameraRequestId;
        final String bearer = pendingCameraBearer;
        final File outputFile = pendingCameraOutputFile;
        pendingCameraOutputFile = null;
        clearPendingCamera();
        final byte[] jpegBytes;
        try {
            if (targetPage == null || reqId == null || !herPage(targetPage, targetOrigin)) return;
            if (resultCode != RESULT_OK) {
                tellCameraError(targetPage, R.string.page_camera_cancelled);
                return;
            }
            byte[] captured = null;
            if (outputFile != null && outputFile.exists() && outputFile.length() > 0) {
                captured =
                        CameraCaptureProvider.decodeAndCompressForUpload(
                                outputFile, 1600, MAX_CAMERA_UPLOAD_BYTES);
            }
            if (captured == null && data != null && data.getExtras() != null) {
                Object rawExtra = data.getExtras().get("data");
                if (rawExtra instanceof Bitmap) {
                    Bitmap frame = (Bitmap) rawExtra;
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    frame.compress(Bitmap.CompressFormat.JPEG, 85, baos);
                    captured = baos.toByteArray();
                }
            }
            if (captured == null || captured.length == 0) {
                tellCameraError(targetPage, R.string.page_camera_empty);
                return;
            }
            jpegBytes = captured;
        } finally {
            CameraCaptureProvider.deleteQuietly(outputFile);
        }
        if (jpegBytes.length > MAX_CAMERA_UPLOAD_BYTES) {
            tellCameraError(targetPage, R.string.page_camera_large);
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
        VoiceCaptureController.uploadCameraFrameAsync(
                address,
                fingerprint,
                authToken,
                sessionToken,
                reqId,
                b64,
                (ok, status) ->
                        root.post(
                                () -> {
                                    if (!herPage(targetPage, targetOrigin)) return;
                                    if (ok) {
                                        tell(
                                                targetPage,
                                                "window.astraNaviCameraReady && window.astraNaviCameraReady("
                                                        + JSONObject.quote(reqId)
                                                        + ", \"image/jpeg\", null)");
                                    } else {
                                        Log.w("AstraCamera", "Upload refused status=" + status);
                                        tellCameraError(targetPage, R.string.page_camera_upload);
                                    }
                                }));
    }

    private void clearPendingCamera() {
        cameraCaptureInFlight = false;
        pendingCameraRequestId = null;
        pendingCameraOrigin = null;
        pendingCameraBearer = null;
        pendingCameraPage = null;
        CameraCaptureProvider.deleteQuietly(pendingCameraOutputFile);
        pendingCameraOutputFile = null;
    }

    private void startCameraBorrowNow(
            WebView page, String origin, String requestId, String purpose, String bearerToken) {
        if (requestId == null || requestId.trim().isEmpty()) return;
        if (!getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            tellCameraError(page, R.string.page_camera_none);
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
                tellCameraError(pendingCameraPage, R.string.page_camera_none);
            }
            clearPendingCamera();
            return;
        }
        CameraCaptureProvider.CaptureTarget target = CameraCaptureProvider.createTempTarget(this);
        if (target != null) {
            pendingCameraOutputFile = target.file;
            capture.putExtra(MediaStore.EXTRA_OUTPUT, target.uri);
            capture.addFlags(
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            capture.setClipData(ClipData.newRawUri("camera_capture", target.uri));
        }
        cameraCaptureInFlight = true;
        try {
            startActivityForResult(capture, REQ_CAMERA_CAPTURE);
        } catch (RuntimeException err) {
            if (pendingCameraPage != null) {
                tellCameraError(pendingCameraPage, R.string.page_camera_none);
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
        return StationUiKit.isSameHttpsOrigin(origin, at)
                && pinned != null
                && pinned.equals(StationUiKit.fingerprintOf(page.getCertificate()));
    }

    private static boolean isSameHttpsOrigin(String expectedOrigin, String candidateUrl) {
        return StationUiKit.isSameHttpsOrigin(expectedOrigin, candidateUrl);
    }

    private static boolean sameHttpsAuthority(String a, String b) {
        return StationUiKit.sameHttpsAuthority(a, b);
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

    private void notifyStepUpIncomplete(int messageResId) {
        Runnable show =
                () -> {
                    Toast.makeText(MainActivity.this, messageResId, Toast.LENGTH_LONG).show();
                    AstraStatusWidgetProvider.refreshAll(MainActivity.this);
                    AlertPollerService.pollNow(MainActivity.this);
                };
        if (root != null) {
            root.post(show);
        } else {
            runOnUiThread(show);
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
            // No hardware biometric key enrolled on this phone: guide user to sign in.
            notifyStepUpIncomplete(R.string.approval_toast_sign_in);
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
                        // Cancelled: tell the user the approval was not sent and keep it reachable.
                        notifyStepUpIncomplete(R.string.approval_toast_stepup_cancelled);
                    });
        } catch (InvalidKeyException | UnrecoverableKeyException gone) {
            forgetUnlock();
            notifyStepUpIncomplete(R.string.approval_toast_sign_in);
        } catch (Exception ignored) {
            // Fall back to Station WebView sign-in with an explicit message.
            notifyStepUpIncomplete(R.string.approval_toast_sign_in);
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
                                    notifyStepUpIncomplete(R.string.approval_toast_sign_in);
                                    return;
                                }
                                if (unlockStatus != 200) {
                                    notifyStepUpIncomplete(R.string.approval_toast_stepup_failed);
                                    return;
                                }
                                JSONObject unlockJson =
                                        new JSONObject(readStreamFully(unlockConn.getInputStream()));
                                String freshSession = unlockJson.optString("session", "").trim();
                                if (!UNLOCK_KEY.matcher(freshSession).matches()) {
                                    notifyStepUpIncomplete(R.string.approval_toast_stepup_failed);
                                    return;
                                }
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
                                    final int doneRes =
                                            allow
                                                    ? R.string.approval_toast_approved
                                                    : R.string.approval_toast_declined;
                                    root.post(
                                            () ->
                                                    Toast.makeText(
                                                                    MainActivity.this,
                                                                    doneRes,
                                                                    Toast.LENGTH_SHORT)
                                                            .show());
                                } else if (approveStatus == 404
                                        || approveStatus == 409
                                        || approveStatus == 410) {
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
                                    AlertPollerService.pollNow(MainActivity.this);
                                    root.post(
                                            () ->
                                                    Toast.makeText(
                                                                    MainActivity.this,
                                                                    R.string.approval_toast_already_answered,
                                                                    Toast.LENGTH_SHORT)
                                                            .show());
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
                                    } else {
                                        notifyStepUpIncomplete(R.string.approval_toast_sign_in);
                                    }
                                } else {
                                    notifyStepUpIncomplete(R.string.approval_toast_stepup_failed);
                                }
                            } catch (Exception ignored) {
                                // Tell the user the approval did not go through and keep it visible.
                                notifyStepUpIncomplete(R.string.approval_toast_unreachable);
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
        LinearLayout sheet = Ui.column(this);
        sheet.addView(Ui.title(this, getString(R.string.approval_pc_only_title)));
        Ui.add(sheet, Ui.body(this, getString(R.string.approval_pc_only_body)), 8f);
        boolean more =
                reason != null
                        && !reason.isEmpty()
                        && !reason.equals(getString(R.string.approval_pc_only_body));
        if (more) Ui.add(sheet, Ui.small(this, reason), 8f);
        Button ok = Ui.button(this, R.string.all_right, Ui.Level.FILLED, null);
        Ui.add(sheet, ok, 20f);
        final Dialog dialog = showSheet(sheet, true);
        ok.setOnClickListener((View v) -> dialog.dismiss());
    }

    /** Shows a sheet. There is one at a time, and it goes when the app does. */
    Dialog showSheet(LinearLayout content, boolean cancelable) {
        if (asking != null) asking.dismiss();
        asking = Ui.sheet(this, content, cancelable);
        return asking;
    }

    private static String readStreamFully(java.io.InputStream in) {
        return StationUiKit.readStreamFully(in);
    }

    /** Something other than her certificate answered: the page goes, and the user is told. */
    private void notHer(WebView view, String at) {
        if (alive() && view == web) {
            showProblem(at, true);
        }
    }

    private void dropWeb() {
        denyPendingWebPermission();
        root.removeCallbacks(tooSlow);
        opening = false;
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
        pairing.ask(R.string.trust_before, R.string.trust_after, at, seen, () -> {
            // A certificate trusted anew is a PC no kept key was made for.
            forgetUnlock();
            prefs.edit().putString(KEY_FINGERPRINT, seen).apply();
            showStation();
        }, () -> {
            // Not her: that address is forgotten, with anything it may have left in the page's
            // store. What was on this phone before stays.
            prefs.edit().remove(KEY_ADDRESS).apply();
            WebStorage.getInstance().deleteAllData();
            showSetup();
        });
    }

    void startOver() {
        cancelVoiceNow();
        dropWeb();
        forgetUnlock();
        AlertPollerService.cancel(this);
        PresenceMonitorService.cancel(this);
        ForPc.leave(
                () -> {
                    prefs.edit().clear().apply();
                    OfflineTurnQueue.clearAll(this);
                });
        WebStorage.getInstance().deleteAllData();
        AstraStatusWidgetProvider.refreshAll(this);
        VoiceWidgetProvider.refreshAll(this);
        showSetup();
    }

    // ---------------------------------------------------------------- the screens that are not her page

    private void showSetup() {
        dropWeb();
        setupScreen().connecting(null);
    }

    /** The set-up page. One that is open stays where it is, with whatever is open on top of it. */
    SetupScreen setupScreen() {
        SetupScreen open = screens.find(SetupScreen.class);
        if (open != null) return open;
        SetupScreen setup = new SetupScreen(this);
        screens.reset(setup);
        return setup;
    }

    /** Her page goes. What the person has open meanwhile stays open, unless a stranger answered. */
    private void showProblem(String at, boolean stranger) {
        // A PC that answers and a page that does not hold: opened again by itself, that would go
        // round and round. It takes the person now, or a PC that has been away in between.
        boolean held = !opening && SystemClock.elapsedRealtime() - openedAt >= HELD_MS;
        boolean waits = pcAnswered && !held;
        dropWeb();
        ProblemScreen problem = new ProblemScreen(this, at, stranger, waits);
        ScreenStack.Screen top = screens.top();
        boolean inUse = top != null && !(top instanceof OpeningScreen) && !(top instanceof ProblemScreen);
        if (inUse && !stranger) screens.base(problem);
        else screens.reset(problem);
    }

    /** A chat with the small model on this phone, or a place to leave messages for the PC. */
    void showOfflineChat(String words) {
        CompanionStateStore.refreshOfflineCache(this);
        ScreenStack.Screen top = screens.top();
        if (top instanceof OfflineChatScreen) ((OfflineChatScreen) top).add(words);
        else open(new OfflineChatScreen(this, words));
    }

    void showNativePtt(String words) {
        ScreenStack.Screen top = screens.top();
        if (top instanceof TalkScreen) ((TalkScreen) top).add(words);
        else open(new TalkScreen(this, words));
    }

    void showCompanionSettings() {
        open(new CompanionSettingsScreen(this));
    }

    /** Opens a screen over what is there. Of each kind there is one. */
    private void open(ScreenStack.Screen screen) {
        ScreenStack.Screen top = screens.top();
        boolean same = top != null && top.getClass() == screen.getClass();
        if (same || top instanceof OpeningScreen) screens.replace(screen);
        else screens.push(screen);
    }

    boolean hasMicrophone() {
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                == PackageManager.PERMISSION_GRANTED;
    }

    boolean mayRecord() {
        if (hasMicrophone()) return true;
        requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        return false;
    }

    boolean startNativePttVoiceCapture() {
        cancelVoiceNow();
        return mayRecord() && voiceCapture.startCapture(this, true, "astranavi-native-ptt-rec");
    }

    byte[] stopNativePttVoiceCapture() {
        return voiceCapture.stopCaptureToWav();
    }

    void setSpokenReplies(boolean on) {
        CompanionStateStore.setPttSpokenReplyEnabled(this, on);
        if (!on) pttSpeechHelper.stop();
        voiceCapture.refreshSpeakChip(this);
    }

    void stopOpusVoiceStream() {
        OpusVoiceStreamClient client = opusStreamClient;
        opusStreamClient = null;
        if (client != null) client.stop();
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
                    voiceCapture.getBannerReplyText());
        } else if ("offline".equals(lower) || "unreachable".equals(lower)) {
            showPttBanner(
                    AstraFaceRenderer.Expression.OFFLINE,
                    getString(R.string.ptt_state_offline_fallback),
                    voiceCapture.getBannerReplyText());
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
        voiceCapture.setBanner(expr, stateText, replyText);
        attachPttOverlayIfVisible();
    }

    private void dismissPttBanner() {
        voiceCapture.dismissBanner(pttSpeechHelper);
    }

    /** Over her page only: this app's own screens say the same themselves. */
    private void attachPttOverlayIfVisible() {
        if (screens.isEmpty()) voiceCapture.attachBanner(this, root, pttSpeechHelper);
        else voiceCapture.detachBanner();
    }

    void enqueueNativeOutbox(String text) {
        Outbox.keep(prefs, Outbox.Message.of(text));
    }

    /** The words that wait for the PC, oldest first. */
    List<String> nativeOutbox() {
        List<String> words = new ArrayList<>();
        for (Outbox.Message message : Outbox.all(prefs)) words.add(message.text);
        return words;
    }

    private static String fingerprintOf(android.net.http.SslCertificate certificate) {
        return StationUiKit.fingerprintOf(certificate);
    }
}
