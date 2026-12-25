import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { testLimit } from "./helpers/testLimit.ts";

const execFileAsync = promisify(execFile);

/**
 * `build-android-native.sh --check-layout` compiles the JNI library with the host g++ and reads
 * its ELF segments wherever a JDK's headers are found (CI's runners set JAVA_HOME). That cold
 * compile takes about 3 s there, most of the 5 s a test gets by default, so it runs in a test of
 * its own with room for a busy runner, and one that hangs fails with the command's own error.
 */
const NATIVE_CHECK_TEST_MS = 30_000;
const NATIVE_CHECK_KILL_MS = 25_000;

const CORE_JAVA = join(process.cwd(), "station-client-core", "src", "main", "java", "app", "astranavi", "core");
const PHONE_DIR = join(process.cwd(), "phone-app");
const PHONE_JAVA = join(PHONE_DIR, "java", "app", "astranavi", "station");
const WEAR_DIR = join(process.cwd(), "wear-app");
const WEAR_JAVA = join(WEAR_DIR, "java", "app", "astranavi", "watch");

/** The native screens are files of their own next to MainActivity: each rule is checked where it lives. */
const phoneFile = (name: string): Promise<string> => readFile(join(PHONE_JAVA, `${name}.java`), "utf8");
const watchFile = (name: string): Promise<string> => readFile(join(WEAR_JAVA, `${name}.java`), "utf8");

/** One method of a Java file, from its declaration to the closing brace at the same depth. */
function javaMethod(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  expect(start, declaration).toBeGreaterThan(-1);
  const end = source.indexOf("\n    }\n", start);
  expect(end, declaration).toBeGreaterThan(start);
  return source.slice(start, end);
}

/** On the watch the answers are only made for a question that may be answered there. */
function expectAnswersOnlyWhereAllowed(main: string, question: string): void {
  const page = javaMethod(main, "private void showQuestion(");
  const guard = page.indexOf("if (next.mayAnswer() && fits) {");
  const otherwise = page.indexOf("} else {", guard);
  expect(guard).toBeGreaterThan(-1);
  expect(otherwise).toBeGreaterThan(guard);
  for (const button of ["answer(true)", "answer(false)", "R.string.ask_allow,", "R.string.ask_refuse,"]) {
    expect(main.split(button).length, `${button} is offered once`).toBe(2);
    expect(page.indexOf(button), button).toBeGreaterThan(guard);
    expect(page.indexOf(button), button).toBeLessThan(otherwise);
  }
  const send = javaMethod(main, "private void answer(boolean allow)");
  expect(send).toContain("if (allow && (!now.mayAnswer() || readAt == 0L || time - readAt < SETTLE_MS)) return;");
  expect(send).toContain("if (time - shownAt < SETTLE_MS) return;");
  expect(send.indexOf("submitApproval")).toBeGreaterThan(send.lastIndexOf("return;"));
  const may = javaMethod(question, "boolean mayAnswer()");
  expect(may).toContain("if (pcOnly || id.isEmpty() || command.trim().isEmpty()) return false;");
}

describe("Android Companion & Wear OS Watch Station security and architecture invariants", () => {
  it("registers opt-in NotificationListenerService, PresenceMonitorService, and AstraStatusWidgetProvider securely", async () => {
    const manifest = await readFile(join(PHONE_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    expect(manifest).toContain('android:hardwareAccelerated="true"');
    expect(manifest).not.toContain("FOREGROUND_SERVICE");
    expect(manifest).not.toContain("foregroundServiceType");
    expect(manifest).toMatch(
      /<service[^>]*android:name="\.AstraNotificationListenerService"[^>]*android:permission="android\.permission\.BIND_NOTIFICATION_LISTENER_SERVICE"/s,
    );
    expect(manifest).toMatch(
      /<service[^>]*android:name="\.PresenceMonitorService"[^>]*android:exported="false"[^>]*android:permission="android\.permission\.BIND_JOB_SERVICE"/s,
    );
    expect(manifest).toMatch(
      /<receiver[^>]*android:name="\.PresenceReceiver"[^>]*android:exported="false"/s,
    );
    expect(manifest).toContain('android:name=".AstraStatusWidgetProvider"');
  });

  it("enforces opt-in defaults, OTP/secret filtering, and pinned TLS in phone senses", async () => {
    const store = await readFile(join(PHONE_JAVA, "CompanionStateStore.java"), "utf8");
    expect(store).toContain("getBoolean(KEY_NOTIF_FORWARD_ENABLED, false)");
    expect(store).toContain("getBoolean(KEY_PRESENCE_ENABLED, false)");

    const notif = await readFile(join(PHONE_JAVA, "AstraNotificationListenerService.java"), "utf8");
    expect(notif).toContain("isNotifForwardEnabled");
    expect(notif).toContain("isSensitiveOtpOrSecret");
    expect(notif).toContain("Notification.VISIBILITY_SECRET");
    expect(notif).toContain("sensitive\\\\s+notification\\\\s+content\\\\s+hidden");
    expect(notif).toContain('PinnedTls.openPinned(address, fingerprint, "/api/phone/notifications")');

    const presence = await readFile(join(PHONE_JAVA, "PresenceMonitorService.java"), "utf8");
    expect(presence).toContain("sha256Hex(");
    expect(presence).toContain("deviceName.length() > 60");
    expect(presence).toContain('PinnedTls.openPinned(address, fingerprint, "/api/phone/presence")');

    const pinnedTls = await readFile(join(PHONE_JAVA, "PinnedTls.java"), "utf8");
    const corePinnedTls = await readFile(join(CORE_JAVA, "PinnedTls.java"), "utf8");
    expect(pinnedTls).toContain("app.astranavi.core.PinnedTls.openPinned(");
    expect(corePinnedTls).toContain("setInstanceFollowRedirects(false)");
  });

  it("enforces strict WebView origin-pinned media permissions and never auto-submits exported intent prompts", async () => {
    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("onPermissionRequest(");
    expect(main).toContain("herPage(page, origin)");
    expect(main).toContain("PermissionRequest.RESOURCE_VIDEO_CAPTURE");
    expect(main).toContain("PermissionRequest.RESOURCE_AUDIO_CAPTURE");
    expect(main).toContain("View.LAYER_TYPE_HARDWARE");
    expect(main).not.toContain("root.post(submitOffline)");
  });

  it("ships real GGUF on-device transformer engine and pinned offline sync bridge", async () => {
    const gguf = await readFile(join(PHONE_JAVA, "llm", "GgufFile.java"), "utf8");
    const transformer = await readFile(join(PHONE_JAVA, "llm", "LlamaTransformer.java"), "utf8");
    const sync = await readFile(join(PHONE_JAVA, "OfflineSyncManager.java"), "utf8");
    expect(gguf).toContain("FileChannel.MapMode.READ_ONLY");
    expect(transformer).toContain("applyRope");
    expect(transformer).toContain("rmsnorm");
    expect(sync).toContain("MAX_BATCH_TURNS = 50");
    expect(sync).toContain('PinnedTls.openPinned(address, fingerprint, "/api/sync/offline-turns")');

    const setupSh = await readFile(join(process.cwd(), "scripts", "setup-android.sh"), "utf8");
    expect(setupSh).toMatch(/offline_model_sum="[0-9a-f]{64}"/);
    expect(setupSh).toContain('fetch_checked "${offline_model_url}"');
  });

  it("builds the watch app with pinned TLS, haptics and safe intent handling, and offers no tile or complication it cannot fill", async () => {
    const manifest = await readFile(join(WEAR_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toContain('package="app.astranavi.watch"');
    expect(manifest).toContain('android:allowBackup="false"');
    expect(manifest).toContain('android:usesCleartextTraffic="false"');
    // A Wear OS tile and a watch face complication need the androidx libraries, which this app does
    // not have: without them the system finds an empty tile. Nothing may announce one.
    expect(manifest).not.toMatch(/BIND_TILE_PROVIDER|BIND_COMPLICATION_PROVIDER|SUPPORTED_TYPES/);
    expect((await readdir(WEAR_JAVA)).filter((f) => /ProtoLayout|Complication|WatchTileService/.test(f))).toEqual([]);
    expect(manifest).toContain("android.permission.VIBRATE");
    expect(manifest).toMatch(/<receiver[^>]*android:name="\.WatchActionReceiver"[^>]*android:exported="false"/s);

    const haptics = await readFile(join(WEAR_JAVA, "WatchHaptics.java"), "utf8");
    expect(haptics).toContain("VibrationEffect.createWaveform");

    const client = await readFile(join(WEAR_JAVA, "WatchStationClient.java"), "utf8");
    expect(client).toContain('WatchPinnedTls.openPinned(address, fp, "/api/companion/state")');
    expect(client).toContain('WatchPinnedTls.openPinned(address, fp, "/api/companion/approve")');
    expect(client).toContain('WatchPinnedTls.openPinned(address, fp, "/api/companion/ptt")');

    // A link that any app can send only opens the page that asks: the address and the keys change
    // behind the button of that page.
    const watchPairing = await watchFile("WatchPairing");
    const openLink = javaMethod(watchPairing, "void openLink(");
    expect(openLink).toContain("WatchPinnedTls.isHomeAddress(at)");
    expect(openLink).toContain("showTrustPage(at, fp,");
    expect(openLink).not.toMatch(/putString|performPairingAsync|clearToken/);
    const trustPage = javaMethod(watchPairing, "private void showTrustPage(");
    const yes = trustPage.indexOf("R.string.trust_yes");
    expect(trustPage.indexOf("tail")).toBeLessThan(yes);
    for (const change of [
      "performPairingAsync(",
      ".putString(WatchStationClient.KEY_ADDRESS, at)",
      ".remove(WatchStationClient.KEY_TOKEN)",
      ".remove(WatchStationClient.KEY_SESSION)",
      "WatchTalk.forget(",
    ]) {
      expect(trustPage.indexOf(change), change).toBeGreaterThan(yes);
    }
    expect(await watchFile("WatchMainActivity")).toContain("setFilterTouchesWhenObscured(true)");

    const watchAction = await readFile(join(WEAR_JAVA, "WatchActionReceiver.java"), "utf8");
    expect(watchAction).not.toContain("+ res.reply");
    expect(watchAction).toContain("replyLen=");

    const watchPinnedTls = await readFile(join(WEAR_JAVA, "WatchPinnedTls.java"), "utf8");
    const corePinnedTls = await readFile(join(CORE_JAVA, "PinnedTls.java"), "utf8");
    expect(watchPinnedTls).toContain("PinnedTls.openPinned(");
    expect(corePinnedTls).toContain("setInstanceFollowRedirects(false)");
  });

  it("enforces R-5 Continue with Astra handoff, biometric step-up, PC-only approvals, and fail-closed Private Mesh pinning", async () => {
    const manifest = await readFile(join(PHONE_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toContain('android:host="pair-mesh"');
    expect(manifest).toContain('android:scheme="astranavi"');

    const phoneMeshFacade = await readFile(join(PHONE_JAVA, "PrivateMeshValidator.java"), "utf8");
    expect(phoneMeshFacade).toContain("app.astranavi.core.PrivateMeshValidator.");
    const meshVal = await readFile(join(CORE_JAVA, "PrivateMeshValidator.java"), "utf8");
    expect(meshVal).toContain("FINGERPRINT_64");
    expect(meshVal).toContain("^[0-9A-F]{64}$");
    expect(meshVal).toContain("isTailscaleCgnatIpv4");
    expect(meshVal).toContain("isTailscaleMagicDns");
    expect(meshVal).toContain("isLinkLocalIpv4");
    expect(meshVal).toContain("ts\\\\.net$");
    expect(meshVal).toContain("startsWith(\"https://\")");
    expect(meshVal).toContain("parsePairMeshUri");
    expect(meshVal).toContain("requiresExplicitPinAuthority");
    expect(meshVal).toContain("astra_tok_");
    expect(meshVal).toContain("lowerTok.startsWith(\"bearer\")");
    expect(meshVal).toContain("uri.getUserInfo()");
    expect(meshVal).toContain("uri.getPort() != -1");
    expect(meshVal).toContain("Tailscale mesh requires a 100.64.0.0/10");

    const pinnedTlsFacade = await readFile(join(PHONE_JAVA, "PinnedTls.java"), "utf8");
    expect(pinnedTlsFacade).toContain("app.astranavi.core.PinnedTls.");
    const pinnedTls = await readFile(join(CORE_JAVA, "PinnedTls.java"), "utf8");
    expect(pinnedTls).toContain("PrivateMeshValidator.isAllowedPrivateAuthority");
    expect(pinnedTls).toContain("PrivateMeshValidator.normalizeFingerprint");
    expect(pinnedTls).toContain("probeReachability");
    expect(pinnedTls).toContain("setInstanceFollowRedirects(false)");

    const poller = await readFile(join(PHONE_JAVA, "AlertPollerService.java"), "utf8");
    expect(poller).toContain('PinnedTls.openPinned(address, fingerprint, "/api/handoff/pending")');
    expect(poller).toContain("KEY_LAST_HANDOFF_NOTIFIED_ID");
    expect(poller).toContain("EXTRA_HANDOFF_TICKET_ID");
    expect(poller).toContain("approval_pc_only_badge");

    const receiver = await readFile(join(PHONE_JAVA, "ApprovalActionReceiver.java"), "utf8");
    expect(receiver).toContain("fresh-biometric");
    expect(receiver).toContain("pc-only-approval");
    expect(receiver).toContain("KEY_FRESH_AUTH_AT");
    expect(receiver).toContain("EXTRA_STEP_UP_NONCE");
    expect(receiver).toContain("KEY_PENDING_STEP_UP_NONCE");
    expect(receiver).toContain("SECURE_RANDOM");
    expect(receiver).toContain("clearPendingStepUp");
    expect(receiver).toContain("postBiometricStepUpNotification");
    expect(receiver).toContain("postPcOnlyNotification");

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain('web.addJavascriptInterface(bridge, "AstraAndroid")');
    expect(main).toContain("public void requestBiometricStepUp()");
    expect(main).toContain("if (herPage(page, origin)) requestBiometricStepUpNow(page, origin)");
    expect(main).toContain("consumeValidStepUpNonce");
    expect(main).toContain("MessageDigest.isEqual");
    expect(main).toContain("Rejected unauthenticated ACTION_BIOMETRIC_STEP_UP intent");
    expect(main).toContain("if (unlockStatus == 401)");
    expect(main).toContain("root.post(this::forgetUnlock)");
    expect(main).toContain("window.AstraStationBridge.claimHandoff");
    expect(main).toContain("window.AstraStationBridge.onBiometricStepUpKey");
    expect(main).toContain("KEY_FRESH_AUTH_AT");
    expect(main).toContain('PinnedTls.openPinned(at, fp, "/unlock")');
    const pairing = await phoneFile("PairingFlow");
    expect(pairing).toContain("confirmMeshPairing");
    expect(pairing).toContain("showMeshRejectedDialog");

    const widget = await phoneFile("AstraStatusWidgetProvider");
    expect(widget).toContain("snapshot.pendingApprovalPcOnly");
    expect(widget).toContain("R.string.approval_pc_only_badge");
    // The widget leads to the question. Nothing on the home screen says yes or no to it.
    expect(widget).not.toContain("EXTRA_ALLOW");
    expect(widget).not.toContain("ApprovalActionReceiver");

    const watchHaptics = await readFile(join(WEAR_JAVA, "WatchHaptics.java"), "utf8");
    expect(watchHaptics).toContain("handoff_ready");
    expect(watchHaptics).toContain("vibrateHandoffReady");

    const watchClient = await readFile(join(WEAR_JAVA, "WatchStationClient.java"), "utf8");
    expect(watchClient).toContain('WatchPinnedTls.openPinned(address, fp, "/api/handoff/pending")');
    expect(watchClient).toContain('WatchPinnedTls.openPinned(address, fp, "/api/handoff")');
    expect(watchClient).toContain("fresh-biometric");
    expect(watchClient).toContain("pc-only-approval");

    const watchPoller = await readFile(join(WEAR_JAVA, "WatchPollerService.java"), "utf8");
    expect(watchPoller).toContain("fetchPendingHandoff");
    expect(watchPoller).toContain("vibrateHandoffReady");

    const watchMain = await watchFile("WatchMainActivity");
    expect(watchMain).toContain("claimHandoffOnWatch");
    expect(watchMain).toContain("onlyAtPc()");
    expect(watchMain).toContain("pc-only-approval");
    expect(await watchFile("WatchQuestion")).toContain("state.approval.pcOnly");
  });

  it("enforces Phase 2 Hybrid Recovery UX, decide_recovery step-up, and pcOnly Approve hiding on Android & Wear OS", async () => {
    const poller = await readFile(join(PHONE_JAVA, "AlertPollerService.java"), "utf8");
    expect(poller).toContain("maybeNotifyHybridRecovery");
    expect(poller).toContain("RECOVERY_NOTIFY_ID");
    expect(poller).toContain("R.string.recovery_notif_title");
    // The PC tells a poll the title of the other way and not its command, and nobody says yes to a
    // command that is not shown: the notification leads to the question.
    const recovery = poller.slice(poller.indexOf("private void maybeNotifyHybridRecovery("));
    expect(recovery).toContain("Notices.addLook(this, builder, openPi);");
    expect(recovery).not.toContain("Notices.addAnswers(");
    expect(poller.match(/Notices\.addAnswers\([^)]*\)/g)).toEqual([
      "Notices.addAnswers(this, builder, approvalId, notifyId, pi)",
    ]);
    const notices = await phoneFile("Notices");
    expect(notices).toContain("EXTRA_APPROVAL_ID");
    expect(notices).not.toMatch(/EXTRA_PROPOSAL_ID|EXTRA_IS_RECOVERY/);

    const receiver = await readFile(join(PHONE_JAVA, "ApprovalActionReceiver.java"), "utf8");
    expect(receiver).toContain('"/api/mission/inbox/act"');
    expect(receiver).toContain('"decide_recovery"');
    expect(receiver).toContain("KEY_PENDING_STEP_UP_IS_RECOVERY");
    expect(receiver).toContain("noteRecoveryAnswered");
    expect(receiver).toContain("markRecoveryPcOnly");

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("KEY_PENDING_STEP_UP_IS_RECOVERY");
    expect(main).toContain('"/api/mission/inbox/act"');
    expect(main).toContain('"decide_recovery"');
    expect(main).toContain("FLAG_SECURE");

    const watchClient = await readFile(join(WEAR_JAVA, "WatchStationClient.java"), "utf8");
    expect(watchClient).toContain('WatchPinnedTls.openPinned(address, fp, "/api/mission/inbox/act")');
    expect(watchClient).toContain('"decide_recovery"');
    expect(watchClient).toContain("pendingRecoverySummary");

    const watchPoller = await readFile(join(WEAR_JAVA, "WatchPollerService.java"), "utf8");
    expect(watchPoller).toContain("KEY_LAST_RECOVERY_ID");
    expect(watchPoller).toContain("vibrateApprovalWaiting");

    const watchMain = await watchFile("WatchMainActivity");
    expect(watchMain).toContain("R.string.recovery_card_header");
    expect(watchMain).toContain("submitRecoveryDecision");
    expectAnswersOnlyWhereAllowed(watchMain, await watchFile("WatchQuestion"));
  });

  it("isolates AlertPollerService per-jobId workers/connections, serializes polls, and never marks offline on job cancellation", async () => {
    const poller = await readFile(join(PHONE_JAVA, "AlertPollerService.java"), "utf8");
    expect(poller).toContain("ConcurrentHashMap<Integer, Thread> workers");
    expect(poller).toContain("ConcurrentHashMap<Integer, HttpsURLConnection> activeConnections");
    expect(poller).toContain("synchronized (POLL_LOCK)");
    expect(poller).toContain("params.getJobId()");
    expect(poller).toContain("!Thread.currentThread().isInterrupted()");
    expect(poller).not.toMatch(/private\s+volatile\s+Thread\s+worker\s*;/);
    expect(poller).not.toMatch(/private\s+volatile\s+HttpsURLConnection\s+activeConnection\s*;/);

    const corePinned = await readFile(join(CORE_JAVA, "PinnedTls.java"), "utf8");
    const pinned = await readFile(join(PHONE_JAVA, "PinnedTls.java"), "utf8");
    const watchPinned = await readFile(join(WEAR_JAVA, "WatchPinnedTls.java"), "utf8");
    expect(corePinned).toContain('conn.setRequestProperty("Connection", "close")');
    expect(pinned).toContain("app.astranavi.core.PinnedTls.openPinned(");
    expect(watchPinned).toContain("PinnedTls.openPinned(");
  });

  it("enforces Phase 3 Android 15 PTT banner, opt-in DND/mute-aware TTS, SmolLM2-135M fallback, and cached offline context", async () => {
    const store = await readFile(join(PHONE_JAVA, "CompanionStateStore.java"), "utf8");
    expect(store).toContain("getBoolean(KEY_PTT_SPOKEN_REPLY_ENABLED, false)");
    expect(store).toContain("KEY_ACTIVE_OBJECTIVE_TITLE");
    expect(store).toContain("KEY_PENDING_RECOVERY_STEP");
    expect(store).toContain("KEY_QUEUED_TURN_COUNT");
    expect(store).toContain("KEY_MODEL_READY");
    expect(store).toContain("OfflineContextSummary");
    expect(store).toContain("buildWhereWereWeSummary");

    const speech = await readFile(join(PHONE_JAVA, "PttSpeechHelper.java"), "utf8");
    expect(speech).toContain("isPttSpokenReplyEnabled");
    expect(speech).toContain("getCurrentInterruptionFilter");
    expect(speech).toContain("RINGER_MODE_NORMAL");
    expect(speech).toContain("isStreamMute");
    expect(speech).toContain("getStreamVolume");
    expect(speech).toContain("replyLen=");
    expect(speech).not.toMatch(/\+\s*utterance(?!\.length\(\))/);
    expect(speech).not.toMatch(/\+\s*clean(?!\.length\(\))/);

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("ACTION_NATIVE_PTT");
    expect(main).toContain("EXTRA_PTT_PROMPT");
    expect(main).toContain("R.string.ptt_state_listening");
    expect(main).toContain("R.string.ptt_state_sending");
    expect(main).toContain("R.string.ptt_state_replied");
    expect(main).toContain("R.string.ptt_state_offline_fallback");
    const talk = await phoneFile("TalkScreen");
    const offlineChat = await phoneFile("OfflineChatScreen");
    for (const [name, src] of [["TalkScreen", talk], ["OfflineChatScreen", offlineChat]] as const) {
      expect(src, name).toContain("OnDeviceLlmEngine.generateOfflineReply");
      expect(src, name).toContain("OfflineTurnQueue.enqueue");
    }
    expect(offlineChat).toContain("R.string.offline_where_were_we_button");
    expect(offlineChat).toContain("R.string.offline_mode_ready_banner");
    expect(main).not.toContain("root.post(submitOffline)");
    for (const file of (await readdir(PHONE_JAVA)).filter((f) => f.endsWith(".java"))) {
      expect(await readFile(join(PHONE_JAVA, file), "utf8"), file).not.toMatch(
        /Log\.[a-z]\([^;]*\+\s*(?:reply\w*|finalReply|stationReply|res\.reply)(?!\w|(?:\.\w+)*\.length\(\))/,
      );
    }

    const presence = await readFile(join(PHONE_JAVA, "PresenceMonitorService.java"), "utf8");
    expect(presence).toContain("OfflineSyncManager.syncNowBlocking");
    expect(presence).toContain("CompanionStateStore.refreshOfflineCache");

    const poller = await readFile(join(PHONE_JAVA, "AlertPollerService.java"), "utf8");
    expect(poller).toContain("OfflineSyncManager.syncNowBlocking");
    expect(poller).toContain("CompanionStateStore.refreshOfflineCache");
  });

  it("shows the watch's own page in plain words, keeps facts and no words for its tile, and never logs her answers", async () => {
    const face = await watchFile("WatchFaceRenderer");
    expect(face).toContain("AstraFace.draw(");
    expect(face).toContain("renderQuickGlanceIcon");
    expect(await phoneFile("AstraFaceRenderer")).toContain("AstraFace.draw(");

    const store = await watchFile("WatchStateStore");
    expect(store).toContain("computeGlance");
    for (const word of ["status_away", "status_ready", "status_needs_ok", "ask_on_pc", "recovery_card_header", "go_on"]) {
      expect(store).toContain(`R.string.${word}`);
    }
    expect(store.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/"[A-Z][a-z]+[ "]/);

    const main = await watchFile("WatchMainActivity");
    expect(main).toContain("public void setAmbientMode(boolean ambient)");
    expect(main).toContain("TextClock");
    expect(main).toContain("ambientController.move(frame)");
    expect(await readFile(join(WEAR_DIR, "res", "values", "styles.xml"), "utf8")).toContain(
      '<color name="watch_bg">#000000</color>',
    );
    expect(main).toContain("EXTRA_TILE_ACTION");
    expectAnswersOnlyWhereAllowed(main, await watchFile("WatchQuestion"));
    expect(main).not.toContain("+ res.reply");
    expect(await watchFile("WatchStationClient")).not.toMatch(/putString\([^)]*reply/i);

    const quickTile = await watchFile("WatchQuickTileService");
    expect(quickTile).toContain("WatchStateStore.readCachedGlance");
    expect(quickTile).toContain("tile.setLabel(");
    expect(quickTile).toContain("glance.words(this)");
    expect(quickTile).toContain("tile.setSubtitle(words)");
    expect(quickTile).toContain("tile.setIcon(");
    expect(quickTile).toContain("buildLaunchIntent");
  });

  it("seals Android phone and Wear OS bearer/session tokens in AndroidKeyStore AES-256-GCM with zero plaintext writes", async () => {
    const coreVault = await readFile(join(CORE_JAVA, "TokenVault.java"), "utf8");
    const phoneVault = await readFile(join(PHONE_JAVA, "TokenVault.java"), "utf8");
    const wearVault = await readFile(join(WEAR_JAVA, "WatchTokenVault.java"), "utf8");
    expect(phoneVault).toContain("app.astranavi.core.TokenVault.");
    expect(wearVault).toContain("TokenVault.putToken(");
    expect(wearVault).toContain("TokenVault.DEFAULT_WATCH_KEY_ALIAS");

    for (const [label, src] of [["station-client-core/TokenVault.java", coreVault]] as const) {
      expect(src, label).toContain('"AndroidKeyStore"');
      expect(src, label).toContain('"AES/GCM/NoPadding"');
      expect(src, label).toContain("KeyGenParameterSpec.Builder");
      expect(src, label).toContain("KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT");
      expect(src, label).toContain("KeyProperties.BLOCK_MODE_GCM");
      expect(src, label).toContain("KeyProperties.ENCRYPTION_PADDING_NONE");
      expect(src, label).toContain("KEY_SIZE_BITS = 256");
      expect(src, label).toContain("GCM_IV_BYTES = 12");
      expect(src, label).toContain("GCM_TAG_BITS = 128");
      expect(src, label).toContain("cipher.updateAAD(");
      expect(src, label).toContain('SEALED_SUFFIX = "_sealed"');
      expect(src, label).toContain(".putString(sealedKey(plainKey), encoded)");
      expect(src, label).toContain(".remove(plainKey)");
      expect(src, label).toContain(".commit()");
      expect(src, label).toContain("remove(sealedKey(plainKey)).remove(plainKey)");
      // Must NEVER fall back to writing plaintext tokens
      expect(src, label).not.toMatch(/\.putString\(\s*plainKey\b/);
    }

    const phoneFiles = (await readdir(PHONE_JAVA)).filter((f) => f.endsWith(".java"));
    for (const file of phoneFiles) {
      if (file === "TokenVault.java") continue;
      const src = await readFile(join(PHONE_JAVA, file), "utf8");
      expect(src, `phone-app/${file} writes plaintext token`).not.toMatch(
        /\.putString\(\s*(?:MainActivity\.)?(?:KEY_ALERT_TOKEN|KEY_SESSION_TOKEN)\b/,
      );
      expect(src, `phone-app/${file} reads raw plaintext token`).not.toMatch(
        /\.getString\(\s*(?:MainActivity\.)?(?:KEY_ALERT_TOKEN|KEY_SESSION_TOKEN)\b/,
      );
    }

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("TokenVault.putToken(prefs, KEY_ALERT_TOKEN,");
    expect(main).toContain("TokenVault.putToken(prefs, KEY_SESSION_TOKEN,");
    expect(main).toContain("TokenVault.getToken(prefs, KEY_ALERT_TOKEN)");
    expect(main).toContain("TokenVault.getToken(prefs, KEY_SESSION_TOKEN)");
    expect(main).toContain("TokenVault.clearToken(prefs, KEY_ALERT_TOKEN)");
    expect(main).toContain("TokenVault.clearToken(prefs, KEY_SESSION_TOKEN)");

    for (const file of [
      "AlertPollerService.java",
      "ApprovalActionReceiver.java",
      "AstraNotificationListenerService.java",
      "OfflineSyncManager.java",
      "PresenceMonitorService.java",
    ]) {
      const src = await readFile(join(PHONE_JAVA, file), "utf8");
      expect(src, file).toContain("TokenVault.getToken(");
    }

    const wearFiles = (await readdir(WEAR_JAVA)).filter((f) => f.endsWith(".java"));
    for (const file of wearFiles) {
      if (file === "WatchTokenVault.java") continue;
      const src = await readFile(join(WEAR_JAVA, file), "utf8");
      expect(src, `wear-app/${file} writes plaintext token`).not.toMatch(
        /\.putString\(\s*(?:WatchStationClient\.|WatchTalk\.)?(?:KEY_TOKEN|KEY_SESSION|KEY_TALK|KEY_ASK)\b/,
      );
      expect(src, `wear-app/${file} reads raw plaintext token`).not.toMatch(
        /\.getString\(\s*(?:WatchStationClient\.|WatchTalk\.)?(?:KEY_TOKEN|KEY_SESSION|KEY_TALK|KEY_ASK)\b/,
      );
    }

    const watchClient = await readFile(join(WEAR_JAVA, "WatchStationClient.java"), "utf8");
    expect(watchClient).toContain("WatchTokenVault.getToken(p, KEY_TOKEN)");
    expect(watchClient).toContain("WatchTokenVault.getToken(p, KEY_SESSION)");
    expect(watchClient).toContain("WatchTokenVault.clearToken(p, KEY_SESSION)");

    const watchMain = await readFile(join(WEAR_JAVA, "WatchMainActivity.java"), "utf8");
    expect(watchMain).toContain("WatchTokenVault.getToken(watchPrefs, WatchStationClient.KEY_TOKEN)");
    const watchPairing = await watchFile("WatchPairing");
    expect(watchPairing).toContain("WatchTokenVault.clearToken(p, WatchStationClient.KEY_TOKEN)");
    expect(watchPairing).toContain("WatchTokenVault.clearToken(p, WatchStationClient.KEY_SESSION)");
  });

  it("blocks 169.254.0.0/16 and fe80::/10 link-local addresses in WatchPinnedTls and PrivateMeshValidator", async () => {
    const watchTls = await readFile(join(WEAR_JAVA, "WatchPinnedTls.java"), "utf8");
    expect(watchTls).toContain("PrivateMeshValidator.isAllowedPrivateAuthority");
    expect(watchTls).toContain("PinnedTls.openPinned(");
    expect(watchTls).not.toMatch(/\|\|\s*\(n\[0\]\s*==\s*169\s*&&\s*n\[1\]\s*==\s*254\)/);

    const meshVal = await readFile(join(CORE_JAVA, "PrivateMeshValidator.java"), "utf8");
    expect(meshVal).toContain("if (isLinkLocalIpv4(host)) return false;");
    expect(meshVal).toContain("if ((groups[0] & 0xFFC0) == 0xFE80) return false;");
    expect(meshVal).toContain("n[0] == 100 && n[1] >= 64 && n[1] <= 127");
    expect(meshVal).toContain("(groups[0] & 0xFE00) == 0xFC00");
    expect(meshVal).toContain("ts\\\\.net$");
    expect(meshVal).toContain("^[0-9A-F]{64}$");

    const coreTls = await readFile(join(CORE_JAVA, "PinnedTls.java"), "utf8");
    expect(coreTls).toContain("setInstanceFollowRedirects(false)");
    expect(coreTls).toContain('conn.setRequestProperty("Connection", "close")');
  });

  it("enforces Android 15/16 16 KB ELF page alignment and hard-gated mobile CI jobs", async () => {
    for (const rel of ["scripts/build-android.sh", "scripts/build-wear.sh"]) {
      const sh = await readFile(join(process.cwd(), rel), "utf8");
      expect(sh, rel).toContain('zipalign" -f -P 16 4');
      expect(sh, rel).toContain('zipalign" -c -P 16 -v 4');
      expect(sh, rel).not.toContain('zipalign" -f -p 4');
      expect(sh, rel).toContain("javac --release 17 -Xlint:all -Werror");
      expect(sh, rel).toContain('apksigner" verify');
    }

    const ci = await readFile(join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
    const iosBuildJob =
      /\n {2}verify-ios-app-build:\n[\s\S]*?(?=\n {2}[a-z][a-z0-9-]*:\n|$)/.exec(ci)?.[0] ?? "";
    expect(iosBuildJob).toContain("runs-on: macos-latest");
    expect(iosBuildJob).toContain("-scheme AstraStation");
    expect(iosBuildJob).not.toContain("continue-on-error");

    const androidJob =
      /\n {2}verify-android:\n[\s\S]*?(?=\n {2}[a-z][a-z0-9-]*:\n|$)/.exec(ci)?.[0] ?? "";
    expect(androidJob).toContain("runs-on: ubuntu-latest");
    expect(androidJob).toMatch(/actions\/cache@[0-9a-f]{40}\s+#\s+v4\b/);
    expect(androidJob).toContain("scripts/setup-android.sh");
    expect(androidJob).toContain("scripts/build-android.sh");
    expect(androidJob).toContain("scripts/build-wear.sh");
    expect(androidJob).toContain("tests/androidCompanionSecurity.test.ts");
    expect(androidJob).toContain("tests/android15Manifest.test.ts");
    expect(androidJob).toContain("tests/releaseHardening.test.ts");
  });

  it("enforces Phase 4 C-1 zero-dep 20ms Opus wss:// voice streaming and C-2 PureQrDecoder + Camera2 QR + passive VPN hint", async () => {
    const manifest = await readFile(join(PHONE_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toMatch(
      /<activity[^>]*android:name="\.QrScannerActivity"[^>]*android:exported="false"/s,
    );
    expect(manifest).not.toContain("FOREGROUND_SERVICE");
    expect(manifest).not.toContain("foregroundServiceType");

    const pinnedTls = await readFile(join(CORE_JAVA, "PinnedTls.java"), "utf8");
    expect(pinnedTls).toContain("openPinnedSocket(");
    expect(pinnedTls).toContain("PrivateMeshValidator.isAllowedPrivateAuthority");
    expect(pinnedTls).toContain("MessageDigest.isEqual");

    const opus = await readFile(join(PHONE_JAVA, "OpusVoiceStreamClient.java"), "utf8");
    expect(opus).toContain("PinnedTls.openPinnedSocket(");
    expect(opus).toContain('WS_PATH = "/api/voice/stream"');
    expect(opus).toContain('CAPABILITY_OPUS_WSS = "opus-wss-v1"');
    expect(opus).toContain("MAX_FRAME_BYTES = 65_536");
    expect(opus).toContain("CLOSE_REPLACED = 4009");
    expect(opus).toContain("CLOSE_MESSAGE_TOO_BIG = 1009");
    expect(opus).toContain("MediaFormat.MIMETYPE_AUDIO_OPUS");
    expect(opus).toContain("MediaCodec.createEncoderByType");
    expect(opus).toContain("MediaCodec.createDecoderByType");
    expect(opus).toContain("MediaRecorder.AudioSource.VOICE_COMMUNICATION");
    expect(opus).toContain("AcousticEchoCanceler.isAvailable()");
    expect(opus).toContain("AcousticEchoCanceler.create(");
    expect(opus).toContain("Build.VERSION.SDK_INT >= 31");
    expect(opus).toContain("setCommunicationDevice(");
    expect(opus).toContain("clearCommunicationDevice()");
    expect(opus).toContain("triggerBargeIn()");
    expect(opus).toContain("audioTrack.pause()");
    expect(opus).toContain("audioTrack.flush()");
    expect(opus).toContain('\\"type\\":\\"interrupt\\"');
    expect(opus).toContain("Authorization: Bearer ");
    expect(opus).toContain("X-Session: ");
    expect(opus).not.toMatch(/\?.*token=/i);
    expect(opus).not.toMatch(/Log\.[a-z]\([^;]*\+\s*(?:rawJson|reply|transcript)/);

    const qrDecoder = await readFile(join(PHONE_JAVA, "PureQrDecoder.java"), "utf8");
    expect(qrDecoder).toContain("decodeLuma(");
    expect(qrDecoder).toContain("decodeBitmap(");
    expect(qrDecoder).toContain("reedSolomonCorrect(");
    expect(qrDecoder).toContain("bchFormat(");
    expect(qrDecoder).toContain("solveHomography(");
    expect(qrDecoder).toContain("SPECS_L");
    expect(qrDecoder).toContain("SPECS_M");

    const qrActivity = await readFile(join(PHONE_JAVA, "QrScannerActivity.java"), "utf8");
    expect(qrActivity).toContain("CameraManager");
    expect(qrActivity).toContain("ImageFormat.YUV_420_888");
    expect(qrActivity).toContain("PureQrDecoder.decodeLuma(");
    expect(qrActivity).toContain("PureQrDecoder.decodeBitmap(");
    expect(qrActivity).toContain("FLAG_SECURE");
    expect(qrActivity).toContain("PrivateMeshValidator.isActiveVpnTransport");

    const meshVal = await readFile(join(CORE_JAVA, "PrivateMeshValidator.java"), "utf8");
    expect(meshVal).toContain("parsePairMeshDeepLink(");
    expect(meshVal).toContain("NetworkCapabilities.TRANSPORT_VPN");
    expect(meshVal).toContain("isActiveVpnTransport(");

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("OpusVoiceStreamClient");
    expect(main).toContain("PinnedTls.openPinned(");
    expect(await phoneFile("TalkScreen")).toContain("triggerBargeIn");
    const pairing = await phoneFile("PairingFlow");
    expect(pairing).toContain("PrivateMeshValidator.parsePairMeshDeepLink(");
    expect(pairing).toContain("PinnedTls.openPinned(");
    expect(pairing).toContain('"/pair"');
    expect(pairing).toContain("TokenVault.putToken(");
    expect(pairing).toContain("R.string.mesh_vpn_hint");
    expect(await phoneFile("SetupScreen")).toContain("R.string.mesh_scan_qr_button");
  });

  it("enforces Phase 5 C-4 Apache-2.0/MIT 3-tier edge catalog, SELinux W^X boundary, onTrimMemory unload, and 16 KB ELF native builder", async () => {
    const catalog = await readFile(join(PHONE_JAVA, "EdgeModelCatalog.java"), "utf8");
    expect(catalog).toContain("smollm2-135m");
    expect(catalog).toContain("qwen3.5-0.8b");
    expect(catalog).toContain("qwen3.5-2b");
    expect(catalog).toContain("gemma-4-e2b");
    expect(catalog).toContain("gemma-4-e4b");
    expect(catalog).toContain("ActivityManager.MemoryInfo");
    expect(catalog).toContain("getCurrentThermalStatus()");
    expect(catalog).toContain("MIN_BATTERY_PERCENT = 20");
    expect(catalog).toContain("isAllowedLicense(");
    expect(catalog).toContain("isSafeReadOnlyWeightFile(");
    expect(catalog).toContain("verifyWeightSha256(");
    expect(catalog).toContain("MessageDigest.isEqual");
    expect(catalog).not.toMatch(/Qwen2\.5-Omni-3B/i);
    expect(catalog).not.toMatch(/Gemma\s*3n/i);

    const bridge = await readFile(join(PHONE_JAVA, "EdgeRuntimeBridge.java"), "utf8");
    expect(bridge).toContain("System.loadLibrary(NATIVE_LIB_NAME)");
    expect(bridge).toContain('NATIVE_LIB_NAME = "astra_edge_jni"');
    expect(bridge).toContain("nativeSupports16KbPages()");
    expect(bridge).toContain("unloadForMemoryPressure(");
    expect(bridge).toContain("TRIM_MEMORY_RUNNING_LOW");
    expect(bridge).toContain("TRIM_MEMORY_RUNNING_CRITICAL");
    expect(bridge).toContain("TRIM_MEMORY_UI_HIDDEN");
    expect(bridge).toContain("OnDeviceLlmEngine.release()");
    // Hard SELinux W^X rule: NEVER System.load() or dlopen() from app-writable paths!
    expect(bridge).not.toContain("System.load(");
    expect(bridge).not.toContain("dlopen(");

    const stt = await readFile(join(PHONE_JAVA, "OfflineSttBridge.java"), "utf8");
    expect(stt).toContain("MAX_AUDIO_IN_SECONDS");
    expect(stt).toContain("handleOfflinePttWav(");
    expect(stt).toContain("replyLen=");
    expect(stt).toContain("transcriptLen=");
    expect(stt).not.toMatch(/Log\.[a-z]\([^;]*\+\s*(?:replyText|cleanTranscript|transcript)(?!\.length\(\))/);

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(main).toContain("public void onTrimMemory(int level)");
    expect(main).toContain("EdgeRuntimeBridge.unloadForMemoryPressure(level)");
    expect(await phoneFile("TalkScreen")).toContain("OfflineSttBridge.handleOfflinePttWav(");
    // The activity holds her page and the bridge; the native screens are files of their own.
    expect(main.split("\n").length).toBeLessThan(3000);

    const cpp = await readFile(join(PHONE_DIR, "native", "astra_edge_jni.cpp"), "utf8");
    expect(cpp).toContain("Java_app_astranavi_station_EdgeRuntimeBridge_nativeAbiInfo");
    expect(cpp).toContain("Java_app_astranavi_station_EdgeRuntimeBridge_nativeSupports16KbPages");
    expect(cpp).toContain("Java_app_astranavi_station_EdgeRuntimeBridge_nativeLoadModel");
    expect(cpp).toContain("Java_app_astranavi_station_EdgeRuntimeBridge_nativeGenerate");
    expect(cpp).toContain("Java_app_astranavi_station_EdgeRuntimeBridge_nativeTranscribePcm16");
    expect(cpp).toContain("Java_app_astranavi_station_EdgeRuntimeBridge_nativeUnload");
    expect(cpp).not.toContain("dlopen(");

    const cmake = await readFile(join(PHONE_DIR, "native", "CMakeLists.txt"), "utf8");
    expect(cmake).toContain("-Wl,-z,max-page-size=16384");
    expect(cmake).toContain("ASTRA_LLAMA_CPP_DIR");
    expect(cmake).toContain("ASTRA_LITERT_DIR");

    const nativeSh = await readFile(join(process.cwd(), "scripts", "build-android-native.sh"), "utf8");
    expect(nativeSh).toContain("-Wl,-z,max-page-size=16384");
    expect(nativeSh).toContain('android:extractNativeLibs="false"');
    expect(nativeSh).toContain('zipalign" -f -P 16 4');
    expect(nativeSh).toContain('zipalign" -c -P 16 -v 4');
    expect(nativeSh).toContain("readelf -lW");
    expect(nativeSh).toContain("astra-navi-edge-arm64.apk");
    await execFileAsync("bash", ["-n", join(process.cwd(), "scripts", "build-android-native.sh")]);
  });

  it(
    "passes the native layout check, compiling the edge library with 16 KB ELF segments where a JDK is present",
    async () => {
      const { stdout } = await execFileAsync(
        "bash",
        [join(process.cwd(), "scripts", "build-android-native.sh"), "--check-layout"],
        { timeout: NATIVE_CHECK_KILL_MS },
      );
      expect(stdout).toContain("Native Android 16 KB ELF layout check OK");
    },
    testLimit(NATIVE_CHECK_TEST_MS),
  );

  it("enforces Phase 5 C-5 Android 16 Live Updates, opt-in BubbleMetadata, and Phone Relay pcOnly refusal", async () => {
    const manifest = await readFile(join(PHONE_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toContain("android.permission.POST_PROMOTED_NOTIFICATIONS");
    expect(manifest).toContain('android:name=".AstraBubbleActivity"');
    expect(manifest).toContain('android:allowEmbedded="true"');
    expect(manifest).toContain('android:resizeableActivity="true"');
    expect(manifest).toMatch(/<service[^>]*android:name="\.PhoneWearRelayService"[^>]*android:exported="false"/s);
    expect(manifest).not.toContain("FOREGROUND_SERVICE");
    expect(manifest).not.toContain("foregroundServiceType");

    const liveNotif = await readFile(join(PHONE_JAVA, "LiveMissionNotificationHelper.java"), "utf8");
    expect(liveNotif).toContain("Build.VERSION.SDK_INT >= 36");
    expect(liveNotif).toContain("android.app.Notification$ProgressStyle");
    expect(liveNotif).toContain("android.app.Notification$ProgressStyle$Segment");
    expect(liveNotif).toContain("android.app.Notification$ProgressStyle$Point");
    expect(liveNotif).toContain("setRequestPromotedOngoing");
    expect(liveNotif).toContain("canPostPromotedNotifications");
    expect(liveNotif).toContain("hasPromotableCharacteristics");
    expect(liveNotif).toContain("Notification.BubbleMetadata.Builder");
    expect(liveNotif).toContain("Notification.MessagingStyle");
    expect(liveNotif).toContain("ShortcutInfo.Builder");
    expect(liveNotif).toContain(".setLongLived(true)");
    expect(liveNotif).not.toContain("RemoteViews");
    expect(liveNotif).not.toContain("setColorized(");
    expect(liveNotif).not.toContain("setGroupSummary(");

    const bubbleAct = await readFile(join(PHONE_JAVA, "AstraBubbleActivity.java"), "utf8");
    expect(bubbleAct).toContain("FLAG_SECURE");

    const phoneRelay = await readFile(join(PHONE_JAVA, "PhoneWearRelayService.java"), "utf8");
    expect(phoneRelay).toContain("MAX_RELAY_PAYLOAD_BYTES = 65_536");
    expect(phoneRelay).toContain('"pc-only-approval"');
    expect(phoneRelay).toContain("TokenVault.getToken(");
    expect(phoneRelay).toContain("PinnedTls.openPinned(");
    expect(phoneRelay).toContain('"/api/mission/inbox/act"');
    expect(phoneRelay).not.toContain("startForeground(");

    const wearManifest = await readFile(join(WEAR_DIR, "AndroidManifest.xml"), "utf8");
    expect(wearManifest).not.toContain("FOREGROUND_SERVICE");

    const wearRelay = await readFile(join(WEAR_JAVA, "WearPhoneRelayClient.java"), "utf8");
    expect(wearRelay).toContain("openHandoffOnPhone(");
    expect(wearRelay).toContain("relayRecoveryDecision(");
    expect(wearRelay).toContain('"pc-only-approval"');
    expect(wearRelay).toContain("resolveActivity(");
    expect(wearRelay).toContain("MAX_RELAY_PAYLOAD_BYTES = 65_536");
    // Never persist plaintext PTT prompt prose to watch_station.xml SharedPreferences
    expect(wearRelay).toContain("sanitizeEnvelopeForPrefs(");
    expect(wearRelay).toContain('if ("talk".equals(op)) return null;');
    expect(wearRelay).toContain('obj.remove("text");');

    const watchMain = await readFile(join(WEAR_JAVA, "WatchMainActivity.java"), "utf8");
    expect(watchMain).toContain("WearPhoneRelayClient.openHandoffOnPhone(");
    // Exported WatchMainActivity MUST NEVER auto-relay approvals/recoveries from incoming intents
    expect(watchMain).not.toContain("ACTION_RELAY_RECOVERY");
    const handleIntentStart = watchMain.indexOf("private void handleIntent(");
    expect(handleIntentStart).toBeGreaterThan(-1);
    const handleIntentEnd = watchMain.indexOf("public void setAmbientMode(", handleIntentStart);
    expect(handleIntentEnd).toBeGreaterThan(handleIntentStart);
    const handleIntentBody = watchMain.slice(handleIntentStart, handleIntentEnd);
    expect(handleIntentBody).not.toContain("WearPhoneRelayClient.relayRecoveryDecision(");
    expect(handleIntentBody).not.toContain("WearPhoneRelayClient.relayApproval(");
    expect(handleIntentBody).not.toContain("WearPhoneRelayClient.relayPttText(");
    expect(handleIntentBody).not.toMatch(
      /\b(?:answer|sendTextPttAsync|startListening|claimHandoffOnWatch|askToTalk|showCode)\(/,
    );
  });

  it("lets a watch record and send only when it may talk, and only to the PC the words were said to", async () => {
    const main = await watchFile("WatchMainActivity");
    // Not allowed yet: the way to be allowed comes before the microphone is even asked for.
    const press = javaMethod(main, "private void pressTalk()");
    const allowedFirst = press.indexOf("if (talk == Talk.IDLE && !WatchTalk.allowed(this)) {");
    expect(allowedFirst).toBeGreaterThan(-1);
    expect(press.slice(allowedFirst, press.indexOf("return;", allowedFirst))).toContain("askToTalk();");
    expect(press.indexOf("RECORD_AUDIO")).toBeGreaterThan(press.indexOf("return;", allowedFirst));
    expect(javaMethod(main, "private void renderState(")).toContain(
      "if (talk == Talk.LISTENING && !WatchTalk.allowed(this)) talkIs(Talk.IDLE);",
    );
    const written = javaMethod(main, "private void sendTextPttAsync(");
    expect(written.indexOf("if (!WatchTalk.allowed(this)) {")).toBeGreaterThan(-1);
    expect(written.indexOf("if (!WatchTalk.allowed(this)) {")).toBeLessThan(written.indexOf("startSending();"));

    // The PC is noted when the words are given, not when they leave.
    for (const send of ["sendPushToTalkText(this, prompt, pc, id)", "sendPushToTalkAudio(this, wav, pc)"]) {
      const at = main.indexOf(send);
      expect(at, send).toBeGreaterThan(-1);
      const noted = main.lastIndexOf("String pc = WatchStationClient.pairedPc(this);", at);
      const away = main.lastIndexOf("inBackground(", at);
      expect(noted, send).toBeGreaterThan(-1);
      expect(noted, send).toBeLessThan(away);
    }
    const client = await watchFile("WatchStationClient");
    const post = javaMethod(client, "private static PttResult postPttJson(");
    const opened = post.indexOf("WatchPinnedTls.openPinned(");
    for (const refusal of ["if (!fp.equals(pc)) {", "if (talk.isEmpty()) {"]) {
      expect(post.indexOf(refusal), refusal).toBeGreaterThan(-1);
      expect(post.indexOf(refusal), refusal).toBeLessThan(opened);
    }
    // What the PC refused does not go to it by way of the phone.
    expect(javaMethod(client, "static boolean mayGoOverPhone(")).toContain("direct.httpStatus == 0");

    // The phone passes on what the watch said as talk only, and to no other PC.
    const relay = await phoneFile("PhoneWearRelayService");
    const passedOn = javaMethod(relay, "private static String buildTalkJson(");
    expect(passedOn).toContain('.put("talkFor", talkFor)');
    // The PC may have the words from the watch itself already: it knows them by the watch's id.
    expect(passedOn).toContain('.put("id", id)');
    // The watch is told that she has them, and never what she says: nothing to wait for.
    expect(passedOn).toContain('.put("waitForReplyMs", 0)');
    expect(relay).toContain("buildTalkJson(targetId, text, talkFor)");
    expect(relay).toContain('String targetId = env.optString("id", "")');
    const unknown = relay.indexOf("if (!TALK_HASH.matcher(talkFor).matches()) {");
    expect(unknown).toBeGreaterThan(-1);
    expect(unknown).toBeLessThan(relay.indexOf("buildTalkJson("));
    const other = relay.indexOf("!meantFor.equalsIgnoreCase(fingerprint)");
    expect(other).toBeGreaterThan(-1);
    expect(other).toBeLessThan(relay.indexOf("buildTalkJson("));
    const envelope = await watchFile("WearPhoneRelayClient");
    expect(envelope).toContain('.put("pc", pc).put("talkFor", talkFor)');
    // A phone app up to beta 7 knows "ptt" and reads neither of the two: it must not know these words.
    expect(javaMethod(envelope, "static RelayAttempt relayPttText(")).toContain('buildEnvelope("talk", id,');
    expect(relay).toContain('if ("talk".equals(op)) {');
    for (const source of [relay, envelope]) expect(source).not.toMatch(/"ptt"(?:\.equals|,)/);
  });

  it("tells a waiting question on the watch by the number the PC gives it, without an id", async () => {
    const poller = await watchFile("WatchPollerService");
    expect(poller).toContain("? state.pendingApprovalsCount > prevCount");
    expect(poller).toContain(".putInt(WatchStationClient.KEY_LAST_APPROVAL_COUNT, state.pendingApprovalsCount)");
  });

  it("keeps and sends the phone's words only while it belongs to the PC they were given for", async () => {
    const main = await phoneFile("MainActivity");
    // Both ways to leave a PC take away what waits, in one step that nothing comes in between of.
    for (const way of ["void adopt(", "void startOver("]) {
      const start = main.indexOf(way);
      expect(start, way).toBeGreaterThan(-1);
      const body = main.slice(main.indexOf("ForPc.leave(", start), main.indexOf("OfflineTurnQueue.clearAll(this);", start));
      expect(body, way).toMatch(/Outbox\.clear\(prefs\);|prefs\.edit\(\)\.clear\(\)\.apply\(\);/);
    }
    expect(main.match(/OfflineTurnQueue\.clearAll\(/g)).toHaveLength(2);
    // Every place that keeps words after an answer did not come asks first whose they are.
    const talk = await phoneFile("TalkScreen");
    expect(talk.match(/(?<!pc\.whileStill\(\(\) -> )Outbox\.keep\(/g)).toBeNull();
    expect(talk.match(/Outbox\.keep\(/g)).toHaveLength(2);
    // Nor does her page read or change what waits once the phone has left the PC it came from.
    const bridge = main.slice(main.indexOf("private final class Bridge {"), main.indexOf("public boolean canPollAlerts()"));
    expect(bridge).toContain("private final ForPc pc = ForPc.now();");
    expect(bridge.match(/pc\.whileStill\(\(\) -> (?:\w+\[0\] = )?Outbox\.\w+\(/g)).toHaveLength(4);
    expect(bridge.match(/(?<!new )Outbox\.\w+\(/g)).toHaveLength(4);
    for (const file of ["TalkScreen", "OfflineChatScreen", "OfflineSttBridge"]) {
      const source = await phoneFile(file);
      for (const kept of source.matchAll(/OfflineTurnQueue\.enqueue\(/g)) {
        expect(source.slice(kept.index - 80, kept.index), file).toMatch(/pc\.whileStill\(\s*\(\) ->\s*$/);
      }
    }
    expect(await phoneFile("PairingFlow")).toContain("if (other && ForPc.underway() > 0) {");
  });

  it("supports LAN station QR pairing, full-res CameraCaptureProvider, decoupled device token, approval feedback, and offline outbox fallback", async () => {
    const manifest = await readFile(join(PHONE_DIR, "AndroidManifest.xml"), "utf8");
    expect(manifest).toMatch(
      /<provider[^>]*android:name="\.CameraCaptureProvider"[^>]*android:authorities="app\.astranavi\.station\.camera\.provider"[^>]*android:exported="false"[^>]*android:grantUriPermissions="true"/s,
    );

    const provider = await readFile(join(PHONE_JAVA, "CameraCaptureProvider.java"), "utf8");
    expect(provider).toContain('AUTHORITY = "app.astranavi.station.camera.provider"');
    expect(provider).toContain("SAFE_NAME");
    expect(provider).toContain("getCanonicalFile()");
    expect(provider).toContain("ExifInterface");
    expect(provider).toContain("inJustDecodeBounds = true");
    expect(provider).toContain("deleteQuietly(");

    const main = await readFile(join(PHONE_JAVA, "MainActivity.java"), "utf8");
    expect(await phoneFile("PairingFlow")).toContain("handleStationUri(scanned, true)");
    expect(main).toContain("MediaStore.EXTRA_OUTPUT");
    expect(main).toContain("FLAG_GRANT_WRITE_URI_PERMISSION");
    expect(main).toContain("CameraCaptureProvider.decodeAndCompressForUpload(");
    expect(main).toContain("public void setDeviceToken(");
    expect(main).toContain("private void setDeviceTokenNow(");
    expect(main).toContain("R.string.approval_toast_sign_in");
    const offlineChat = await phoneFile("OfflineChatScreen");
    expect(offlineChat).toContain("R.string.offline_queue_for_pc_button");
    expect(offlineChat).toMatch(/R\.string\s*\.offline_model_missing_queue_hint/);
    expect(main.split("\n").length).toBeLessThan(3000);

    // Disabling background alerts must not wipe KEY_ALERT_TOKEN needed by Presence/OfflineSync
    const alertFnStart = main.indexOf("private void setAlertPollingNow(");
    expect(alertFnStart).toBeGreaterThan(-1);
    const alertFnEnd = main.indexOf("private void startVoiceNow(", alertFnStart);
    expect(alertFnEnd).toBeGreaterThan(alertFnStart);
    const alertFnBody = main.slice(alertFnStart, alertFnEnd);
    expect(alertFnBody).not.toContain("TokenVault.clearToken(prefs, KEY_ALERT_TOKEN)");

    // QR scanner must keep cameraCaptureInFlight clean (no CameraCaptureProvider inside launchQrScanner)
    const qrStart = main.indexOf("void launchQrScanner()");
    expect(qrStart).toBeGreaterThan(-1);
    const qrEnd = main.indexOf("consumeValidStepUpNonce(", qrStart);
    expect(qrEnd).toBeGreaterThan(qrStart);
    expect(main.slice(qrStart, qrEnd)).not.toContain("CameraCaptureProvider");

    const receiver = await readFile(join(PHONE_JAVA, "ApprovalActionReceiver.java"), "utf8");
    expect(receiver).toContain("status == 404 || status == 409 || status == 410");
    expect(receiver).toContain("showToast(");
    expect(receiver).toContain("R.string.approval_toast_approved");
    expect(receiver).toContain("R.string.approval_toast_declined");
    expect(receiver).toContain("R.string.approval_toast_verify");
    expect(receiver).toContain("R.string.approval_toast_already_answered");
    expect(receiver).toContain("R.string.approval_toast_unreachable");
    // Original approval notification must stay alive until biometric step-up succeeds in MainActivity.
    expect(receiver).not.toContain("nm.cancel(originalNotifyId)");
    expect(main).toContain("notifyStepUpIncomplete(");
    expect(main).toContain("R.string.approval_toast_stepup_cancelled");
    expect(main).toContain("R.string.approval_toast_stepup_failed");

    const poller = await readFile(join(PHONE_JAVA, "AlertPollerService.java"), "utf8");
    expect(poller).toContain("1000 + ((id.hashCode() & 0x7fffffff) % 100_000_000)");
  });
});
