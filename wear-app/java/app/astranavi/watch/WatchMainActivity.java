package app.astranavi.watch;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Bundle;
import android.text.InputType;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.ByteArrayOutputStream;
import java.util.Locale;

/**
 * Circular Wear OS Watch Station Activity:
 * - Renders Astra's live expressive face and Station status
 * - Displays pending approval cards with one-tap Approve / Deny over pinned TLS
 * - Supports Push-to-Talk voice capture (16kHz PCM WAV -> POST /api/companion/ptt)
 *   and quick text fallback, showing Astra's live reply on the watch face
 * - Fires distinct tactile haptic waveforms (WatchHaptics) on state transitions and actions
 */
public final class WatchMainActivity extends Activity {
    private static final String TAG = "AstraWatchUi";
    static final String EXTRA_START_PTT = "app.astranavi.watch.START_PTT";
    static final String EXTRA_PTT_TEXT = "app.astranavi.watch.PTT_TEXT";
    static final String EXTRA_TILE_ACTION = "app.astranavi.watch.TILE_ACTION";
    static final String EXTRA_AMBIENT_MODE = "app.astranavi.watch.AMBIENT_MODE";
    static final String EXTRA_AMBIENT_TICK = "app.astranavi.watch.AMBIENT_TICK";
    static final String ACTION_SET_AMBIENT = "app.astranavi.watch.SET_AMBIENT";
    private static final int REQ_RECORD_AUDIO = 201;
    private static final int VOICE_RATE = 16000;
    private static final int MAX_PCM_BYTES = 640_000;

    private ScrollView rootScroll;
    private ImageView faceView;
    private TextView titleView;
    private LinearLayout quickGlancePill;
    private ImageView glanceMoodIcon;
    private TextView glanceStatusView;
    private TextView glancePendingView;
    private TextView statusView;
    private Button ambientToggleBtn;
    private LinearLayout interactiveContainer;
    private LinearLayout handoffCard;
    private TextView handoffTitleView;
    private LinearLayout recoveryCard;
    private TextView recoveryHeaderView;
    private TextView recoveryDetailView;
    private TextView recoveryPcOnlyView;
    private LinearLayout recoveryRow;
    private Button recoveryApproveBtn;
    private TextView approvalTitleView;
    private TextView pcOnlyNoticeView;
    private LinearLayout approvalRow;
    private Button approveBtn;
    private TextView replyView;
    private EditText quickInput;
    private Button pttButton;

    private volatile WatchStationClient.CompanionState currentState =
            WatchStationClient.CompanionState.offline();
    private volatile WatchStationClient.HandoffCard currentHandoff;
    private boolean ambientMode;
    private final WatchAmbientController ambientController = new WatchAmbientController();
    private AudioRecord audioRecord;
    private Thread recordThread;
    private ByteArrayOutputStream pcmBuffer;
    private volatile boolean recording;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        SharedPreferences watchPrefs = WatchStationClient.prefs(this);
        WatchTokenVault.getToken(watchPrefs, WatchStationClient.KEY_TOKEN);
        WatchTokenVault.getToken(watchPrefs, WatchStationClient.KEY_SESSION);
        ambientMode = WatchStateStore.isAmbientMode(this);
        buildWatchUi();
        handleIntent(getIntent());
        applyAmbientVisuals(WatchStateStore.readCachedGlance(this));
        WatchPollerService.schedule(this);
        refreshStateAsync();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
        refreshStateAsync();
    }

    @Override
    protected void onDestroy() {
        stopRecordingInternal(false);
        super.onDestroy();
    }

    private void buildWatchUi() {
        rootScroll = new ScrollView(this);
        rootScroll.setBackgroundColor(getColor(R.color.watch_bg));
        rootScroll.setFillViewport(true);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_HORIZONTAL);
        int pad = dp(18);
        col.setPadding(pad, dp(22), pad, dp(26));

        faceView = new ImageView(this);
        faceView.setImageBitmap(
                WatchFaceRenderer.render(WatchFaceRenderer.Expression.HAPPY_CALM, 192, ambientMode));
        LinearLayout.LayoutParams faceLp = new LinearLayout.LayoutParams(dp(92), dp(92));
        faceLp.bottomMargin = dp(8);
        col.addView(faceView, faceLp);

        titleView = new TextView(this);
        titleView.setText(R.string.app_name);
        titleView.setTextColor(getColor(R.color.watch_text));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        titleView.setTypeface(Typeface.DEFAULT_BOLD);
        titleView.setGravity(Gravity.CENTER);
        col.addView(titleView);

        // Quick-Glance status pill (mood icon + live glance status + pending count)
        quickGlancePill = new LinearLayout(this);
        quickGlancePill.setOrientation(LinearLayout.HORIZONTAL);
        quickGlancePill.setGravity(Gravity.CENTER_VERTICAL);
        quickGlancePill.setPadding(dp(10), dp(5), dp(10), dp(5));
        quickGlancePill.setOnClickListener(v -> setAmbientMode(!ambientMode));

        glanceMoodIcon = new ImageView(this);
        LinearLayout.LayoutParams iconLp = new LinearLayout.LayoutParams(dp(18), dp(18));
        iconLp.rightMargin = dp(6);
        quickGlancePill.addView(glanceMoodIcon, iconLp);

        glanceStatusView = new TextView(this);
        glanceStatusView.setText(R.string.status_ready);
        glanceStatusView.setTextColor(getColor(R.color.watch_text));
        glanceStatusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        glanceStatusView.setTypeface(Typeface.DEFAULT_BOLD);
        quickGlancePill.addView(glanceStatusView);

        glancePendingView = new TextView(this);
        glancePendingView.setTextColor(getColor(R.color.watch_sun));
        glancePendingView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f);
        glancePendingView.setTypeface(Typeface.DEFAULT_BOLD);
        glancePendingView.setPadding(dp(6), 0, 0, 0);
        glancePendingView.setVisibility(View.GONE);
        quickGlancePill.addView(glancePendingView);

        LinearLayout.LayoutParams pillLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        pillLp.topMargin = dp(4);
        pillLp.bottomMargin = dp(4);
        col.addView(quickGlancePill, pillLp);

        statusView = new TextView(this);
        statusView.setText(R.string.status_ready);
        statusView.setTextColor(getColor(R.color.watch_sky));
        statusView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
        statusView.setTypeface(Typeface.DEFAULT_BOLD);
        statusView.setGravity(Gravity.CENTER);
        statusView.setPadding(0, dp(2), 0, dp(6));
        col.addView(statusView);

        ambientToggleBtn =
                pillButton(
                        getString(R.string.btn_ambient_on),
                        getColor(R.color.watch_card),
                        getColor(R.color.watch_soft));
        ambientToggleBtn.setOnClickListener(v -> setAmbientMode(!ambientMode));
        LinearLayout.LayoutParams ambLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        ambLp.bottomMargin = dp(8);
        col.addView(ambientToggleBtn, ambLp);

        interactiveContainer = new LinearLayout(this);
        interactiveContainer.setOrientation(LinearLayout.VERTICAL);
        interactiveContainer.setGravity(Gravity.CENTER_HORIZONTAL);
        col.addView(
                interactiveContainer,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        // 1-tap "Continue with Astra" handoff card (visible when PC-lock handoff ticket is pending)
        handoffCard = new LinearLayout(this);
        handoffCard.setOrientation(LinearLayout.VERTICAL);
        handoffCard.setGravity(Gravity.CENTER_HORIZONTAL);
        handoffCard.setVisibility(View.GONE);
        GradientDrawable handoffBg = new GradientDrawable();
        handoffBg.setColor(getColor(R.color.watch_card));
        handoffBg.setCornerRadius(dp(14));
        handoffBg.setStroke(dp(1), getColor(R.color.watch_sun));
        handoffCard.setBackground(handoffBg);
        handoffCard.setPadding(dp(10), dp(8), dp(10), dp(8));

        TextView handoffHeader = new TextView(this);
        handoffHeader.setText(R.string.handoff_card_title);
        handoffHeader.setTextColor(getColor(R.color.watch_sun));
        handoffHeader.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        handoffHeader.setTypeface(Typeface.DEFAULT_BOLD);
        handoffHeader.setGravity(Gravity.CENTER);
        handoffCard.addView(handoffHeader);

        handoffTitleView = new TextView(this);
        handoffTitleView.setTextColor(getColor(R.color.watch_text));
        handoffTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        handoffTitleView.setGravity(Gravity.CENTER);
        handoffTitleView.setPadding(0, dp(2), 0, dp(6));
        handoffCard.addView(handoffTitleView);

        Button continueWatchBtn =
                pillButton(
                        getString(R.string.btn_continue_watch),
                        getColor(R.color.watch_sun),
                        0xFF090B1A);
        continueWatchBtn.setOnClickListener(v -> claimHandoffOnWatch());
        LinearLayout.LayoutParams handoffBtnLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        handoffBtnLp.bottomMargin = dp(4);
        handoffCard.addView(continueWatchBtn, handoffBtnLp);

        Button continuePhoneBtn =
                pillButton(
                        getString(R.string.btn_continue_phone),
                        getColor(R.color.watch_sky),
                        0xFF090B1A);
        continuePhoneBtn.setOnClickListener(v -> openHandoffOnPhone());
        handoffCard.addView(
                continuePhoneBtn,
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        LinearLayout.LayoutParams cardLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        cardLp.bottomMargin = dp(8);
        interactiveContainer.addView(handoffCard, cardLp);

        // Phase 2 Hybrid Recovery card ("Step N failed — Revised step (X/2)")
        recoveryCard = new LinearLayout(this);
        recoveryCard.setOrientation(LinearLayout.VERTICAL);
        recoveryCard.setGravity(Gravity.CENTER_HORIZONTAL);
        recoveryCard.setVisibility(View.GONE);
        GradientDrawable recoveryBg = new GradientDrawable();
        recoveryBg.setColor(getColor(R.color.watch_card));
        recoveryBg.setCornerRadius(dp(14));
        recoveryBg.setStroke(dp(1), getColor(R.color.watch_blush));
        recoveryCard.setBackground(recoveryBg);
        recoveryCard.setPadding(dp(10), dp(8), dp(10), dp(8));

        recoveryHeaderView = new TextView(this);
        recoveryHeaderView.setTextColor(getColor(R.color.watch_sun));
        recoveryHeaderView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        recoveryHeaderView.setTypeface(Typeface.DEFAULT_BOLD);
        recoveryHeaderView.setGravity(Gravity.CENTER);
        recoveryCard.addView(recoveryHeaderView);

        recoveryDetailView = new TextView(this);
        recoveryDetailView.setTextColor(getColor(R.color.watch_text));
        recoveryDetailView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f);
        recoveryDetailView.setGravity(Gravity.CENTER);
        recoveryDetailView.setPadding(0, dp(2), 0, dp(4));
        recoveryCard.addView(recoveryDetailView);

        recoveryPcOnlyView = new TextView(this);
        recoveryPcOnlyView.setText(R.string.status_pc_only);
        recoveryPcOnlyView.setTextColor(getColor(R.color.watch_blush));
        recoveryPcOnlyView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        recoveryPcOnlyView.setTypeface(Typeface.DEFAULT_BOLD);
        recoveryPcOnlyView.setGravity(Gravity.CENTER);
        recoveryPcOnlyView.setPadding(0, dp(4), 0, dp(4));
        recoveryPcOnlyView.setVisibility(View.GONE);
        recoveryCard.addView(recoveryPcOnlyView);

        recoveryRow = new LinearLayout(this);
        recoveryRow.setOrientation(LinearLayout.HORIZONTAL);
        recoveryRow.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams recRowLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        recRowLp.topMargin = dp(4);

        recoveryApproveBtn =
                pillButton(getString(R.string.btn_approve), getColor(R.color.watch_sky), 0xFF090B1A);
        recoveryApproveBtn.setOnClickListener(v -> submitRecoveryDecision(true));
        Button recoveryDenyBtn =
                pillButton(getString(R.string.btn_deny), getColor(R.color.watch_blush), 0xFF090B1A);
        recoveryDenyBtn.setOnClickListener(v -> submitRecoveryDecision(false));
        LinearLayout.LayoutParams recHalf =
                new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        recHalf.setMargins(dp(4), 0, dp(4), 0);
        recoveryRow.addView(recoveryApproveBtn, recHalf);
        recoveryRow.addView(recoveryDenyBtn, new LinearLayout.LayoutParams(recHalf));
        recoveryCard.addView(recoveryRow, recRowLp);

        LinearLayout.LayoutParams recCardLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        recCardLp.bottomMargin = dp(8);
        interactiveContainer.addView(recoveryCard, recCardLp);

        approvalTitleView = new TextView(this);
        approvalTitleView.setTextColor(getColor(R.color.watch_sun));
        approvalTitleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        approvalTitleView.setGravity(Gravity.CENTER);
        approvalTitleView.setVisibility(View.GONE);
        interactiveContainer.addView(approvalTitleView);

        pcOnlyNoticeView = new TextView(this);
        pcOnlyNoticeView.setText(R.string.status_pc_only);
        pcOnlyNoticeView.setTextColor(getColor(R.color.watch_blush));
        pcOnlyNoticeView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        pcOnlyNoticeView.setTypeface(Typeface.DEFAULT_BOLD);
        pcOnlyNoticeView.setGravity(Gravity.CENTER);
        pcOnlyNoticeView.setPadding(0, dp(4), 0, dp(4));
        pcOnlyNoticeView.setVisibility(View.GONE);
        interactiveContainer.addView(pcOnlyNoticeView);

        approvalRow = new LinearLayout(this);
        approvalRow.setOrientation(LinearLayout.HORIZONTAL);
        approvalRow.setGravity(Gravity.CENTER);
        approvalRow.setVisibility(View.GONE);
        LinearLayout.LayoutParams rowLp =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        rowLp.topMargin = dp(6);
        rowLp.bottomMargin = dp(8);

        approveBtn = pillButton(getString(R.string.btn_approve), getColor(R.color.watch_sky), 0xFF090B1A);
        approveBtn.setOnClickListener(v -> submitApproval(true));
        Button denyBtn = pillButton(getString(R.string.btn_deny), getColor(R.color.watch_blush), 0xFF090B1A);
        denyBtn.setOnClickListener(v -> submitApproval(false));
        LinearLayout.LayoutParams half = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        half.setMargins(dp(4), 0, dp(4), 0);
        approvalRow.addView(approveBtn, half);
        approvalRow.addView(denyBtn, new LinearLayout.LayoutParams(half));
        interactiveContainer.addView(approvalRow, rowLp);

        pttButton = pillButton(getString(R.string.btn_ptt), getColor(R.color.watch_card), getColor(R.color.watch_sky));
        pttButton.setOnClickListener(v -> toggleVoicePtt());
        LinearLayout.LayoutParams full =
                new LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        full.topMargin = dp(4);
        full.bottomMargin = dp(6);
        interactiveContainer.addView(pttButton, full);

        quickInput = new EditText(this);
        quickInput.setHint("Quick message to Astra…");
        quickInput.setSingleLine(true);
        quickInput.setInputType(InputType.TYPE_CLASS_TEXT);
        quickInput.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        quickInput.setTextColor(getColor(R.color.watch_text));
        quickInput.setHintTextColor(getColor(R.color.watch_soft));
        GradientDrawable inBg = new GradientDrawable();
        inBg.setColor(getColor(R.color.watch_card));
        inBg.setCornerRadius(dp(12));
        inBg.setStroke(dp(1), getColor(R.color.watch_sky));
        quickInput.setBackground(inBg);
        quickInput.setPadding(dp(10), dp(6), dp(10), dp(6));
        interactiveContainer.addView(quickInput, new LinearLayout.LayoutParams(full));

        Button sendTextBtn = pillButton("Send Text PTT", getColor(R.color.watch_sky), 0xFF090B1A);
        sendTextBtn.setOnClickListener(
                v -> {
                    String txt =
                            quickInput.getText() == null ? "" : quickInput.getText().toString().trim();
                    if (!txt.isEmpty()) {
                        quickInput.setText("");
                        sendTextPttAsync(txt);
                    }
                });
        interactiveContainer.addView(sendTextBtn, new LinearLayout.LayoutParams(full));

        replyView = new TextView(this);
        replyView.setTextColor(getColor(R.color.watch_text));
        replyView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        replyView.setGravity(Gravity.CENTER);
        replyView.setPadding(dp(6), dp(8), dp(6), dp(8));
        String cachedReply =
                WatchStationClient.prefs(this).getString(WatchStationClient.KEY_LAST_REPLY, "");
        if (!cachedReply.isEmpty()) replyView.setText("Astra: " + cachedReply);
        interactiveContainer.addView(replyView);

        Button refreshBtn = pillButton(getString(R.string.btn_refresh), getColor(R.color.watch_card), getColor(R.color.watch_soft));
        refreshBtn.setOnClickListener(v -> refreshStateAsync());
        interactiveContainer.addView(refreshBtn, new LinearLayout.LayoutParams(full));

        Button pairBtn = pillButton("Pair Station", getColor(R.color.watch_card), getColor(R.color.watch_sky));
        pairBtn.setOnClickListener(v -> showManualPairDialog());
        interactiveContainer.addView(pairBtn, new LinearLayout.LayoutParams(full));

        rootScroll.addView(col);
        setContentView(rootScroll);
    }

    private void showManualPairDialog() {
        LinearLayout form = new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        form.setPadding(dp(10), dp(6), dp(10), dp(6));

        EditText linkOrAddr = new EditText(this);
        linkOrAddr.setHint("Pairing link or host:port");
        linkOrAddr.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        form.addView(linkOrAddr);

        EditText fpInput = new EditText(this);
        fpInput.setHint("Cert SHA-256 (if manual)");
        fpInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        form.addView(fpInput);

        EditText codeInput = new EditText(this);
        codeInput.setHint("6-digit pairing code");
        codeInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        form.addView(codeInput);

        new AlertDialog.Builder(this)
                .setTitle("Pair Watch Station")
                .setView(form)
                .setPositiveButton(
                        "Pair",
                        (d, w) -> {
                            String rawAddr = linkOrAddr.getText().toString().trim();
                            if (rawAddr.startsWith("astranavi-watch://")
                                    || rawAddr.startsWith("astranavi://")) {
                                Intent parsedIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(rawAddr));
                                handleIntent(parsedIntent);
                                return;
                            }
                            String fp =
                                    fpInput.getText()
                                            .toString()
                                            .replace(":", "")
                                            .replace(" ", "")
                                            .trim()
                                            .toUpperCase(Locale.ROOT);
                            String code = codeInput.getText().toString().trim();
                            performPairingAsync(rawAddr, fp, code);
                        })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void showPairCodeDialog(String at, String fp) {
        EditText codeInput = new EditText(this);
        codeInput.setHint("6-digit pairing code");
        codeInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        new AlertDialog.Builder(this)
                .setTitle("Enter Pairing Code")
                .setMessage("Enter the 6-digit code shown on desktop for " + at)
                .setView(codeInput)
                .setPositiveButton(
                        "Pair",
                        (d, w) -> performPairingAsync(at, fp, codeInput.getText().toString().trim()))
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void performPairingAsync(String at, String fp, String code) {
        if (replyView != null) replyView.setText("Pairing with Station…");
        new Thread(
                        () -> {
                            String devName =
                                    android.os.Build.MODEL != null
                                                    && !android.os.Build.MODEL.trim().isEmpty()
                                            ? android.os.Build.MODEL.trim()
                                            : "Wear OS Watch";
                            WatchStationClient.PairResult res =
                                    WatchStationClient.pairWithCode(this, at, fp, code, devName);
                            runOnUiThread(
                                    () -> {
                                        if (res.ok) {
                                            if (replyView != null) replyView.setText("Paired.");
                                            refreshStateAsync();
                                        } else if (replyView != null) {
                                            replyView.setText("Pair failed: " + res.detail);
                                        }
                                    });
                        })
                .start();
    }

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        String scheme = data == null ? null : data.getScheme();
        String host = data == null ? null : data.getHost();
        boolean isStationLink =
                ("astranavi-watch".equals(scheme) || "astranavi".equals(scheme))
                        && ("station".equals(host) || "pair-mesh".equals(host));
        if (data != null && isStationLink) {
            final String at =
                    "pair-mesh".equals(host)
                            ? data.getQueryParameter("addr")
                            : data.getQueryParameter("at");
            final String rawFp = data.getQueryParameter("fp");
            final String rawCode =
                    "pair-mesh".equals(host)
                            ? data.getQueryParameter("token")
                            : data.getQueryParameter("code");
            final String fallbackToken =
                    rawCode != null && !rawCode.trim().isEmpty()
                            ? rawCode
                            : data.getQueryParameter("token");
            final String pairingCode =
                    fallbackToken == null ? "" : fallbackToken.replaceAll("\\s+", "");
            intent.setData(null);
            final String fp =
                    rawFp == null
                            ? ""
                            : rawFp.replace(":", "").replace(" ", "").trim().toUpperCase(Locale.ROOT);
            if (WatchPinnedTls.isHomeAddress(at) && fp.matches("^[0-9A-F]{64}$")) {
                SharedPreferences p = WatchStationClient.prefs(this);
                String prevAt = p.getString(WatchStationClient.KEY_ADDRESS, "");
                String prevFp = p.getString(WatchStationClient.KEY_FINGERPRINT, "");
                boolean hasCode = pairingCode.matches("^[A-Za-z0-9_-]{6,64}$");
                if (!at.equals(prevAt) || !fp.equals(prevFp) || hasCode) {
                    // Security: never silently repoint credentials via exported deep-link intent.
                    String tail = fp.substring(fp.length() - 16);
                    new AlertDialog.Builder(this)
                            .setTitle("Pair Watch Station?")
                            .setMessage("Connect to " + at + "\nCert tail: " + tail)
                            .setCancelable(false)
                            .setPositiveButton(
                                    "Trust",
                                    (d, w) -> {
                                        if (hasCode) {
                                            performPairingAsync(at, fp, pairingCode);
                                        } else {
                                            WatchTokenVault.clearToken(p, WatchStationClient.KEY_TOKEN);
                                            WatchTokenVault.clearToken(p, WatchStationClient.KEY_SESSION);
                                            p.edit()
                                                    .putString(WatchStationClient.KEY_ADDRESS, at)
                                                    .putString(WatchStationClient.KEY_FINGERPRINT, fp)
                                                    .remove(WatchStationClient.KEY_TOKEN)
                                                    .remove(WatchStationClient.KEY_SESSION)
                                                    .apply();
                                            showPairCodeDialog(at, fp);
                                        }
                                    })
                            .setNegativeButton("Cancel", null)
                            .show();
                }
            } else {
                Log.w(TAG, "Rejected disallowed watch deep-link station address or pin");
            }
        }
        // Explicit ambient/quick-glance display toggle & hardware burn-in shift tick via intent
        if (ACTION_SET_AMBIENT.equals(intent.getAction()) || intent.hasExtra(EXTRA_AMBIENT_MODE)) {
            boolean nextAmbient = intent.getBooleanExtra(EXTRA_AMBIENT_MODE, false);
            boolean tick = intent.getBooleanExtra(EXTRA_AMBIENT_TICK, false);
            intent.removeExtra(EXTRA_AMBIENT_MODE);
            intent.removeExtra(EXTRA_AMBIENT_TICK);
            if (tick && nextAmbient) {
                ambientMode = true;
                WatchStateStore.setAmbientMode(this, true);
                WatchStateStore.TileGlance glance =
                        WatchStateStore.computeGlance(currentState, currentHandoff);
                ambientController.onUpdateAmbient(this, rootScroll, glance);
                applyAmbientVisuals(glance);
            } else {
                setAmbientMode(nextAmbient);
            }
        }
        String tileAction = intent.getStringExtra(EXTRA_TILE_ACTION);
        if (tileAction != null && !tileAction.trim().isEmpty()) {
            intent.removeExtra(EXTRA_TILE_ACTION);
            setAmbientMode(false);
            Log.i(TAG, "Watch tile launch action=" + tileAction.trim());
        }
        // Security: exported Activity MUST NEVER auto-relay approvals/recoveries or auto-send
        // PTT commands from incoming intents — prefill text only.
        String pttText = intent.getStringExtra(EXTRA_PTT_TEXT);
        if (pttText != null && !pttText.trim().isEmpty()) {
            intent.removeExtra(EXTRA_PTT_TEXT);
            setAmbientMode(false);
            quickInput.setText(pttText.trim());
        }
    }

    /**
     * Switches between full-color interactive Watch Station mode and low-bit OLED power-saving
     * monochrome outline ambient / quick-glance mode showing Astra's mood icon, live status pill,
     * and pending count at a glance.
     */
    public void setAmbientMode(boolean ambient) {
        this.ambientMode = ambient;
        WatchStateStore.setAmbientMode(this, ambient);
        if (ambient && recording) {
            stopRecordingInternal(false);
            if (pttButton != null) pttButton.setText(R.string.btn_ptt);
        }
        WatchStateStore.TileGlance glance =
                WatchStateStore.computeGlance(currentState, currentHandoff);
        applyAmbientVisuals(glance);
        Log.i(
                TAG,
                "Watch ambientMode="
                        + ambient
                        + " glance="
                        + glance.quickGlanceStatus
                        + " pending="
                        + glance.pendingCount);
    }

    private void applyAmbientVisuals(WatchStateStore.TileGlance glance) {
        if (rootScroll == null || faceView == null || quickGlancePill == null) return;
        WatchStateStore.TileGlance safeGlance =
                glance == null
                        ? WatchStateStore.computeGlance(currentState, currentHandoff)
                        : glance;
        WatchFaceRenderer.Expression expr = safeGlance.expression;
        faceView.setImageBitmap(WatchFaceRenderer.render(expr, 192, ambientMode));
        glanceMoodIcon.setImageBitmap(
                WatchFaceRenderer.renderQuickGlanceIcon(expr, 48, ambientMode));
        glanceStatusView.setText(safeGlance.quickGlanceStatus);
        if (safeGlance.pendingCount > 0) {
            glancePendingView.setVisibility(View.VISIBLE);
            glancePendingView.setText(
                    safeGlance.pendingCount == 1
                            ? getString(R.string.glance_pending_one)
                            : getString(R.string.glance_pending_many, safeGlance.pendingCount));
        } else {
            glancePendingView.setVisibility(View.GONE);
        }

        GradientDrawable pillBg = new GradientDrawable();
        pillBg.setCornerRadius(dp(16));
        if (ambientMode) {
            rootScroll.setBackgroundColor(WatchAmbientController.AMBIENT_BG_COLOR);
            titleView.setTextColor(WatchAmbientController.AMBIENT_FG_COLOR);
            statusView.setVisibility(View.GONE);
            interactiveContainer.setVisibility(View.GONE);
            pillBg.setColor(Color.BLACK);
            pillBg.setStroke(dp(1), 0xFFE6EBF5);
            quickGlancePill.setBackground(pillBg);
            glanceStatusView.setTextColor(0xFFE6EBF5);
            glancePendingView.setTextColor(0xFFB4B8D6);
            ambientToggleBtn.setText(R.string.btn_ambient_off);
            GradientDrawable ambBtnBg = new GradientDrawable();
            ambBtnBg.setColor(Color.BLACK);
            ambBtnBg.setCornerRadius(dp(16));
            ambBtnBg.setStroke(dp(1), 0xFF9AA3B5);
            ambientToggleBtn.setBackground(ambBtnBg);
            ambientToggleBtn.setTextColor(0xFFE6EBF5);
        } else {
            rootScroll.setBackgroundColor(getColor(R.color.watch_bg));
            titleView.setTextColor(getColor(R.color.watch_text));
            statusView.setVisibility(View.VISIBLE);
            interactiveContainer.setVisibility(View.VISIBLE);
            int stroke =
                    safeGlance.pcOnly
                            ? getColor(R.color.watch_blush)
                            : safeGlance.urgent
                                    ? getColor(R.color.watch_sun)
                                    : getColor(R.color.watch_sky);
            pillBg.setColor(getColor(R.color.watch_card));
            pillBg.setStroke(dp(1), stroke);
            quickGlancePill.setBackground(pillBg);
            glanceStatusView.setTextColor(getColor(R.color.watch_text));
            glancePendingView.setTextColor(getColor(R.color.watch_sun));
            ambientToggleBtn.setText(R.string.btn_ambient_on);
            GradientDrawable ambBtnBg = new GradientDrawable();
            ambBtnBg.setColor(getColor(R.color.watch_card));
            ambBtnBg.setCornerRadius(dp(16));
            ambientToggleBtn.setBackground(ambBtnBg);
            ambientToggleBtn.setTextColor(getColor(R.color.watch_soft));
        }
        ambientController.syncAmbientState(this, ambientMode, rootScroll, safeGlance);
    }

    private void refreshStateAsync() {
        Thread t =
                new Thread(
                        () -> {
                            WatchStationClient.CompanionState state =
                                    WatchStationClient.fetchState(this);
                            WatchPollerService.detectTransitionsAndVibrate(this, state);
                            WatchStationClient.HandoffCard handoff =
                                    state.online
                                            ? WatchStationClient.fetchPendingHandoff(this)
                                            : null;
                            WatchPollerService.detectHandoffAndVibrate(this, handoff);
                            currentState = state;
                            currentHandoff = handoff;
                            runOnUiThread(() -> renderState(state, handoff));
                        },
                        "astra-watch-refresh");
        t.setDaemon(true);
        t.start();
    }

    private void renderState(
            WatchStationClient.CompanionState state, WatchStationClient.HandoffCard handoff) {
        WatchStateStore.TileGlance glance = WatchStateStore.saveGlance(this, state, handoff);
        AstraWatchTileService.buildTilePayload(this, state, handoff);
        WatchComplicationProvider.buildComplicationSnapshot(this, state, handoff);
        applyAmbientVisuals(glance);
        statusView.setText(WatchStationClient.describeState(state));

        if (handoff != null && !handoff.id.isEmpty()) {
            handoffCard.setVisibility(View.VISIBLE);
            String label;
            if (!handoff.title.isEmpty() && !handoff.missionTitle.isEmpty()) {
                label = handoff.title + " · " + handoff.missionTitle;
            } else if (!handoff.missionTitle.isEmpty()) {
                label = handoff.missionTitle;
            } else if (!handoff.title.isEmpty()) {
                label = handoff.title;
            } else {
                label = "PC handoff ready";
            }
            handoffTitleView.setText(label);
        } else {
            handoffCard.setVisibility(View.GONE);
        }

        boolean hasRecovery =
                state.online
                        && state.pendingRecoveryCount > 0
                        && state.pendingRecovery != null
                        && state.pendingRecovery.proposalId != null
                        && !state.pendingRecovery.proposalId.isEmpty();
        recoveryCard.setVisibility(hasRecovery ? View.VISIBLE : View.GONE);
        if (hasRecovery) {
            WatchStationClient.RecoveryCard rec = state.pendingRecovery;
            recoveryHeaderView.setText(
                    getString(
                            R.string.recovery_card_header,
                            rec.stepNumber,
                            rec.recoveryAttempt,
                            rec.maxAttempts));
            String detail =
                    !rec.proposedStepTitle.isEmpty()
                            ? rec.proposedStepTitle
                            : rec.failedStepTitle;
            recoveryDetailView.setText(detail);
            recoveryDetailView.setVisibility(detail.isEmpty() ? View.GONE : View.VISIBLE);
            if (rec.pcOnly) {
                recoveryPcOnlyView.setVisibility(View.VISIBLE);
                recoveryApproveBtn.setEnabled(false);
                recoveryApproveBtn.setVisibility(View.GONE);
            } else {
                recoveryPcOnlyView.setVisibility(View.GONE);
                recoveryApproveBtn.setEnabled(true);
                recoveryApproveBtn.setVisibility(View.VISIBLE);
            }
        } else {
            recoveryPcOnlyView.setVisibility(View.GONE);
        }

        boolean hasApproval =
                state.online
                        && state.pendingApprovalsCount > 0
                        && state.approvalId != null
                        && !state.approvalId.isEmpty();
        approvalTitleView.setVisibility(hasApproval ? View.VISIBLE : View.GONE);
        approvalRow.setVisibility(hasApproval ? View.VISIBLE : View.GONE);
        if (hasApproval) {
            approvalTitleView.setText(
                    state.approvalTitle.isEmpty() ? "Pending mission approval" : state.approvalTitle);
            if (state.approvalPcOnly) {
                pcOnlyNoticeView.setVisibility(View.VISIBLE);
                approveBtn.setEnabled(false);
                approveBtn.setVisibility(View.GONE);
            } else {
                pcOnlyNoticeView.setVisibility(View.GONE);
                approveBtn.setEnabled(true);
                approveBtn.setVisibility(View.VISIBLE);
            }
        } else {
            pcOnlyNoticeView.setVisibility(View.GONE);
        }
    }

    private void claimHandoffOnWatch() {
        final WatchStationClient.HandoffCard card = currentHandoff;
        if (card == null || card.id == null || card.id.isEmpty()) return;
        WatchHaptics.vibrateTapConfirm(this);
        statusView.setText("Continuing with Astra…");
        Thread t =
                new Thread(
                        () -> {
                            WatchStationClient.HandoffClaimResult res =
                                    WatchStationClient.claimHandoff(this, card.id);
                            Log.i(
                                    TAG,
                                    "Watch handoff claim id="
                                            + card.id
                                            + " ok="
                                            + res.ok
                                            + " status="
                                            + res.httpStatus);
                            runOnUiThread(
                                    () -> {
                                        if (res.ok) {
                                            currentHandoff = null;
                                            handoffCard.setVisibility(View.GONE);
                                            WatchStateStore.TileGlance updated =
                                                    WatchStateStore.saveGlance(
                                                            this, currentState, null);
                                            applyAmbientVisuals(updated);
                                            WatchHaptics.vibrateMissionComplete(this);
                                            String heading =
                                                    res.missionTitle.isEmpty()
                                                            ? "Continued on Watch"
                                                            : ("Mission: " + res.missionTitle);
                                            statusView.setText(heading);
                                            replyView.setText(
                                                    res.summary.isEmpty()
                                                            ? "Handoff active."
                                                            : ("Astra: " + res.summary));
                                        } else {
                                            replyView.setText("Handoff: " + res.error);
                                        }
                                    });
                        },
                        "astra-watch-handoff-claim");
        t.setDaemon(true);
        t.start();
    }

    private void openHandoffOnPhone() {
        WatchStationClient.HandoffCard card = currentHandoff;
        if (card == null || card.id == null || card.id.isEmpty()) return;
        WatchHaptics.vibrateTapConfirm(this);
        WearPhoneRelayClient.RelayAttempt attempt =
                WearPhoneRelayClient.openHandoffOnPhone(this, card.id);
        if (attempt.ok) {
            statusView.setText(attempt.detail);
        } else {
            replyView.setText(attempt.detail);
        }
    }

    private void submitRecoveryDecision(final boolean allow) {
        final WatchStationClient.CompanionState snap = currentState;
        final WatchStationClient.RecoveryCard rec = snap.pendingRecovery;
        if (rec == null || rec.proposalId == null || rec.proposalId.isEmpty()) return;
        if (allow && rec.pcOnly) {
            recoveryPcOnlyView.setVisibility(View.VISIBLE);
            recoveryApproveBtn.setEnabled(false);
            recoveryApproveBtn.setVisibility(View.GONE);
            replyView.setText(R.string.status_pc_only);
            return;
        }
        WatchHaptics.vibrateTapConfirm(this);
        statusView.setText(allow ? "Approving step…" : "Denying step…");
        Thread t =
                new Thread(
                        () -> {
                            WatchStationClient.ApprovalResult direct =
                                    WatchStationClient.respondRecovery(this, rec.proposalId, allow);
                            if (!direct.ok
                                    && WatchStationClient.shouldFallbackToPhoneRelay(
                                            direct.httpStatus)
                                    && !(allow && rec.pcOnly)) {
                                WearPhoneRelayClient.RelayAttempt relay =
                                        WearPhoneRelayClient.relayRecoveryDecision(
                                                this, rec.proposalId, allow, rec.pcOnly);
                                if (relay.ok) {
                                    direct =
                                            new WatchStationClient.ApprovalResult(
                                                    true, 200, relay.detail, "");
                                } else if ("pc-only-approval".equals(relay.errorCode)) {
                                    direct =
                                            new WatchStationClient.ApprovalResult(
                                                    false, 403, relay.detail, relay.errorCode);
                                }
                            }
                            final WatchStationClient.ApprovalResult res = direct;
                            Log.i(
                                    TAG,
                                    "Watch recovery id="
                                            + rec.proposalId
                                            + " allow="
                                            + allow
                                            + " ok="
                                            + res.ok
                                            + " status="
                                            + res.httpStatus
                                            + " code="
                                            + res.errorCode);
                            runOnUiThread(
                                    () -> {
                                        if ("pc-only-approval".equals(res.errorCode)) {
                                            recoveryPcOnlyView.setVisibility(View.VISIBLE);
                                            recoveryApproveBtn.setEnabled(false);
                                            recoveryApproveBtn.setVisibility(View.GONE);
                                            replyView.setText(R.string.status_pc_only);
                                        } else {
                                            replyView.setText(
                                                    res.ok
                                                            ? ("Revised step " + res.detail)
                                                            : ("Recovery error: " + res.detail));
                                        }
                                        refreshStateAsync();
                                    });
                        },
                        "astra-watch-recovery");
        t.setDaemon(true);
        t.start();
    }

    private void submitApproval(final boolean allow) {
        final WatchStationClient.CompanionState snap = currentState;
        final String approvalId = snap.approvalId;
        if (approvalId == null || approvalId.isEmpty()) return;
        if (allow && snap.approvalPcOnly) {
            pcOnlyNoticeView.setVisibility(View.VISIBLE);
            replyView.setText(R.string.status_pc_only);
            return;
        }
        WatchHaptics.vibrateTapConfirm(this);
        statusView.setText(allow ? "Approving…" : "Denying…");
        Thread t =
                new Thread(
                        () -> {
                            WatchStationClient.ApprovalResult direct =
                                    WatchStationClient.respondApproval(this, approvalId, allow);
                            if (!direct.ok
                                    && WatchStationClient.shouldFallbackToPhoneRelay(
                                            direct.httpStatus)
                                    && !(allow && snap.approvalPcOnly)) {
                                WearPhoneRelayClient.RelayAttempt relay =
                                        WearPhoneRelayClient.relayApproval(
                                                this, approvalId, allow, snap.approvalPcOnly);
                                if (relay.ok) {
                                    direct =
                                            new WatchStationClient.ApprovalResult(
                                                    true, 200, relay.detail, "");
                                } else if ("pc-only-approval".equals(relay.errorCode)) {
                                    direct =
                                            new WatchStationClient.ApprovalResult(
                                                    false, 403, relay.detail, relay.errorCode);
                                }
                            }
                            final WatchStationClient.ApprovalResult res = direct;
                            Log.i(
                                    TAG,
                                    "Watch approval id="
                                            + approvalId
                                            + " allow="
                                            + allow
                                            + " ok="
                                            + res.ok
                                            + " status="
                                            + res.httpStatus
                                            + " code="
                                            + res.errorCode);
                            runOnUiThread(
                                    () -> {
                                        if ("pc-only-approval".equals(res.errorCode)) {
                                            pcOnlyNoticeView.setVisibility(View.VISIBLE);
                                            approveBtn.setEnabled(false);
                                            approveBtn.setVisibility(View.GONE);
                                            replyView.setText(R.string.status_pc_only);
                                        } else {
                                            replyView.setText(
                                                    res.ok
                                                            ? ("Approval " + res.detail)
                                                            : ("Approval error: " + res.detail));
                                        }
                                        refreshStateAsync();
                                    });
                        },
                        "astra-watch-approve");
        t.setDaemon(true);
        t.start();
    }

    private void sendTextPttAsync(final String prompt) {
        WatchHaptics.vibrateTapConfirm(this);
        statusView.setText("Asking Astra…");
        Thread t =
                new Thread(
                        () -> {
                            WatchStationClient.PttResult direct =
                                    WatchStationClient.sendPushToTalkText(this, prompt);
                            if (!direct.ok
                                    && WatchStationClient.shouldFallbackToPhoneRelay(
                                            direct.httpStatus)) {
                                WearPhoneRelayClient.RelayAttempt relay =
                                        WearPhoneRelayClient.relayPttText(this, prompt);
                                if (relay.ok) {
                                    direct =
                                            new WatchStationClient.PttResult(
                                                    true, 200, prompt, relay.detail, "happy", null);
                                }
                            }
                            final WatchStationClient.PttResult res = direct;
                            Log.i(
                                    TAG,
                                    "Watch PTT text ok="
                                            + res.ok
                                            + " status="
                                            + res.httpStatus
                                            + " replyLen="
                                            + (res.reply == null ? 0 : res.reply.length()));
                            runOnUiThread(
                                    () -> {
                                        if (res.ok) {
                                            WatchHaptics.vibrateMissionComplete(this);
                                            faceView.setImageBitmap(
                                                    WatchFaceRenderer.render(
                                                            WatchFaceRenderer.Expression.HAPPY_CALM,
                                                            192,
                                                            ambientMode));
                                            replyView.setText(
                                                    "Astra: "
                                                            + (res.reply.isEmpty()
                                                                    ? "Heard you!"
                                                                    : res.reply));
                                            statusView.setText("Replied (" + res.mood + ")");
                                        } else {
                                            faceView.setImageBitmap(
                                                    WatchFaceRenderer.render(
                                                            WatchFaceRenderer.Expression.OFFLINE,
                                                            192,
                                                            ambientMode));
                                            replyView.setText("PTT error: " + res.error);
                                            statusView.setText("Offline");
                                        }
                                    });
                        },
                        "astra-watch-ptt-text");
        t.setDaemon(true);
        t.start();
    }

    private void toggleVoicePtt() {
        if (recording) {
            byte[] wav = stopRecordingInternal(true);
            pttButton.setText(R.string.btn_ptt);
            if (wav == null) {
                replyView.setText("Hold a little longer to speak.");
                return;
            }
            statusView.setText("Sending voice…");
            Thread t =
                    new Thread(
                            () -> {
                                WatchStationClient.PttResult res =
                                        WatchStationClient.sendPushToTalkAudio(this, wav);
                                Log.i(
                                        TAG,
                                        "Watch PTT audio ok="
                                                + res.ok
                                                + " status="
                                                + res.httpStatus);
                                runOnUiThread(
                                        () -> {
                                            if (res.ok) {
                                                WatchHaptics.vibrateMissionComplete(this);
                                                replyView.setText(
                                                        "Astra: "
                                                                + (res.reply.isEmpty()
                                                                        ? "Heard you!"
                                                                        : res.reply));
                                                statusView.setText("Replied");
                                            } else {
                                                replyView.setText("Voice PTT error: " + res.error);
                                            }
                                        });
                            },
                            "astra-watch-ptt-audio");
            t.setDaemon(true);
            t.start();
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            return;
        }
        startRecordingInternal();
    }

    private void startRecordingInternal() {
        int minBuf =
                AudioRecord.getMinBufferSize(
                        VOICE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        int bufSize = Math.max(minBuf > 0 ? minBuf * 2 : 6400, 6400);
        try {
            AudioRecord rec =
                    new AudioRecord.Builder()
                            .setAudioSource(MediaRecorder.AudioSource.MIC)
                            .setAudioFormat(
                                    new AudioFormat.Builder()
                                            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                                            .setSampleRate(VOICE_RATE)
                                            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                                            .build())
                            .setBufferSizeInBytes(bufSize)
                            .build();
            if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
                rec.release();
                replyView.setText("Watch mic unavailable; use text PTT.");
                return;
            }
            ByteArrayOutputStream pcm = new ByteArrayOutputStream(16_000);
            audioRecord = rec;
            pcmBuffer = pcm;
            recording = true;
            rec.startRecording();
            WatchHaptics.vibrateTapConfirm(this);
            pttButton.setText(R.string.btn_ptt_stop);
            statusView.setText("Listening…");
            Thread t =
                    new Thread(
                            () -> {
                                byte[] chunk = new byte[2048];
                                while (recording) {
                                    int n = rec.read(chunk, 0, chunk.length);
                                    if (n > 0) {
                                        if (pcm.size() + n > MAX_PCM_BYTES) break;
                                        pcm.write(chunk, 0, n);
                                    } else if (n < 0) {
                                        break;
                                    }
                                }
                            },
                            "astra-watch-mic");
            recordThread = t;
            t.start();
        } catch (Exception err) {
            stopRecordingInternal(false);
            replyView.setText("Mic error: " + err.getMessage());
        }
    }

    private byte[] stopRecordingInternal(boolean buildWav) {
        recording = false;
        AudioRecord rec = audioRecord;
        Thread t = recordThread;
        ByteArrayOutputStream pcm = pcmBuffer;
        audioRecord = null;
        recordThread = null;
        pcmBuffer = null;
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) rec.stop();
            } catch (IllegalStateException ignored) {
                // already stopped
            }
            rec.release();
        }
        if (t != null) {
            try {
                t.join(400L);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        if (!buildWav || pcm == null || pcm.size() < 1600) return null;
        return wrapWav(pcm.toByteArray());
    }

    private static byte[] wrapWav(byte[] pcm) {
        int len = pcm.length;
        byte[] out = new byte[44 + len];
        out[0] = 'R';
        out[1] = 'I';
        out[2] = 'F';
        out[3] = 'F';
        leInt(out, 4, 36 + len);
        out[8] = 'W';
        out[9] = 'A';
        out[10] = 'V';
        out[11] = 'E';
        out[12] = 'f';
        out[13] = 'm';
        out[14] = 't';
        out[15] = ' ';
        leInt(out, 16, 16);
        leShort(out, 20, 1);
        leShort(out, 22, 1);
        leInt(out, 24, VOICE_RATE);
        leInt(out, 28, VOICE_RATE * 2);
        leShort(out, 32, 2);
        leShort(out, 34, 16);
        out[36] = 'd';
        out[37] = 'a';
        out[38] = 't';
        out[39] = 'a';
        leInt(out, 40, len);
        System.arraycopy(pcm, 0, out, 44, len);
        return out;
    }

    private static void leInt(byte[] b, int o, int v) {
        b[o] = (byte) (v & 0xFF);
        b[o + 1] = (byte) ((v >>> 8) & 0xFF);
        b[o + 2] = (byte) ((v >>> 16) & 0xFF);
        b[o + 3] = (byte) ((v >>> 24) & 0xFF);
    }

    private static void leShort(byte[] b, int o, int v) {
        b[o] = (byte) (v & 0xFF);
        b[o + 1] = (byte) ((v >>> 8) & 0xFF);
    }

    private Button pillButton(String label, int fillColor, int textColor) {
        Button b = new Button(this);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        b.setTypeface(Typeface.DEFAULT_BOLD);
        b.setTextColor(textColor);
        GradientDrawable bg = new GradientDrawable();
        bg.setColor(fillColor);
        bg.setCornerRadius(dp(18));
        b.setBackground(bg);
        b.setMinHeight(dp(38));
        b.setMinimumHeight(dp(38));
        b.setPadding(dp(10), dp(6), dp(10), dp(6));
        return b;
    }

    private int dp(float v) {
        return Math.round(
                TypedValue.applyDimension(
                        TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }
}
