import { readFileSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The native Android screens (phone and watch): what a person reads and touches. The rules for
 * pinning, tokens and approvals are in androidCompanionSecurity.test.ts.
 */
const APPS = [
  { name: "phone-app", java: "phone-app/java/app/astranavi/station" },
  { name: "wear-app", java: "wear-app/java/app/astranavi/watch" },
] as const;
const LANGUAGES = ["values", "values-ja", "values-zh"] as const;

const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");
/** Every file below, with "/" in its path on Windows too. */
const filesIn = (dir: string): string[] =>
  readdirSync(join(process.cwd(), dir), { recursive: true, encoding: "utf8" }).map(
    (name) => `${dir}/${name.split(sep).join("/")}`,
  );
const javaFiles = (dir: string): string[] => filesIn(dir).filter((name) => name.endsWith(".java"));
const withoutComments = (java: string): string => java.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** name → text of every string and of every form of a plural. */
function texts(xml: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of xml.matchAll(/<string name="([^"]+)"[^>]*>([\s\S]*?)<\/string>/g)) found.set(m[1] ?? "", m[2] ?? "");
  for (const m of xml.matchAll(/<plurals name="([^"]+)">([\s\S]*?)<\/plurals>/g)) {
    for (const item of (m[2] ?? "").matchAll(/<item quantity="([^"]+)">([\s\S]*?)<\/item>/g)) {
      found.set(`${m[1]}#${item[1]}`, item[2] ?? "");
    }
  }
  return found;
}
const slots = (text: string): string[] => [...text.matchAll(/%\d\$[sd]/g)].map((m) => m[0]).sort();

describe.each(APPS)("$name: every text in three languages", ({ name, java }) => {
  const words = LANGUAGES.map((dir) => texts(read(`${name}/res/${dir}/strings.xml`)));
  const [en, ja, zh] = words as [Map<string, string>, Map<string, string>, Map<string, string>];

  it("has the same texts with the same places to fill in, and none is empty or left in English", () => {
    // Names and addresses are the same in every language.
    const own = (text: string): string => text.replace(/%\d\$[sd]|Astra(?: Navi)?|Tailscale|WireGuard|https:\S+/g, "");
    for (const [language, other] of [["ja", ja], ["zh", zh]] as const) {
      // Japanese and Chinese have one form for every number.
      const expected = new Map([...en].filter(([key]) => !key.endsWith("#one")));
      expect([...other.keys()].sort(), language).toEqual([...expected.keys()].sort());
      for (const [key, text] of expected) {
        const theirs = other.get(key) ?? "";
        expect(theirs.trim(), `${language} ${key}`).not.toBe("");
        expect(slots(theirs), `${language} ${key}`).toEqual(slots(text));
        if (/[A-Za-z]{4}/.test(own(text))) {
          expect(theirs, `${language} ${key}`).toMatch(/[\u3040-\u30ff\u4e00-\u9fff]/);
        }
      }
    }
  });

  it("asks for no text that is missing and keeps none that nobody shows", () => {
    const sources = [
      ...javaFiles(java).map(read),
      read(`${name}/AndroidManifest.xml`),
      ...filesIn(`${name}/res`)
        .filter((file) => file.endsWith(".xml") && !file.endsWith("strings.xml"))
        .map(read),
    ].join("\n");
    const used = new Set(
      [...sources.matchAll(/(?:R\s*\.\s*(?:string|plurals)\s*\.\s*|@string\/)([a-z0-9_]+)/g)].map((m) => m[1] ?? ""),
    );
    const known = new Set([...en.keys()].map((key) => key.split("#")[0] ?? key));
    expect([...used].filter((key) => !known.has(key))).toEqual([]);
    expect([...known].filter((key) => !used.has(key))).toEqual([]);
  });

  it("puts no words into a view that do not come from the text files", () => {
    for (const file of javaFiles(java)) {
      const source = withoutComments(read(file));
      const literal =
        /\.(?:setText|setTitle|setHint|setContentTitle|setContentText|setContentDescription|setMessage|setSubtitle|setLabel|announceForAccessibility)\(\s*"(?!https:\/\/")[^"]*[A-Za-z]{2}[^"]*"/;
      expect(source, file).not.toMatch(literal);
      expect(source, file).not.toMatch(/Toast\.makeText\([^;]*"[^"]*[A-Za-z]{2}[^"]*"/);
    }
    const layouts = filesIn(`${name}/res`).filter((file) => /\/res\/layout[^/]*\/.*\.xml$/.test(file));
    if (name === "phone-app") expect(layouts.length).toBeGreaterThan(0);
    for (const file of layouts) {
      expect(read(file), file).not.toMatch(/android:(?:text|hint|contentDescription)="(?![@?"])/);
    }
  });

  it("goes back one page with the phone's own Back, with and without the preview of Android 13+", () => {
    expect(read(`${name}/AndroidManifest.xml`)).toContain('android:enableOnBackInvokedCallback="true"');
    const all = javaFiles(java).map((file) => withoutComments(read(file)));
    expect(all.filter((source) => source.includes(".registerOnBackInvokedCallback(")).length).toBeGreaterThan(0);
    expect(all.filter((source) => source.includes(".unregisterOnBackInvokedCallback(")).length).toBeGreaterThan(0);
    expect(all.some((source) => /public void onBackPressed\(\)/.test(source))).toBe(true);
  });
});

describe("phone notifications", () => {
  const P = APPS[0].java;

  it("all come from one place, with an icon that is a drawing in one colour", () => {
    for (const file of javaFiles(P)) {
      if (file.endsWith("/Notices.java")) continue;
      const source = withoutComments(read(file));
      expect(source, file).not.toMatch(/new Notification\.Builder\(|\.setSmallIcon\(|new Notification\.Action\.Builder\(/);
    }
    expect(read(`${P}/Notices.java`)).toContain(".setSmallIcon(R.drawable.ic_notify)");
    // Android shows only the shape of this icon: a picture with a filled background is a blank square.
    const icon = read("phone-app/res/drawable/ic_notify.xml");
    expect(icon).toContain("<vector");
    expect(new Set([...icon.matchAll(/#[0-9A-Fa-f]{6,8}/g)].map((m) => m[0].toUpperCase())).size).toBe(1);
  });

  it("let nobody say yes on a locked phone, and always let them look", () => {
    const notices = read(`${P}/Notices.java`);
    expect(notices).toMatch(/if \(answers && Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.S\) \{\s*action\.setAuthenticationRequired\(true\);/);
    expect(notices).toMatch(/R\.string\.action_approve,\s*answer\([^)]*true[^)]*\),\s*true\)/);
    expect(notices).toMatch(/R\.string\.action_look, look, false\)/);
    const receiver = read(`${P}/ApprovalActionReceiver.java`);
    const refused = receiver.search(/if \(allow && Notices\.isLocked\(context\)\) \{[^}]*approval_toast_unlock_first[^}]*return;\s*\}/);
    expect(refused).toBeGreaterThan(-1);
    expect(refused).toBeLessThan(receiver.indexOf("openPinned("));
  });
});

describe("phone settings", () => {
  const P = APPS[0].java;

  it("keeps 'only chosen apps, and none chosen' apart from 'every app'", () => {
    const picker = read(`${P}/AppPickerScreen.java`);
    expect(picker).toContain('static final String NONE = "-";');
    expect(picker).toContain("if (chosen.isEmpty()) chosen.add(NONE);");
    // No app can have this name, so that nothing is let through.
    expect("-").not.toMatch(/^[A-Za-z][\w]*(?:\.[A-Za-z][\w]*)*$/);
  });

  it("has a themed launcher icon, and so has the watch", () => {
    for (const { name } of APPS) {
      expect(read(`${name}/res/mipmap-anydpi-v26/ic_launcher.xml`)).toContain("<monochrome ");
      expect(read(`${name}/res/drawable/ic_launcher_monochrome.xml`)).toContain("<vector");
    }
  });
});

/** The body of the method that begins with these words, up to the brace that closes it. */
function method(java: string, start: string): string {
  const from = java.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  let depth = 0;
  for (let at = java.indexOf("{", from); at < java.length; at += 1) {
    if (java[at] === "{") depth += 1;
    else if (java[at] === "}" && --depth === 0) return java.slice(from, at + 1);
  }
  throw new Error(`${start} is not closed`);
}
/** Every one of these is there, one after the other. */
function inOrder(source: string, ...parts: string[]): void {
  let at = 0;
  for (const part of parts) {
    const next = source.indexOf(part, at);
    expect(next, part).toBeGreaterThan(-1);
    at = next + part.length;
  }
}

const phone = (file: string): string => withoutComments(read(`${APPS[0].java}/${file}.java`));

describe("the microphone is on only while the screen says so", () => {
  it("on the watch, where one place changes what Talk is doing", () => {
    const watch = withoutComments(read(`${APPS[1].java}/WatchMainActivity.java`));
    expect(watch.match(/(?<![\w.])talk = /g)).toHaveLength(2);
    expect(watch).toContain("private Talk talk = Talk.IDLE;");
    inOrder(method(watch, "private void talkIs(Talk next)"), "if (next != Talk.LISTENING) voice.stop();", "talk = next;");
    expect(method(watch, "protected void onStop()")).toContain("talkIs(Talk.IDLE)");
  });

  it("on the phone, for a recorded message", () => {
    const talk = phone("TalkScreen");
    inOrder(
      method(talk, "private void to(State next, String said)"),
      "if (state == State.LISTENING && next != State.LISTENING) activity.cancelVoiceNow();",
      "state = next;",
    );
  });

  it("on the phone, for a live conversation that is stopped before it has begun", () => {
    const client = phone("OpusVoiceStreamClient");
    // The end and the start meet at one lock, so that neither can slip past the other.
    const start = method(client, "boolean startMicrophoneCapture()");
    inOrder(start, "synchronized (audioLock)", "if (ended || !active.get()", ".startRecording()");
    inOrder(method(client, "void stop()"), "ended = true;", "stopMicrophoneCapture();");
    inOrder(method(client, "boolean connect("), "if (ended) return false;");
    // Leaving the screen reaches the connection from the moment it is asked for.
    const begin = method(phone("OpusStreamCoordinator"), "static void startStream(");
    inOrder(begin, "activity.stopOpusVoiceStream();", "activity.opusStreamClient = talk.client;", ".start();");
    inOrder(method(phone("MainActivity"), "void stopOpusVoiceStream()"), "opusStreamClient = null;", "client.stop();");
    expect(method(phone("TalkScreen"), "public void hidden()")).toContain("activity.stopOpusVoiceStream();");
  });

  it("and a live conversation can be ended in each of its states", () => {
    const talk = phone("TalkScreen");
    const states: string[] = method(talk, "enum State").match(/\b[A-Z][A-Z_]+\b/g) ?? [];
    const live = states.filter((state) => state.startsWith("LIVE_"));
    expect(live.length).toBeGreaterThan(4);
    // The range from the first to the last of them holds all of them and nothing else.
    expect(states.slice(states.indexOf(live[0] ?? ""))).toEqual(live);
    expect(talk).toContain(`EnumSet.range(State.${live[0]}, State.${live.at(-1)})`);
    expect(talk).toContain("end.setVisibility(LIVE.contains(state) ? View.VISIBLE : View.GONE);");
    expect(method(talk, "private void talkLive()")).not.toMatch(/State\.(?:SENDING|THINKING)/);
  });
});

describe("what a person has written is not lost", () => {
  it("when the PC cannot take it now: every way out of Talk is an answer or the list for the PC", () => {
    const ask = method(phone("TalkScreen"), "private void askInWriting(Outbox.Message message, ForPc pc)");
    const ways = ask.replaceAll("if (!activity.alive()) return;", "").split("return;");
    expect(ways.length).toBeGreaterThan(4);
    for (const way of ways.slice(0, -1)) {
      // The one other way out: the phone went to another PC meanwhile, and these words stay behind.
      expect(way).toMatch(
        /replied\(reply|Outbox\.keep\(activity\.prefs, message\)|leaveForPc\(message, pc\)|if \(!pc\.(?:still\(\)\) |whileStill\([^{]*\) *\{?\s*)$/,
      );
    }
    expect(ways.at(-1)).toContain("State.REPLIED");
    expect(method(phone("TalkScreen"), "private void leaveForPc(")).toContain(
      "if (!pc.whileStill(() -> Outbox.keep(activity.prefs, message))) return;",
    );
    // What is kept has the id it was sent with: the PC may have it although no answer came.
    expect(ask).toContain('.put("id", message.id).put("text", message.text)');
    // The PC itself takes eight seconds to say that the answer comes later. Hung up on before
    // that, she would be asked in vain.
    const [, waits, hangsUp] = /"waitForReplyMs", ([\d_]+)\), ([\d_]+), pc\)/.exec(ask) ?? [];
    expect(Number(hangsUp?.replaceAll("_", ""))).toBeGreaterThan(Number(waits?.replaceAll("_", "")));
  });

  it("when it was spoken: what became of a recording is said as it is, and not as an absent PC", () => {
    const talk = phone("TalkScreen");
    const ask = method(talk, "private void askAloud(byte[] wav, ForPc pc)");
    // A PC that says no is there, and one that has the recording may have understood it.
    inOrder(
      ask,
      "if (reply.refused || reply.sent) {",
      // Typed as well, the same words would be given to her twice.
      "sayInstead(reply.sent ? R.string.ptt_voice_unanswered : reply.why, reply.refused);",
      "return;",
      "markAway(reply.reason)",
      "OfflineSttBridge.handleOfflinePttWav(",
      "sayInstead(R.string.ptt_voice_lost, true);",
    );
    // The PC first has to make out the words, and then says itself that the answer comes later.
    const [, waits, hangsUp] = /"waitForReplyMs", ([\d_]+)\),\s*(?:\/\/.*\s*)?([\d_]+),/.exec(ask) ?? [];
    expect(Number(hangsUp?.replaceAll("_", ""))).toBeGreaterThanOrEqual(2 * Number(waits?.replaceAll("_", "")));
    inOrder(method(talk, "private Reply post("), "out.write(payload);", "sent = true;", "conn.getResponseCode()");
    const refused = method(talk, "static Reply refused(int status, String need)");
    const watch = read(`${APPS[1].java}/WatchStationClient.java`);
    const onWatch = method(watch, "private static int whyNot(int status, String need)");
    for (const [why, onPhone, there] of [
      ['"speech-model".equals(need)', "ptt_voice_no_model", "talk_no_model"],
      ["status == 422", "ptt_voice_unclear", "talk_unclear"],
      ["status == 429", "ptt_voice_too_many", "talk_too_many"],
    ] as const) {
      inOrder(refused, why, `R.string.${onPhone}`);
      inOrder(onWatch, why, `R.string.${there}`);
    }
    // The watch asks once more. Only for words that would be another message does it say so.
    inOrder(
      method(watch, "private static PttResult postPttJson("),
      "if (asked && !again) continue;",
      'boolean unsure = asked && body.has("audioBase64");',
      "unsure ? R.string.talk_unanswered : R.string.problem_no_answer",
    );
  });

  it("when many turns with the phone's own model wait: only those the PC has make room", () => {
    const add = method(phone("OfflineTurnQueue"), "static Turn enqueue(");
    inOrder(add, "all.add(turn);", "all.size() - MAX_TURNS", "if (!oldest.next().synced) continue;", "oldest.remove();");
    expect(add.match(/remove\(/g)).toHaveLength(1);
    // The number under the talk counts also those too far back to be shown.
    expect(phone("OfflineChatScreen")).toContain("int waiting = OfflineTurnQueue.pendingCount(activity);");
  });

  it("when the same PC has a new address or is the first one, and it never goes to another PC", () => {
    const main = phone("MainActivity");
    // Whose PC it is, the certificate says and not the address.
    expect(method(main, "boolean belongsToAnother(String print)")).toContain("return mine != null && !mine.equals(print);");
    const adopt = method(main, "void adopt(String at, String print, String code)");
    inOrder(
      adopt,
      "if (belongsToAnother(print)) {",
      "ForPc.leave(",
      "Outbox.clear(prefs);",
      "OfflineTurnQueue.clearAll(this);",
      // Nor does the phone go on telling what the other PC was working on.
      "CompanionStateStore.forgetPc(this);",
      "belongTo(at, print);",
      "} else {",
      "belongTo(at, print);",
    );
    expect(adopt.match(/Outbox\./g)).toHaveLength(1);
    expect(adopt.match(/clearAll\(/g)).toHaveLength(1);
    expect(adopt.match(/forgetPc\(/g)).toHaveLength(1);
    const belong = method(main, "private void belongTo(String at, String print)");
    inOrder(belong, "if (!isPairedWith(at, print)) {", "putString(KEY_FINGERPRINT, print)");
    expect(belong).not.toMatch(/Outbox\.|clearAll\(/);
    // Both ways of asking say so before the yes, with the number.
    const pairing = phone("PairingFlow");
    for (const question of ["void ask(int before,", "void confirmMeshPairing("]) {
      inOrder(method(pairing, question), "sayWhatChanges(sheet, ", "Ui.pair(activity,");
    }
    const says = method(pairing, "private void sayWhatChanges(");
    inOrder(
      says,
      "if (activity.isPairedWith(at, print)) return;",
      "activity.belongsToAnother(print)",
      "R.string.mesh_confirm_same",
      "activity.waitingForPc()",
      "other ? R.plurals.messages_lost : R.plurals.messages_kept",
    );
    const waiting = method(main, "int waitingForPc()");
    expect(waiting).toContain("nativeOutbox().size()");
    expect(waiting).toContain("OfflineTurnQueue.pendingCount(this)");
  });

  it("when the watch could not send it", () => {
    const watch = withoutComments(read(`${APPS[1].java}/WatchMainActivity.java`));
    expect(method(watch, "private void showWrite(")).toContain("draft");
    expect(method(watch, "private void sent(")).toContain('draft = "";');
    // Sent again, or by way of the phone, it is the same message to the PC.
    const send = method(watch, "private void sendTextPttAsync(");
    inOrder(send, "if (!prompt.equals(outgoing)) {", "newMessageId();", "String id = outgoingId;");
    inOrder(send, "sendPushToTalkText(this, prompt, pc, id)", "relayPttText(this, prompt, pc, id)");
    expect(method(watch, "private void sent(")).toContain('if (words.equals(outgoing)) outgoing = "";');
    // Given up and written anew it is another one, or the PC would answer the first again.
    inOrder(
      method(watch, "LinearLayout open(Page next, Runnable back)"),
      "draft = writing.getText().toString();",
      'if (!draft.trim().equals(outgoing)) outgoing = "";',
    );
  });

  it("when the phone is turned, or the same screen is asked for again", () => {
    const fold = method(phone("Ui"), "static final class Fold");
    expect(fold).toContain("setId(title);");
    inOrder(fold, "onSaveInstanceState()", "putBoolean(OPEN, isOpen())", "onRestoreInstanceState(", "getBoolean(OPEN)");
    const main = phone("MainActivity");
    for (const [ask, screen] of [["showNativePtt", "TalkScreen"], ["showOfflineChat", "OfflineChatScreen"]]) {
      inOrder(method(main, `void ${ask}(String words)`), `top instanceof ${screen}`, ".add(words)", `else open(new ${screen}(`);
    }
  });
});

describe("the phone's screens hold when things happen around them", () => {
  it("listens to the network only once there is a screen to tell", () => {
    const create = method(phone("MainActivity"), "protected void onCreate(");
    inOrder(create, "root = ", "screens = new ScreenStack(", "registerPresenceMonitors();");
    expect(create.match(/registerPresenceMonitors\(\)/g)).toHaveLength(1);
  });

  it("does not open her page again and again by itself when it is the page that fails", () => {
    const problem = phone("ProblemScreen");
    expect(problem.match(/showStationThatAnswers\(\)/g)).toHaveLength(1);
    expect(problem).toMatch(/if \(there && onTop && \(byHand \|\| !waits\)\) \{\s*activity\.showStationThatAnswers\(\);/);
    // The network that comes back is not put off by the answer to a question asked before it.
    expect(problem).toContain("if (onTop && !due) knockIn(AGAIN_MS);");
    // A PC that was away in between is waited for as before.
    expect(problem).toMatch(/if \(!there && waits\) \{\s*waits = false;/);
    expect(method(phone("MainActivity"), "private void showProblem(")).toContain("boolean waits = pcAnswered && !held;");
  });

  it("never takes the apps out from under the list that shows them", () => {
    const picker = phone("AppPickerScreen");
    expect(picker).not.toContain("apps = null");
    // The field and the one place that fills it, which tells the list at once.
    expect(picker.match(/(?<![\w.])apps = /g)).toHaveLength(2);
    expect(picker).toMatch(/apps = sorted;\s*rows\.notifyDataSetChanged\(\);/);
  });

  it("brings the chosen apps back after 'every app'", () => {
    const every = method(phone("AppPickerScreen"), "static void hearEvery(");
    inOrder(every, "if (every)", "KEY_CHOSEN_BEFORE", "else", "read(activity, KEY_CHOSEN_BEFORE)", "chosen.add(NONE)");
    // Kept for this page alone: what is forwarded is decided by the two lists as before.
    expect(phone("AstraNotificationListenerService")).not.toMatch(/chosen_before/i);
  });
});

describe("first set-up", () => {
  it("asks for the code when a PC that was found can only be reached through a VPN, and says so", () => {
    const setup = phone("SetupScreen");
    expect(setup).toContain("view -> pick(pc.getKey())");
    expect(method(setup, "private void pick(String at)")).toMatch(
      /requiresExplicitPinAuthority\(at\)\) activity\.pairing\.askForCode\(\);\s*else connect\(at\);/,
    );
    const sheet = method(phone("PairingFlow"), "void askForCode()");
    inOrder(sheet, "R.string.code_needed_title", "R.string.code_needed_words", "activity.showSheet(", "activity.launchQrScanner();");
    // Nothing is connected to from here: the certificate comes with the code.
    expect(sheet).not.toMatch(/connect\(|connectUnpinned|adopt/);
    // Typed by hand, such an address is refused as before.
    inOrder(method(setup, "private void connect(String typed)"), "requiresExplicitPinAuthority(at)", "return;", "activity.connectUnpinned(at);");
  });

  it("takes the PC's address on the home network before the one of a VPN, and none that is not private", () => {
    const where = method(phone("SetupScreen"), "private static String whereIs(");
    inOrder(
      where,
      "getHostAddresses()",
      "if (!MainActivity.isHomeAddress(at)) continue;",
      "if (!PrivateMeshValidator.requiresExplicitPinAuthority(at)) return at;",
      "return behindVpn;",
    );
  });

  it("leads from the scanner to the plain address field, and to the fingerprint only when that is needed", () => {
    expect(phone("MainActivity")).toMatch(/resultCode == QrScannerActivity\.RESULT_TYPE\) \{\s*pairing\.typeInstead\(\);/);
    inOrder(
      method(phone("PairingFlow"), "void typeInstead()"),
      "top instanceof ConnectionScreens.Away",
      "getString(MainActivity.KEY_FINGERPRINT, null) == null",
      "SetupScreen setup = activity.setupScreen();",
      "while (activity.screens.top() != setup) activity.screens.back();",
      "setup.type();",
      "new ConnectionScreens.Away(activity)",
    );
    inOrder(method(phone("SetupScreen"), "void type()"), "ways.open(true);", "Ui.type(address.input);");
    inOrder(method(phone("ConnectionScreens"), "void type()"), "byHandFold.open(true);", "Ui.type(addressField.input);");
  });
});

describe("Talk", () => {
  it("offers holding the button only where holding it does something", () => {
    const talk = phone("TalkScreen");
    expect(method(talk, "private boolean touched(")).toContain("if (live || !button.isEnabled()) return false;");
    const paint = method(talk, "private void paint()");
    expect(paint).toContain("int start = live ? R.string.ptt_live_start_button : R.string.ptt_hold_voice_button;");
    expect(paint.match(/ptt_hold_voice_button/g)).toHaveLength(1);
    expect(paint.match(/below = start;/g)).toHaveLength(2);
    expect(texts(read("phone-app/res/values/strings.xml")).get("ptt_live_start_button")).not.toMatch(/hold/i);
  });

  it("shows what she said in a live conversation as soon as the PC sends it, and keeps it afterwards", () => {
    const client = phone("OpusVoiceStreamClient");
    inOrder(client, '"reply-end".equals(type)', "listener.onTurnComplete(", 'obj.optString("transcript", "")', 'obj.optString("reply", "")');
    expect(method(phone("OpusStreamCoordinator"), "public void onTurnComplete(")).toContain("watcher.answered(heard, reply)");
    const talk = phone("TalkScreen");
    inOrder(
      method(talk, "public void answered(String heard, String reply)"),
      "if (!reply.isEmpty() || state == State.LIVE_SPEAKING)",
      "to(State.LIVE_DONE, reply);",
      "heard.isEmpty()",
      "to(State.LIVE_QUIET, activity.getString(R.string.ptt_voice_unclear));",
      "to(State.LIVE_DONE, activity.getString(R.string.ptt_heard_you));",
    );
    // The end of the connection, wanted or not, takes no answer off the screen.
    const stream = method(talk, "public void stream(");
    expect(stream).toContain("if (!keepAnswer()) to(State.READY, activity.getString(R.string.ptt_unreachable));");
    expect(stream).toContain('if (!keepAnswer() && state != State.READY) to(State.READY, "");');
    inOrder(method(talk, "private boolean keepAnswer()"), "state != State.LIVE_DONE || words.isEmpty()", "to(State.REPLIED, words);");
  });

  it("reads an answer aloud only while the app is on the screen, and Talk is the page that is open", () => {
    const talk = phone("TalkScreen");
    expect(talk.match(/speakIfAllowed\(/g)).toHaveLength(1);
    expect(method(talk, "private void readAloud(String reply)")).toContain("if (activity.screens.top() == this)");
    const helper = phone("PttSpeechHelper");
    expect(helper).toContain("private boolean inFront;");
    inOrder(method(helper, "boolean speakIfAllowed("), "if (!inFront) {", "return false;", "dispatchLocked(clean);", "pendingUtterance = clean;");
    inOrder(method(helper, "void setInFront(boolean on)"), "inFront = on;", "if (!on) stop();");
    const main = phone("MainActivity");
    expect(method(main, "protected void onStart()")).toContain("pttSpeechHelper.setInFront(true);");
    expect(method(main, "protected void onStop()")).toContain("pttSpeechHelper.setInFront(false);");
  });
});

describe("the home screen widget", () => {
  const layout = read("phone-app/res/layout/astra_status_widget.xml");
  const provider = withoutComments(read(`${APPS[0].java}/AstraStatusWidgetProvider.java`));
  const dp = (text: string, name: string): number => Number(new RegExp(`android:${name}="(\\d+)dp"`).exec(text)?.[1]);

  it("gives its buttons 48 dp before the words get anything", () => {
    const [above = "", buttons = ""] = layout.split(/(?=<LinearLayout[^>]*android:layout_height="48dp")/);
    expect(buttons).toContain("@+id/widget_btn_open");
    expect(buttons).toContain("@+id/widget_btn_talk");
    expect(buttons.match(/<TextView[^>]*android:layout_height="match_parent"/g)).toHaveLength(2);
    expect(buttons.match(/android:autoSizeTextType="uniform"/g)).toHaveLength(2);
    expect(above).toMatch(/<LinearLayout[^>]*android:layout_height="0dp"\s*android:layout_weight="1"/);
    expect(above).not.toContain("<Button");
  });

  it("knows how much of its height the words have", () => {
    const root = /<LinearLayout[\s\S]*?>/.exec(layout)?.[0] ?? "";
    const gap = dp(layout.slice(layout.indexOf('android:layout_height="48dp"')), "layout_marginTop");
    const sum = /ABOVE_AND_BELOW = ([^;]+);/.exec(provider)?.[1]?.split("+").map((part) => Number.parseFloat(part)) ?? [];
    expect(sum).toEqual([dp(root, "paddingTop"), gap, 48, dp(root, "paddingBottom")]);
    expect(provider).toContain("public void onAppWidgetOptionsChanged(");
    // In dp: the phone's large type is counted in already, and must not be counted twice.
    expect(provider.match(/setTextViewTextSize\(/g)).toHaveLength(2);
    expect(provider.match(/setTextViewTextSize\([^)]*TypedValue\.COMPLEX_UNIT_DIP/g)).toHaveLength(2);
  });
});

describe("the small talk widget", () => {
  const layout = read("phone-app/res/layout/voice_widget.xml");
  const provider = withoutComments(read(`${APPS[0].java}/VoiceWidgetProvider.java`));
  const view = (id: string): string => new RegExp(`<(?:Text|Image)View[^>]*@\\+id/${id}"[^>]*>`).exec(layout)?.[0] ?? "";

  it("ends a line that is too long with an ellipsis, in a size that can be read", () => {
    const title = view("widget_title");
    expect(title).toContain('android:ellipsize="end"');
    expect(title).toContain('android:maxLines="2"');
    // In dp: with the phone's large type the smallest size would grow until nothing fits.
    expect(title).toMatch(/autoSizeMinTextSize="1[2-9]dp"/);
  });

  it("gives the words the room of her face and of the button's word where it is narrow", () => {
    expect(view("widget_action_mic")).toContain('android:contentDescription="@string/widget_talk_label"');
    expect(view("widget_action_mic")).toMatch(/layout_width="48dp"\s+android:layout_height="48dp"/);
    expect(provider).toContain("boolean narrow = width < WITHOUT_LINE_DP + LINE_DP * text;");
    for (const [id, when] of [
      ["widget_voice_face", "narrow ? View.GONE : View.VISIBLE"],
      ["widget_action", "narrow ? View.GONE : View.VISIBLE"],
      ["widget_action_mic", "narrow ? View.VISIBLE : View.GONE"],
    ]) {
      expect(provider, id).toContain(`views.setViewVisibility(R.id.${id}, ${when});`);
    }
    // Both buttons start talking, and a widget that is made wider is drawn anew.
    expect(provider.match(/setOnClickPendingIntent\(R\.id\.widget_action(?:_mic)?, talkPending\)/g)).toHaveLength(2);
    expect(provider).toContain("public void onAppWidgetOptionsChanged(");
  });
});

describe("a page that the person has open", () => {
  it("is not closed by an answer that did not come, or by a second address", () => {
    expect(method(phone("MainActivity"), "SetupScreen setupScreen()")).toContain("screens.find(SetupScreen.class)");
    const setup = phone("SetupScreen");
    expect(setup).toContain("if (!at.equals(connecting)) activity.connectUnpinned(at);");
    expect(setup).toContain("if (activity.screens.top() == this) activity.screens.redraw();");
    expect(setup.match(/activity\.screens\.redraw\(\)/g)).toHaveLength(1);
  });

  it("does not go on saying that it listens after it was left", () => {
    expect(method(phone("TalkScreen"), "public void hidden()")).toContain("to(State.READY, \"\")");
  });
});

describe("questions that decide something", () => {
  it("promises no command on a watch, which has no session to be given one with", () => {
    // Being allowed to talk is no session. The day the watch gets one, these texts are to say
    // what it shows then.
    const kept = javaFiles(APPS[1].java).flatMap((file) =>
      [...withoutComments(read(file)).matchAll(/WatchTokenVault\s*\.putToken\(([^;]*);/g)].map((m) => m[1] ?? ""),
    );
    expect(kept.length).toBeGreaterThan(0);
    for (const call of kept) expect(call).not.toContain("KEY_SESSION");
    const told = [
      /- \*\*Watch app:\*\* You can talk[^\n]*/.exec(read("CHANGELOG.md"))?.[0],
      /\| \*\*Wear OS Watch Station\*\*[^\n]*/.exec(read("docs/CAPABILITIES.md"))?.[0],
      /\| CLM-91 \|[^\n]*/.exec(read("docs/CLAIMS.md"))?.[0],
    ];
    for (const text of told) {
      expect(text).toMatch(/sends? (?:you|the person) to (?:your|the) phone/);
      expect(text).not.toMatch(/page per question with the whole command|with the whole command before the answers/);
      // And that nobody can talk from it before this was allowed on the phone.
      expect(text).toMatch(/allow[\s\S]*on (?:your|a|the) (?:signed-in )?phone/);
    }
  });

  it("take no touch that comes through another app's window, on the phone and on the watch", () => {
    const ui = read(`${APPS[0].java}/Ui.java`);
    const sheet = ui.slice(ui.indexOf("static Dialog sheet("), ui.indexOf("dialog.setContentView(scroll);"));
    expect(sheet).toContain("scroll.setFilterTouchesWhenObscured(true);");
    const pairing = withoutComments(read(`${APPS[0].java}/PairingFlow.java`));
    expect(pairing).toContain("activity.showSheet(sheet, false)");
    expect(pairing).not.toMatch(/new (?:AlertDialog|Dialog)\b/);
    expect(read(`${APPS[1].java}/WatchMainActivity.java`)).toContain("scroll.setFilterTouchesWhenObscured(true);");
  });

  it("the emulator script looks for texts that the apps still have", () => {
    const script = read("scripts/test-android-companion.ts");
    const asked = [...script.matchAll(/\b(phoneWords|watchWords)\("([a-z0-9_]+)"/g)];
    expect(asked.length).toBeGreaterThan(40);
    for (const [, app, key] of asked) {
      const known = texts(read(`${app === "phoneWords" ? "phone-app" : "wear-app"}/res/values/strings.xml`));
      expect(known.has(key ?? ""), `${app} ${key}`).toBe(true);
    }
  });
});
