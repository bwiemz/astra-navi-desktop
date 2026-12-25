package app.astranavi.watch;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.text.Editable;
import android.text.InputType;
import android.text.Layout;
import android.text.TextWatcher;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextClock;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import app.astranavi.core.QuestionFacts;
import app.astranavi.core.QuestionFacts.Tone;

/**
 * The watch: one thing on a page. Her page comes first and has one large button to talk to her, or
 * to be allowed to (see {@link WatchTalk}).
 * When something waits for an answer, its own page comes before hers: the whole of what would run,
 * then the answers.
 */
public final class WatchMainActivity extends Activity {
    private static final String TAG = "AstraWatchUi";
    static final String EXTRA_PTT_TEXT = "app.astranavi.watch.PTT_TEXT";
    static final String EXTRA_TILE_ACTION = "app.astranavi.watch.TILE_ACTION";
    static final String EXTRA_AMBIENT_MODE = "app.astranavi.watch.AMBIENT_MODE";
    static final String ACTION_SET_AMBIENT = "app.astranavi.watch.SET_AMBIENT";
    private static final int REQ_RECORD_AUDIO = 201;
    /** A finger that was already on its way when the question came up must not answer it. */
    private static final long SETTLE_MS = 800L;
    /** Her last answer is still there after a glance away, not an hour later. */
    private static final long FORGET_MS = 60_000L;
    /** How often the watch asks whether its code has been typed on the phone. */
    private static final long CODE_LOOK_MS = 2_000L;

    enum Page {
        HOME,
        QUESTION,
        GO_ON,
        MORE,
        WRITE,
        CODE,
        PAIR,
        TIME_ONLY
    }

    private enum Talk {
        IDLE,
        LISTENING,
        SENDING
    }

    private final WatchVoice voice = new WatchVoice();
    private final WatchPairing pairing = new WatchPairing(this);
    private final WatchAmbientController ambientController = new WatchAmbientController();
    private FrameLayout frame;
    private ScrollView scroll;
    private WatchRing ring;
    private Page page;
    private Runnable goBack;
    private OnBackInvokedCallback backCallback;

    private WatchStationClient.CompanionState currentState =
            WatchStationClient.CompanionState.offline();
    private WatchStationClient.HandoffCard currentHandoff;
    private boolean asked;
    private Talk talk = Talk.IDLE;
    /** What she said last, or how something ended. Her own line stands there otherwise. */
    private String said;
    /** Written and not sent yet: it stays when sending fails or another page opens. */
    private String draft = "";
    /** The draft as it was sent last without an answer: sent once more, it is the same message. */
    private String outgoing = "";
    private String outgoingId;
    private long lastSeen;

    private ImageView homeFace;
    private TextView homeLine;
    private TextView homeSteps;
    private Button homeTalk;
    private Button homeWrite;
    private Button homeQuestion;
    private Button homeGoOn;

    private WatchQuestion question;
    private WatchQuestion postponed;
    private String postponedHandoff = "";
    private long shownAt;
    private long readAt;
    /** The last thing to read above the answers. */
    private View questionEnd;

    /** Until when the code on the page is good, and the next look whether it was typed. */
    private long codeUntil;
    private final Runnable codeLook = this::lookWhetherAllowed;
    private boolean started;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        SharedPreferences watchPrefs = WatchStationClient.prefs(this);
        // Keys of an older version move into the watch's key store on the first read.
        WatchTokenVault.getToken(watchPrefs, WatchStationClient.KEY_TOKEN);
        WatchTokenVault.getToken(watchPrefs, WatchStationClient.KEY_SESSION);
        // Her answers are shown and not kept.
        watchPrefs.edit().remove("last_ptt_reply").apply();
        frame = new FrameLayout(this);
        frame.setBackgroundColor(getColor(R.color.watch_bg));
        scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setFilterTouchesWhenObscured(true);
        scroll.setVerticalScrollBarEnabled(false);
        // Holds the focus so that the watch's crown scrolls the page.
        scroll.setFocusableInTouchMode(true);
        scroll.setOnScrollChangeListener((view, x, y, oldX, oldY) -> noteHowFarRead());
        frame.addView(scroll, everywhere());
        ring = new WatchRing(this);
        frame.addView(ring, everywhere());
        setContentView(frame);
        showHome();
        handleIntent(getIntent());
        WatchPollerService.schedule(this);
    }

    @Override
    protected void onStart() {
        super.onStart();
        started = true;
        if (SystemClock.elapsedRealtime() - lastSeen > FORGET_MS) {
            said = null;
            if (page == Page.HOME) updateHome();
        }
        refreshStateAsync();
        if (page == Page.CODE && codeUntil > 0L) lookWhetherAllowed();
        else mindTheWrist();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIntent(intent);
        refreshStateAsync();
    }

    @Override
    protected void onStop() {
        // Nobody is recorded while the page cannot be seen.
        if (talk == Talk.LISTENING) {
            talkIs(Talk.IDLE);
            updateHome();
        }
        started = false;
        scroll.removeCallbacks(codeLook);
        lastSeen = SystemClock.elapsedRealtime();
        super.onStop();
    }

    private static FrameLayout.LayoutParams everywhere() {
        return new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    }

    // ------------------------------------------------------------------------------- pages

    /**
     * An empty page. On a round watch the first and the last line stay clear of the narrow ends.
     *
     * @param back where Back leads, or null to leave the app
     */
    LinearLayout open(Page next, Runnable back) {
        // Only her page has the button that ends a recording, so none goes on under another page.
        if (next != Page.HOME && talk == Talk.LISTENING) talkIs(Talk.IDLE);
        EditText writing = findViewById(R.id.watch_message);
        if (writing != null) draft = writing.getText().toString();
        // Given up. The same words written later are another message.
        if (!draft.trim().equals(outgoing)) outgoing = "";
        ambientController.rest(frame);
        page = next;
        questionEnd = null;
        codeUntil = 0L;
        scroll.removeCallbacks(codeLook);
        // The code is typed on another device, which takes longer than a watch stays lit.
        scroll.setKeepScreenOn(next == Page.CODE);
        boolean round = getResources().getConfiguration().isScreenRound();
        int wide = getResources().getDisplayMetrics().widthPixels;
        int side = Math.round(wide * (round ? 0.09f : 0.07f));
        int above = Math.round(wide * (round ? next == Page.HOME ? 0.075f : 0.145f : 0.07f));
        int below = Math.round(wide * (round ? 0.23f : 0.08f));
        LinearLayout column = WatchUi.column(this);
        column.setPadding(side, above, side, below);
        scroll.setOnClickListener(null);
        scroll.setClickable(false);
        scroll.setContentDescription(null);
        scroll.removeAllViews();
        scroll.addView(column);
        scroll.scrollTo(0, 0);
        scroll.requestFocus();
        setBack(back);
        return column;
    }

    private void setBack(Runnable back) {
        goBack = back;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        if (back != null && backCallback == null) {
            backCallback = () -> goBack.run();
            getOnBackInvokedDispatcher()
                    .registerOnBackInvokedCallback(
                            OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        } else if (back == null && backCallback != null) {
            getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
            backCallback = null;
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (goBack != null) goBack.run();
        else super.onBackPressed();
    }

    Page page() {
        return page;
    }

    /** Back to her page with one line about how it went. */
    void tellOnHome(String words) {
        said = words;
        showHome();
    }

    void showHome() {
        LinearLayout col = open(Page.HOME, null);
        homeFace = new ImageView(this);
        homeFace.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        col.addView(homeFace, new LinearLayout.LayoutParams(0, 0));
        homeLine = WatchUi.live(WatchUi.title(this, ""));
        if (!largeText()) homeLine.setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE);
        WatchUi.add(col, homeLine, 3f);
        homeSteps = WatchUi.small(this, "");
        WatchUi.add(col, homeSteps, 2f);
        homeTalk = WatchUi.button(this, R.string.talk, WatchUi.Level.FILLED, v -> pressTalk());
        WatchUi.add(col, homeTalk, 6f);
        homeQuestion =
                WatchUi.button(
                        this,
                        R.string.status_needs_ok,
                        WatchUi.Level.QUIET,
                        v -> {
                            WatchQuestion now = WatchQuestion.first(currentState);
                            if (now != null) showQuestion(now);
                        });
        homeQuestion.setTextColor(getColor(R.color.watch_sun));
        WatchUi.add(col, homeQuestion, 6f);
        homeGoOn =
                WatchUi.button(this, R.string.go_on, WatchUi.Level.QUIET, v -> showHandoff());
        WatchUi.add(col, homeGoOn, 6f);
        homeWrite =
                WatchUi.button(this, R.string.write, WatchUi.Level.QUIET, v -> showWrite(""));
        WatchUi.add(col, homeWrite, 6f);
        WatchUi.add(
                col,
                WatchUi.button(this, R.string.more, WatchUi.Level.TEXT, v -> showMore()),
                2f);
        updateHome();
    }

    private void updateHome() {
        boolean paired = WatchStationClient.isPaired(this);
        WatchStateStore.TileGlance glance =
                asked
                        ? WatchStateStore.computeGlance(currentState, currentHandoff)
                        : WatchStateStore.readCachedGlance(this);
        boolean waiting = asked && paired && WatchQuestion.first(currentState) != null;
        boolean mayTalk = paired && WatchTalk.allowed(this);
        // Said before anybody speaks, and not after.
        boolean first = said == null && talk == Talk.IDLE && paired && !mayTalk;
        String line;
        if (talk == Talk.LISTENING) line = getString(R.string.talk_listening);
        else if (talk == Talk.SENDING) line = getString(R.string.talk_sending);
        else if (said != null) line = said;
        else if (!paired) line = getString(R.string.status_unpaired);
        else if (!asked) line = getString(R.string.looking);
        else if (first && currentState.online) {
            line = getString(currentState.knowsTalk ? R.string.allow_first : R.string.allow_old_pc);
        } else line = glance.words(this);
        if (!line.contentEquals(homeLine.getText())) homeLine.setText(line);
        boolean speech = talk == Talk.IDLE && (said != null || first && asked && currentState.online);
        homeLine.setTypeface(Typeface.create(Typeface.SANS_SERIF, speech ? 400 : 600, false));
        boolean own = said == null && talk == Talk.IDLE && asked && mayTalk;
        boolean steps = own && !glance.mission.isEmpty() && currentState.missionTotalSteps > 0;
        homeSteps.setVisibility(steps ? View.VISIBLE : View.GONE);
        if (steps) {
            homeSteps.setText(
                    getString(
                            R.string.steps_done,
                            String.valueOf(currentState.missionDoneSteps),
                            String.valueOf(currentState.missionTotalSteps)));
        }
        homeFace.setImageBitmap(
                WatchFaceRenderer.render(this, glance.expression, WatchUi.dp(this, 56)));
        // With large text, and for what has to be done first, the words and the button need the
        // room more than her face does.
        int face = WatchUi.dp(this, largeText() || paired && asked && !mayTalk ? 32 : 56);
        ViewGroup.LayoutParams size = homeFace.getLayoutParams();
        if (size.width != face) {
            size.width = face;
            size.height = face;
            homeFace.setLayoutParams(size);
        }
        homeTalk.setText(mainButton(paired, mayTalk));
        homeTalk.setEnabled(talk != Talk.SENDING);
        homeWrite.setVisibility(mayTalk ? View.VISIBLE : View.GONE);
        homeQuestion.setVisibility(waiting ? View.VISIBLE : View.GONE);
        homeGoOn.setVisibility(paired && currentHandoff != null ? View.VISIBLE : View.GONE);
        ring.show(
                talk == Talk.LISTENING
                        ? WatchRing.Form.DOUBLE
                        : talk == Talk.SENDING || (paired && !asked)
                                ? WatchRing.Form.OPEN
                                : waiting
                                        ? WatchRing.Form.ASKING
                                        : !paired || !currentState.online
                                                ? WatchRing.Form.DASHED
                                                : WatchRing.Form.WHOLE,
                false);
    }

    private boolean largeText() {
        return getResources().getConfiguration().fontScale > 1.3f;
    }

    /** The one main button: what has to be done before talking comes first. */
    private int mainButton(boolean paired, boolean mayTalk) {
        if (!paired) return R.string.pair;
        if (talk == Talk.LISTENING) return R.string.talk_done;
        if (mayTalk) return R.string.talk;
        boolean canAsk = !asked || currentState.online && currentState.knowsTalk;
        return canAsk ? R.string.allow_show_code : R.string.refresh;
    }

    private void lookAgain() {
        said = null;
        asked = false;
        showHome();
        refreshStateAsync();
    }

    private void showMore() {
        LinearLayout col = open(Page.MORE, this::showHome);
        WatchUi.add(col, WatchUi.title(this, getString(R.string.more)), 0f);
        WatchUi.add(
                col,
                WatchUi.button(
                        this, R.string.refresh, WatchUi.Level.QUIET, v -> lookAgain()),
                8f);
        WatchUi.add(
                col,
                WatchUi.button(
                        this, R.string.only_time, WatchUi.Level.QUIET, v -> setAmbientMode(true)),
                6f);
        WatchUi.add(
                col,
                WatchUi.button(
                        this,
                        R.string.pair,
                        WatchUi.Level.QUIET,
                        v -> pairing.showManualPairPage(null)),
                6f);
        WatchUi.add(
                col, WatchUi.button(this, R.string.back, WatchUi.Level.TEXT, v -> showHome()), 2f);
    }

    /** @param more words from outside; they go behind what is written already */
    private void showWrite(String more) {
        LinearLayout col = open(Page.WRITE, this::showHome);
        if (draft.trim().isEmpty()) draft = more;
        else if (!draft.contains(more)) draft = draft + "\n" + more;
        WatchUi.add(col, WatchUi.title(this, getString(R.string.write)), 0f);
        EditText input = WatchUi.field(this, col, R.string.write_label, R.id.watch_message);
        input.setInputType(
                InputType.TYPE_CLASS_TEXT
                        | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                        | InputType.TYPE_TEXT_FLAG_AUTO_CORRECT
                        | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
        input.setSingleLine(false);
        input.setMaxLines(5);
        input.setText(draft);
        WatchUi.add(
                col,
                WatchUi.button(
                        this,
                        R.string.write_send,
                        WatchUi.Level.FILLED,
                        v -> {
                            String words = input.getText().toString().trim();
                            if (!words.isEmpty()) sendTextPttAsync(words);
                        }),
                8f);
        WatchUi.add(
                col, WatchUi.button(this, R.string.back, WatchUi.Level.TEXT, v -> showHome()), 2f);
    }

    // -------------------------------------------------------------------- what opens the app

    private void handleIntent(Intent intent) {
        if (intent == null) return;
        Uri data = intent.getData();
        if (data != null) {
            intent.setData(null);
            pairing.openLink(data);
        }
        if (ACTION_SET_AMBIENT.equals(intent.getAction()) || intent.hasExtra(EXTRA_AMBIENT_MODE)) {
            boolean ambient = intent.getBooleanExtra(EXTRA_AMBIENT_MODE, false);
            intent.setAction(null);
            intent.removeExtra(EXTRA_AMBIENT_MODE);
            setAmbientMode(ambient);
        }
        if (intent.hasExtra(EXTRA_TILE_ACTION)) {
            intent.removeExtra(EXTRA_TILE_ACTION);
            // Whoever comes from the tile wants to see what waits, also when it was put off.
            postponed = null;
            postponedHandoff = "";
            setAmbientMode(false);
        }
        // Any app can start this page: words that come with it are shown, never sent.
        String text = intent.getStringExtra(EXTRA_PTT_TEXT);
        if (text != null && !text.trim().isEmpty()) {
            intent.removeExtra(EXTRA_PTT_TEXT);
            showWrite(text.trim());
        }
    }

    /** Only the time and the outline of her ring on black: very little of the display is lit. */
    public void setAmbientMode(boolean ambient) {
        if (!ambient) {
            if (page == Page.TIME_ONLY) showHome();
            return;
        }
        LinearLayout col = open(Page.TIME_ONLY, this::showHome);
        col.setGravity(Gravity.CENTER);
        TextClock clock = new TextClock(this);
        clock.setFormat12Hour("h:mm");
        clock.setSingleLine(true);
        // In dp: it has to fit the ring at every text size, and it is large already.
        clock.setTextSize(TypedValue.COMPLEX_UNIT_DIP, 52f);
        clock.setTypeface(Typeface.create(Typeface.SANS_SERIF, 200, false));
        clock.setTextColor(getColor(R.color.watch_soft));
        clock.setGravity(Gravity.CENTER_HORIZONTAL);
        clock.addTextChangedListener(
                new TextWatcher() {
                    @Override
                    public void beforeTextChanged(CharSequence s, int start, int count, int after) {}

                    @Override
                    public void onTextChanged(CharSequence s, int start, int before, int count) {}

                    @Override
                    public void afterTextChanged(Editable s) {
                        if (page == Page.TIME_ONLY) ambientController.move(frame);
                    }
                });
        col.addView(clock);
        scroll.setContentDescription(getString(R.string.only_time_tap));
        scroll.setOnClickListener(v -> setAmbientMode(false));
        ring.show(ring.form() == WatchRing.Form.OPEN ? WatchRing.Form.WHOLE : ring.form(), true);
    }

    // ---------------------------------------------------------------------- what the PC says

    void refreshStateAsync() {
        if (!WatchStationClient.isPaired(this)) {
            if (page == Page.HOME) updateHome();
            return;
        }
        inBackground(
                "astra-watch-refresh",
                () -> {
                    // A yes that came after the code had left the display.
                    if (WatchTalk.asking(this)) WatchTalk.collect(this);
                    WatchStationClient.CompanionState state = WatchStationClient.fetchState(this);
                    WatchPollerService.detectTransitionsAndVibrate(this, state);
                    WatchStationClient.HandoffCard handoff =
                            state.online ? WatchStationClient.fetchPendingHandoff(this) : null;
                    WatchPollerService.detectHandoffAndVibrate(this, handoff);
                    runOnUiThread(() -> renderState(state, handoff));
                });
    }

    private void renderState(
            WatchStationClient.CompanionState state, WatchStationClient.HandoffCard handoff) {
        WatchStateStore.saveGlance(this, state, handoff);
        currentState = state;
        currentHandoff = handoff;
        asked = true;
        // Not allowed any more: nothing goes on being recorded that could not be sent.
        if (talk == Talk.LISTENING && !WatchTalk.allowed(this)) talkIs(Talk.IDLE);
        WatchQuestion waiting = WatchQuestion.first(state);
        if (page == Page.QUESTION) {
            if (question.sameAs(waiting) || question.pcOnly && question.sameIdAs(waiting)) return;
            if (waiting != null) showQuestion(waiting);
            else tellOnHome(getString(state.online ? R.string.ask_answered : R.string.status_away));
        } else if (page == Page.GO_ON) {
            if (handoff == null) tellOnHome(getString(R.string.go_on_gone));
        } else if (page == Page.HOME && talk == Talk.IDLE) {
            if (waiting != null && !waiting.sameAs(postponed)) showQuestion(waiting);
            else if (handoff != null && !handoff.id.equals(postponedHandoff) && said == null) {
                showHandoff();
            } else updateHome();
        }
    }

    private void inBackground(String name, Runnable work) {
        Thread t = new Thread(work, name);
        t.setDaemon(true);
        t.start();
    }

    // ----------------------------------------------------------------------------- a question

    private void showQuestion(WatchQuestion next) {
        question = next;
        said = null;
        shownAt = SystemClock.uptimeMillis();
        readAt = 0L;
        LinearLayout col = open(Page.QUESTION, this::putOff);
        ring.show(WatchRing.Form.ASKING, false);
        int kind = next.secondTry ? R.string.recovery_card_header : R.string.status_needs_ok;
        WatchUi.add(col, WatchUi.kind(this, getString(kind)), 0f);
        WatchUi.add(
                col,
                WatchUi.title(
                        this, next.title.isEmpty() ? getString(R.string.ask_plain) : next.title),
                4f);
        if (next.secondTry) {
            WatchUi.add(
                    col,
                    WatchUi.small(
                            this,
                            getString(
                                    R.string.recovery_step,
                                    next.step,
                                    next.attempt,
                                    next.attempts)),
                    4f);
        }
        FactWords words = new FactWords(this);
        if (next.facts != null) addFacts(col, next, words);
        else if (!next.command.isEmpty()) {
            WatchUi.add(col, WatchUi.small(this, getString(R.string.fact_none)), 6f);
        }
        boolean fits = true;
        if (!next.command.isEmpty()) {
            boolean change = next.facts != null && next.facts.isChange;
            int what = change ? R.string.ask_changes : R.string.ask_runs;
            WatchUi.add(col, WatchUi.small(this, getString(what)), 8f);
            TextView command = WatchUi.command(this, next.command);
            fits = onTwoPages(command, col);
            WatchUi.add(col, command, 4f);
        }
        if (next.facts != null) {
            for (String warning : next.facts.warnings(words)) {
                WatchUi.add(col, WatchUi.fact(this, next.shown(warning), Tone.CARE), 6f);
            }
        }
        if (!next.where.isEmpty()) {
            WatchUi.add(
                    col, WatchUi.small(this, getString(R.string.ask_where, next.where)), 6f);
        }
        String why = next.why;
        if (next.facts != null && !next.facts.reasons().isEmpty()) {
            why = String.join("\n", next.facts.reasons());
        }
        if (!why.isEmpty()) {
            WatchUi.add(
                    col,
                    WatchUi.small(this, getString(R.string.ask_why, next.shown(why))),
                    4f);
        }
        if (next.facts != null && !next.facts.herWords.isEmpty()) {
            String says = getString(R.string.ask_says, next.shown(next.facts.herWords));
            WatchUi.add(col, WatchUi.small(this, says), 4f);
        }
        questionEnd = next.command.isEmpty() ? null : col.getChildAt(col.getChildCount() - 1);
        if (next.mayAnswer() && fits) {
            // The answers exist only for a question that may be answered here.
            WatchUi.add(
                    col,
                    WatchUi.button(
                            this, R.string.ask_refuse, WatchUi.Level.QUIET, v -> answer(false)),
                    10f);
            WatchUi.add(
                    col,
                    WatchUi.button(
                            this,
                            R.string.ask_allow,
                            next.facts != null && next.facts.undoTone == Tone.FINAL
                                    ? WatchUi.Level.FINAL
                                    : WatchUi.Level.FILLED,
                            v -> answer(true)),
                    6f);
        } else {
            int where = next.pcOnly ? R.string.ask_on_pc : R.string.ask_on_phone;
            String reason =
                    getString(next.pcOnly ? R.string.ask_on_pc_why : R.string.ask_on_phone_why);
            if (next.pcOnly && next.facts != null) {
                String told = next.facts.pcOnlyReason(words);
                if (!told.isEmpty()) reason = next.shown(told);
            }
            WatchUi.add(col, WatchUi.title(this, getString(where)), 12f);
            WatchUi.add(col, WatchUi.small(this, reason), 4f);
        }
        WatchUi.add(
                col, WatchUi.button(this, R.string.later, WatchUi.Level.TEXT, v -> putOff()), 2f);
        scroll.post(this::noteHowFarRead);
    }

    /** What the PC has checked, in the order every screen shows it. */
    private void addFacts(LinearLayout col, WatchQuestion next, FactWords words) {
        QuestionFacts facts = next.facts;
        addFact(col, R.string.fact_touches, next.shown(facts.touches(words)), Tone.PLAIN);
        addFact(col, R.string.fact_undo, next.shown(facts.undo(words)), facts.undoTone);
        addFact(col, R.string.fact_sent, next.shown(facts.sent(words)), facts.sentTone);
    }

    private void addFact(LinearLayout col, int label, String text, Tone tone) {
        WatchUi.add(col, WatchUi.small(this, getString(label)), 8f);
        WatchUi.add(col, WatchUi.fact(this, text, tone), 1f);
    }

    private boolean onTwoPages(TextView command, LinearLayout col) {
        int width =
                getResources().getDisplayMetrics().widthPixels
                        - col.getPaddingLeft()
                        - col.getPaddingRight();
        command.measure(
                View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
        return command.getMeasuredHeight() <= 2 * getResources().getDisplayMetrics().heightPixels;
    }

    private void noteHowFarRead() {
        if (page != Page.QUESTION || questionEnd == null || readAt != 0L) return;
        int end = questionEnd.getBottom();
        if (end > 0 && end <= scroll.getScrollY() + scroll.getHeight()) {
            readAt = SystemClock.uptimeMillis();
        }
    }

    private void putOff() {
        postponed = question;
        showHome();
    }

    private void answer(boolean allow) {
        WatchQuestion now = question;
        noteHowFarRead();
        long time = SystemClock.uptimeMillis();
        if (time - shownAt < SETTLE_MS) return;
        if (allow && (!now.mayAnswer() || readAt == 0L || time - readAt < SETTLE_MS)) return;
        WatchHaptics.vibrateTapConfirm(this);
        said = null;
        talkIs(Talk.SENDING);
        showHome();
        inBackground(
                "astra-watch-answer",
                () -> {
                    WatchStationClient.ApprovalResult res =
                            now.secondTry
                                    ? submitRecoveryDecision(now, allow)
                                    : submitApproval(now, allow);
                    Log.i(
                            TAG,
                            "Watch answer id="
                                    + now.id
                                    + " allow="
                                    + allow
                                    + " ok="
                                    + res.ok
                                    + " status="
                                    + res.httpStatus
                                    + " code="
                                    + res.errorCode);
                    runOnUiThread(() -> answered(now, allow, res));
                });
    }

    private void answered(WatchQuestion was, boolean allow, WatchStationClient.ApprovalResult res) {
        doneSending();
        if ("pc-only-approval".equals(res.errorCode)) {
            showQuestion(was.onlyAtPc());
            return;
        }
        boolean gone = res.httpStatus == 404 || res.httpStatus == 409 || res.httpStatus == 410;
        // One that could not be sent still waits: it stays on her page and does not open by itself.
        postponed = was;
        if (res.ok) said = getString(allow ? R.string.ask_allowed : R.string.ask_refused);
        else said = gone ? getString(R.string.ask_answered) : res.detail;
        if (page != Page.HOME) return;
        if (res.ok || gone) {
            asked = false;
            homeLine.postDelayed(this::refreshStateAsync, 1500L);
        }
        updateHome();
    }

    private WatchStationClient.ApprovalResult submitRecoveryDecision(
            WatchQuestion now, boolean allow) {
        WatchStationClient.ApprovalResult direct =
                WatchStationClient.respondRecovery(this, now.id, allow);
        if (direct.ok || !WatchStationClient.shouldFallbackToPhoneRelay(direct.httpStatus)) {
            return direct;
        }
        return overPhone(
                direct,
                WearPhoneRelayClient.relayRecoveryDecision(this, now.id, allow, now.pcOnly));
    }

    private WatchStationClient.ApprovalResult submitApproval(WatchQuestion now, boolean allow) {
        WatchStationClient.ApprovalResult direct =
                WatchStationClient.respondApproval(this, now.id, allow);
        if (direct.ok || !WatchStationClient.shouldFallbackToPhoneRelay(direct.httpStatus)) {
            return direct;
        }
        return overPhone(
                direct, WearPhoneRelayClient.relayApproval(this, now.id, allow, now.pcOnly));
    }

    private static WatchStationClient.ApprovalResult overPhone(
            WatchStationClient.ApprovalResult direct, WearPhoneRelayClient.RelayAttempt relay) {
        if (relay.ok) return new WatchStationClient.ApprovalResult(true, 200, "", "");
        if ("pc-only-approval".equals(relay.errorCode)) {
            return new WatchStationClient.ApprovalResult(
                    false, 403, relay.detail, relay.errorCode);
        }
        return direct;
    }

    // ------------------------------------------------------------------- going on from the PC

    private void showHandoff() {
        WatchStationClient.HandoffCard card = currentHandoff;
        if (card == null) return;
        said = null;
        Runnable later =
                () -> {
                    postponedHandoff = card.id;
                    showHome();
                };
        LinearLayout col = open(Page.GO_ON, later);
        ring.show(WatchRing.Form.WHOLE, false);
        WatchUi.add(col, WatchUi.kind(this, getString(R.string.go_on)), 0f);
        String what = card.missionTitle.isEmpty() ? card.title : card.missionTitle;
        WatchUi.add(
                col,
                WatchUi.title(this, what.isEmpty() ? getString(R.string.go_on_ready) : what),
                4f);
        // The PC hands a talk over to a device that is signed in, and to no other.
        boolean here = WatchStationClient.isSignedIn(this);
        if (here) {
            WatchUi.add(
                    col,
                    WatchUi.button(
                            this,
                            R.string.go_on_here,
                            WatchUi.Level.FILLED,
                            v -> claimHandoffOnWatch(card)),
                    10f);
        }
        WatchUi.add(
                col,
                WatchUi.button(
                        this,
                        R.string.go_on_phone,
                        here ? WatchUi.Level.QUIET : WatchUi.Level.FILLED,
                        v -> openHandoffOnPhone(card)),
                here ? 6f : 10f);
        WatchUi.add(
                col,
                WatchUi.button(this, R.string.later, WatchUi.Level.TEXT, v -> later.run()),
                2f);
    }

    private void claimHandoffOnWatch(WatchStationClient.HandoffCard card) {
        startSending();
        inBackground(
                "astra-watch-handoff-claim",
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
                    String words =
                            !res.ok
                                    ? res.error
                                    : !res.summary.isEmpty()
                                            ? res.summary
                                            : getString(R.string.go_on_ready);
                    runOnUiThread(() -> handoffDone(card, res.ok, words));
                });
    }

    private void openHandoffOnPhone(WatchStationClient.HandoffCard card) {
        startSending();
        inBackground(
                "astra-watch-handoff-phone",
                () -> {
                    WearPhoneRelayClient.RelayAttempt attempt =
                            WearPhoneRelayClient.openHandoffOnPhone(this, card.id);
                    runOnUiThread(() -> handoffDone(card, attempt.ok, attempt.detail));
                });
    }

    private void handoffDone(WatchStationClient.HandoffCard card, boolean ok, String words) {
        postponedHandoff = card.id;
        if (ok) {
            currentHandoff = null;
            WatchStateStore.saveGlance(this, currentState, null);
        }
        finishSending(ok, words);
    }

    // -------------------------------------------------------------- being allowed to talk to her

    private void mindTheWrist() {
        inBackground(
                "astra-watch-wrist",
                () -> {
                    WatchTalk.mindTheWrist(this);
                    runOnUiThread(
                            () -> {
                                if (page == Page.HOME && talk == Talk.IDLE) updateHome();
                            });
                });
    }

    private void askToTalk() {
        LinearLayout col = open(Page.CODE, this::showHome);
        col.setGravity(Gravity.CENTER);
        WatchUi.add(col, WatchUi.live(WatchUi.title(this, getString(R.string.talk_sending))), 0f);
        ring.show(WatchRing.Form.OPEN, false);
        inBackground(
                "astra-watch-talk-ask",
                () -> {
                    WatchTalk.Code code = WatchTalk.ask(this);
                    runOnUiThread(
                            () -> {
                                if (col.getParent() == null) stopAsking();
                                else if (code.digits.isEmpty()) tellOnHome(code.problem);
                                else showCode(code);
                            });
                });
    }

    private void showCode(WatchTalk.Code code) {
        LinearLayout col = open(Page.CODE, this::leaveCode);
        codeUntil = SystemClock.elapsedRealtime() + code.goodForSeconds * 1000L;
        ring.show(WatchRing.Form.OPEN, false);
        // The code first: it has to be on the display at every text size.
        WatchUi.add(col, WatchUi.code(this, code.digits), 0f);
        WatchUi.add(col, WatchUi.title(this, getString(R.string.allow_type)), 2f);
        WatchUi.add(col, WatchUi.small(this, getString(R.string.allow_waiting)), 4f);
        WatchUi.add(
                col,
                WatchUi.button(this, R.string.cancel, WatchUi.Level.QUIET, v -> leaveCode()),
                10f);
        scroll.postDelayed(codeLook, CODE_LOOK_MS);
    }

    private void leaveCode() {
        showHome();
        stopAsking();
    }

    private void stopAsking() {
        inBackground("astra-watch-talk-stop", () -> WatchTalk.dropAsk(this));
    }

    private void lookWhetherAllowed() {
        long until = codeUntil;
        inBackground(
                "astra-watch-talk-look",
                () -> {
                    WatchTalk.Asked got = WatchTalk.collect(this);
                    runOnUiThread(() -> looked(until, got));
                });
    }

    private void looked(long until, WatchTalk.Asked got) {
        if (page != Page.CODE || codeUntil != until || !started) return;
        boolean late = SystemClock.elapsedRealtime() >= until;
        if (got == WatchTalk.Asked.ALLOWED) {
            WatchHaptics.vibrateMissionComplete(this);
            tellOnHome(getString(R.string.allow_done));
        } else if (got == WatchTalk.Asked.OVER || late) {
            tellOnHome(getString(R.string.allow_over));
        } else {
            scroll.removeCallbacks(codeLook);
            scroll.postDelayed(codeLook, CODE_LOOK_MS);
        }
    }

    // ------------------------------------------------------------------------ talking to her

    private void pressTalk() {
        if (!WatchStationClient.isPaired(this)) {
            pairing.showManualPairPage(null);
            return;
        }
        if (talk == Talk.IDLE && !WatchTalk.allowed(this)) {
            if (mainButton(true, false) == R.string.refresh) lookAgain();
            else askToTalk();
            return;
        }
        if (talk == Talk.LISTENING) {
            byte[] wav = voice.stop();
            if (wav == null) {
                talkIs(Talk.IDLE);
                said = getString(R.string.talk_too_short);
                updateHome();
                return;
            }
            String pc = WatchStationClient.pairedPc(this);
            startSending();
            inBackground(
                    "astra-watch-ptt-audio",
                    () -> answeredBy(WatchStationClient.sendPushToTalkAudio(this, wav, pc)));
            return;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
            return;
        }
        startListening();
    }

    @Override
    public void onRequestPermissionsResult(int request, String[] names, int[] results) {
        super.onRequestPermissionsResult(request, names, results);
        if (request != REQ_RECORD_AUDIO || page != Page.HOME) return;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) {
            startListening();
        } else {
            said = getString(R.string.talk_no_microphone);
            updateHome();
        }
    }

    private void startListening() {
        said = null;
        if (voice.start()) {
            WatchHaptics.vibrateTapConfirm(this);
            talkIs(Talk.LISTENING);
        } else {
            said = getString(R.string.talk_mic_busy);
        }
        updateHome();
    }

    private void sendTextPttAsync(final String prompt) {
        if (!WatchTalk.allowed(this)) {
            // Words another app brought along. They stay in their field.
            tellOnHome(getString(R.string.allow_first));
            return;
        }
        String pc = WatchStationClient.pairedPc(this);
        if (!prompt.equals(outgoing)) {
            outgoing = prompt;
            outgoingId = WatchStationClient.newMessageId();
        }
        String id = outgoingId;
        startSending();
        inBackground(
                "astra-watch-ptt-text",
                () -> {
                    WatchStationClient.PttResult direct =
                            WatchStationClient.sendPushToTalkText(this, prompt, pc, id);
                    if (WatchStationClient.mayGoOverPhone(direct)
                            && WearPhoneRelayClient.relayPttText(this, prompt, pc, id).ok) {
                        direct =
                                new WatchStationClient.PttResult(true, 200, prompt, "", "", null);
                    }
                    if (direct.ok) runOnUiThread(() -> sent(prompt));
                    answeredBy(direct);
                });
    }

    /** These words have arrived. Others may have been written since. */
    private void sent(String words) {
        if (words.equals(outgoing)) outgoing = "";
        if (words.equals(draft.trim())) draft = "";
        EditText writing = findViewById(R.id.watch_message);
        if (writing != null && words.equals(writing.getText().toString().trim())) {
            writing.setText("");
        }
    }

    /** Called away from the main thread. Her words are shown and never written to a log. */
    private void answeredBy(WatchStationClient.PttResult res) {
        Log.i(TAG, "Watch talk ok=" + res.ok + " status=" + res.httpStatus);
        String words =
                !res.ok
                        ? res.error
                        : res.reply.isEmpty() ? getString(R.string.talk_heard) : res.reply;
        runOnUiThread(() -> finishSending(res.ok, words));
    }

    private void startSending() {
        WatchHaptics.vibrateTapConfirm(this);
        said = null;
        talkIs(Talk.SENDING);
        if (page == Page.HOME) updateHome();
        else showHome();
    }

    /** What the button does next. The microphone is on for LISTENING and for nothing else. */
    private void talkIs(Talk next) {
        if (next != Talk.LISTENING) voice.stop();
        talk = next;
    }

    /** An answer that comes while something new is being said does not cut that off. */
    private void doneSending() {
        if (talk == Talk.SENDING) talkIs(Talk.IDLE);
    }

    private void finishSending(boolean ok, String words) {
        doneSending();
        said = words;
        if (ok) WatchHaptics.vibrateMissionComplete(this);
        if (page == Page.HOME) updateHome();
    }
}
