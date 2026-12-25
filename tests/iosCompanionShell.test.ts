/**
 * The iPhone, iPad and Apple Watch apps, read as source: there is no Swift toolchain here, so
 * nothing is compiled. The scripts the app puts into the Station's page are lifted out of the
 * Swift and run, the pairing codes are held against the desktop that makes them, and the
 * choices a compiler can't see (what Double Tap may do, which build steps CI has) are pinned.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

import { buildPairingUri, parsePairingUri } from "../src/core/qrCode.ts";
import { stationPage } from "../src/core/stationPage.ts";

const IOS = join(import.meta.dirname, "..", "ios-app");
const swift = (target: string, file: string): Promise<string> =>
  readFile(join(IOS, "Sources", target, file), "utf8");
const core = (file: string): Promise<string> => swift("AstraStationCore", file);
const app = (file: string): Promise<string> => swift("AstraStation", file);
const watch = (file: string): Promise<string> => swift("AstraWatchStation", file);
const filesOf = async (target: string): Promise<string[]> =>
  (await readdir(join(IOS, "Sources", target))).filter((name) => name.endsWith(".swift"));

/** The text of the multi-line string literal that follows `opening`, with its parts filled in. */
function lift(source: string, opening: string, parts: Record<string, string>): string {
  const from = source.indexOf(opening);
  if (from < 0) throw new Error(`no "${opening}"`);
  const body = /"""\n([\s\S]*?)\n\s*"""/.exec(source.slice(from))?.[1];
  if (body === undefined) throw new Error(`no string literal after "${opening}"`);
  const filled = body.replace(/\\\((\w+)\)/g, (_all, name: string) => {
    const part = parts[name];
    if (part === undefined) throw new Error(`nothing to put in for \\(${name})`);
    return part;
  });
  return filled.replaceAll("\\\\", "\\");
}

interface Told {
  [handler: string]: unknown[];
}

function pageWorld(
  place: { protocol: string; hostname: string; port: string },
  kept: Map<string, string>,
) {
  const told: Told = {};
  const handler = (name: string) => ({
    postMessage: (message: unknown) => {
      (told[name] ??= []).push(JSON.parse(JSON.stringify(message)));
    },
  });
  const window: Record<string, unknown> = {
    webkit: {
      messageHandlers: {
        astraSession: handler("astraSession"),
        astraCompanion: handler("astraCompanion"),
      },
    },
  };
  const localStorage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  };
  const context = vm.createContext({ window, location: place, localStorage });
  return { told, window, run: (script: string): unknown => vm.runInContext(script, context) };
}

describe("what the iPhone app puts into the Station's page", () => {
  const TOKEN = "a".repeat(43);
  const KEY = "aichan.station.token";

  async function seedFor(host: string, port: string): Promise<string> {
    return lift(await core("StationCompanionBridge.swift"), "func seedScript(", {
      key: JSON.stringify(KEY),
      token: JSON.stringify(TOKEN),
      host: JSON.stringify(host),
      port: JSON.stringify(port),
    });
  }

  it("gives the page its pairing back, on the paired PC's own page only", async () => {
    const script = await seedFor("192.168.1.20", "47821");
    const here = { protocol: "https:", hostname: "192.168.1.20", port: "47821" };

    const kept = new Map<string, string>();
    pageWorld(here, kept).run(script);
    expect(kept.get(KEY)).toBe(TOKEN);

    for (const elsewhere of [
      { ...here, protocol: "http:" },
      { ...here, hostname: "192.168.1.21" },
      { ...here, port: "8443" },
      { ...here, port: "" },
    ]) {
      const nothing = new Map<string, string>();
      pageWorld(elsewhere, nothing).run(script);
      expect([...nothing], JSON.stringify(elsewhere)).toEqual([]);
    }
  });

  it("knows an IPv6 address and the usual port, and leaves a newer pairing alone", async () => {
    const script = await seedFor("fd7a::1", "443");
    const kept = new Map<string, string>();
    pageWorld({ protocol: "https:", hostname: "[FD7A::1]", port: "" }, kept).run(script);
    expect(kept.get(KEY)).toBe(TOKEN);

    const newer = new Map([[KEY, "newer"]]);
    pageWorld({ protocol: "https:", hostname: "[fd7a::1]", port: "" }, newer).run(script);
    expect(newer.get(KEY)).toBe("newer");
  });

  it("is the key the page itself looks under, and the calls the page makes", async () => {
    expect(await core("StationPageBridge.swift")).toContain(`tokenStorageKey = "${KEY}"`);
    const page = stationPage("testnonce123456789");
    expect(page).toContain(KEY);
    // Without these calls the app would never learn of a new pairing, or show its settings.
    expect(page).toMatch(/app\.setDeviceToken\(/);
    expect(page).toMatch(/app\.openCompanionSettings\(\)/);
  });

  it("adds its calls to the object of the sign-in script, and nothing without it", async () => {
    const source = await core("StationCompanionBridge.swift");
    const script = lift(source, "public static let script =", { handlerName: "astraCompanion" });
    const place = { protocol: "https:", hostname: "192.168.1.20", port: "47821" };

    const without = pageWorld(place, new Map());
    without.run(script);
    expect(without.window.AstraNaviApp).toBeUndefined();

    const world = pageWorld(place, new Map());
    const app = {} as Record<string, (value?: unknown) => void>;
    world.window.AstraNaviApp = app;
    world.run(script);
    app.setDeviceToken?.(TOKEN);
    app.setDeviceToken?.("");
    app.openCompanionSettings?.();
    app.notifyPttState?.("listening");
    app.notifyPttState?.(7);
    expect(world.told.astraCompanion).toEqual([
      { kind: "token", token: TOKEN },
      { kind: "token", token: "" },
      { kind: "settings" },
      { kind: "voice", state: "listening" },
      { kind: "voice", state: "" },
    ]);
  });

  it("claims she is listening only when the page says so", async () => {
    const script = lift(await core("StationCompanionBridge.swift"), "startTalkingScript =", {});
    const ask = (bridge: unknown): unknown => {
      const world = pageWorld({ protocol: "https:", hostname: "h", port: "" }, new Map());
      if (bridge !== undefined) world.window.AstraStationBridge = bridge;
      return world.run(script);
    };
    expect(ask({ startTalking: () => true })).toBe(true);
    expect(ask({ startTalking: () => "yes" })).toBe(false);
    expect(
      ask({
        startTalking: () => {
          throw new Error("no microphone");
        },
      }),
    ).toBe(false);
    expect(ask({})).toBe(false);
    expect(ask(undefined)).toBe(false);

    // Where talking is offered, nothing is known of the page yet: the words promise only that
    // one can talk there.
    const intents = await app("AstraAppIntents.swift");
    const talk = /struct StartVoicePttIntent[\s\S]*?\n\}\n/.exec(intents)?.[0] ?? "";
    const widget = await app("AstraStatusWidget.swift");
    const control = /struct AstraQuickVoiceControl[\s\S]*?\n\}\n/.exec(widget)?.[0] ?? "";
    const home = await app("AstraStationApp.swift");
    const hints = /private func talkIfAsked\(\) \{[\s\S]*?\n {4}\}\n/.exec(home)?.[0] ?? "";
    for (const place of [talk, control, hints]) {
      const words = [...place.matchAll(/"([^"\\]+)"/g)].map((found) => found[1]).join("\n");
      expect(words).toMatch(/talk to her/);
      expect(words).not.toMatch(/\blistens?\b|\blistening\b/);
    }
  });
});

describe("pairing codes, made by the desktop and read by the iPhone", () => {
  interface Codes {
    fingerprint: string;
    accepted: { address: string; code: string; uri: string }[];
    refused: { why: string; uri: string }[];
  }

  it("are the same on both sides", async () => {
    const file = join(IOS, "Tests", "AstraStationCoreTests", "Fixtures", "pairing-links.json");
    const codes = JSON.parse(await readFile(file, "utf8")) as Codes;
    expect(codes.accepted.length).toBeGreaterThan(0);
    for (const { address, code, uri } of codes.accepted) {
      expect(buildPairingUri({ address, fingerprint: codes.fingerprint, code })).toBe(uri);
      expect(parsePairingUri(uri)).toEqual({ at: address, fp: codes.fingerprint, code });
    }
    for (const { why, uri } of codes.refused) {
      expect(() => parsePairingUri(uri), why).toThrow();
    }
  });
});

describe("the iPhone and iPad app", () => {
  it("asks before it pairs, checks the certificate, and hands the code in once", async () => {
    const pairing = await core("StationPairing.swift");
    expect(pairing).toContain('"/pair"');
    // No credentials travel with a code: there are none yet, or they are another PC's.
    expect(pairing.replace(/^\s*\/\/.*$/gm, "")).not.toMatch(/"Authorization"|"X-Session"/);

    const model = await app("StationPairingModel.swift");
    const read = /func read\(_ text: String\) \{[\s\S]*?\n {4}\}\n/.exec(model)?.[0] ?? "";
    expect(read).toContain("question = .link(link)");
    expect(read).not.toMatch(/client\.|store\.|Task/);

    const home = await app("AstraStationApp.swift");
    // A link that comes while the phone is locked waits until its owner has unlocked it.
    expect(home).toMatch(/guard sheet == nil, isUnlocked \|\| !isPaired, let link = heldLink/);
    // One PC's token and unlock key are never for the next, also when the app has forgotten the
    // one before (deleted and installed again: the Keychain stays).
    expect(model).toMatch(
      /if current != pin \{\s*await BiometricStepUpManager\.shared\.purgeUnlockKey\(\)\s*await store\.forget\(\)/,
    );
    const view = await app("StationWebView.swift");
    expect(view).toContain(
      "StationCredentialStore.deviceToken(for: pin, in: KeychainSecretStore())",
    );
    for (const [target, file] of [
      ["AstraStation", "StationWebView.swift"],
      ["AstraStation", "AstraStationApp.swift"],
      ["AstraWatchStation", "WatchStationView.swift"],
    ] as const) {
      expect(await swift(target, file), file).not.toContain(
        "StationCredentialStore.deviceTokenName",
      );
    }
    // Messages that wait for the PC before are not sent to the next one, and the question says so.
    expect(model.match(/await dropMessages\(for: current, unlessItIs: /g)).toHaveLength(2);
    expect(await app("StationStateViews.swift")).toContain("delete the messages that wait for it");
  });

  it("forgets a PC with everything it knew of it", async () => {
    const home = await app("AstraStationApp.swift");
    const forget = /private func forgetThisPC\(\) \{[\s\S]*?\n {4}\}\n/.exec(home)?.[0] ?? "";
    for (const part of [
      "purgeUnlockKey()",
      "StationCredentialStore.shared.forget()",
      "await outbox.removeAll()",
      "presence.enabled = false",
      "dropWhatThePCSaid()",
      'stationUrlString = ""',
      'stationCertSha256 = ""',
      "pageNumber += 1",
      "pushForget()",
    ]) {
      expect(forget, part).toContain(part);
    }
    // The watch takes an empty address, and another PC, as the end of the pairing.
    const pairing = await core("WatchPairing.swift");
    expect(pairing).toMatch(
      /isOver = await store\.follow\(address: address, pinHex: pinHex\)\s*if isOver \{\s*await outbox\.removeAll\(\)/,
    );
    expect(pairing).toContain('public static let none = [addressKey: "", pinKey: ""]');
  });

  it("tells the watch about a new or ended pairing at once, and the watch follows", async () => {
    const home = await app("AstraStationApp.swift");
    const body = (name: string): string =>
      new RegExp(`func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`).exec(home)?.[0] ?? "";
    // Replaced, forgotten in the settings, forgotten on the page, and once more at a start.
    expect(body("pair")).toMatch(/pageNumber \+= 1[\s\S]*tellTheWatch\(\)/);
    expect(body("tellTheWatch")).toContain(
      "PhoneWatchRelay.shared.pushPairing(address: address, pin: pin)",
    );
    expect(body("start")).toContain("tellTheWatch()");
    // iOS takes a context only while the session with the watch is open: said later then.
    expect(body("tellWhatIsUntold")).toMatch(
      /guard session\.activationState == \.activated else \{ return \}[\s\S]*untold = nil/,
    );
    expect(home).toMatch(/activationDidCompleteWith activationState[^{]*\{\s*tellWhatIsUntold\(\)/);
    // The way in to a PC travels in the live message only, never in the context iOS keeps.
    expect(home.match(/updateApplicationContext\(/g)).toHaveLength(1);
    expect(body("tellWhatIsUntold")).toContain("try? session.updateApplicationContext(context)");
    expect(await core("WatchPairing.swift")).toContain(
      "return [addressKey: text, pinKey: pin.hex]",
    );

    const view = await watch("WatchStationView.swift");
    const taken = view.slice(view.indexOf("private func applyContext("));
    expect(taken).toMatch(
      /await before\?\.value\s*let isOver = await news\.apply\(to: \.shared, outbox: \.shared\)\s*if isOver \|\| news\.ends\(\.load\(\)\) \{ WatchFaceNews\.forget\(\) \}[\s\S]*post\(name: \.astraPairingWasSaid/,
    );
    expect(view).toMatch(
      /publisher\(for: \.astraPairingWasSaid\)\) \{ _ in\s*Task \{ await model\.pairingWasSaid\(\) \}/,
    );
    // The face says whose news it shows: after a new start nothing else may know that PC.
    const face = /private func keep\([\s\S]*?\n {4}\}\n/.exec(view)?.[0] ?? "";
    expect(face).toMatch(/news\.station = station\.pin\?\.hex\s*news\.save\(\)/);
    expect(view.match(/\bkeep\(CompanionWidgetSnapshot\([^\n]*, from: station\)/g)).toHaveLength(2);
    const follow =
      /private func followPairing\(\) async \{[\s\S]*?\n {4}\}\n/.exec(view)?.[0] ?? "";
    // What the iPhone passed on goes also when the watch knew no PC until then: it may be of one
    // the iPhone has left. What the person began meanwhile, a recording above all, stays then.
    const [always = "", ofAnother = ""] = follow.split("guard before.pin != nil else { return }");
    expect(always).toContain("forgetWhatThePCSaid()");
    for (const begun of ["audio.", "quickPrompt", "bannerMessage"]) {
      expect(always, begun).not.toContain(begun);
    }
    for (const part of [
      "WatchFaceNews.forget()",
      "bannerMessage = nil",
      'quickPrompt = ""',
      "if audio.isRecording { _ = audio.stopRecording() }",
    ]) {
      expect(ofAnother, part).toContain(part);
    }
    const forget =
      /private func forgetWhatThePCSaid\(\) \{[\s\S]*?\n {4}\}\n/.exec(view)?.[0] ?? "";
    for (const part of [
      "state = nil",
      "pendingHandoff = nil",
      "claimedHandoffSummary = nil",
      "lastTranscript = nil",
      "lastReply = nil",
      "audio.stopSpeaking()",
    ]) {
      expect(forget, part).toContain(part);
    }
    expect(forget).not.toMatch(/stopRecording|quickPrompt/);
  });

  it("treats a pairing that ends on the page as one that ends in the settings", async () => {
    const home = await app("AstraStationApp.swift");
    const said = /private func pageSaid\([\s\S]*?\n {4}\}\n/.exec(home)?.[0] ?? "";
    const unpaired = said.slice(said.indexOf("case .unpaired:"));
    expect(unpaired).toContain("dropWhatThePCSaid()");
    expect(unpaired).toContain("await outbox.removeAll()");
    expect(unpaired).toContain("PhoneWatchRelay.shared.pushForget()");
    const drop = /private func dropWhatThePCSaid\(\) \{[\s\S]*?\n {4}\}\n/.exec(home)?.[0] ?? "";
    for (const part of [
      "continuity.forget()",
      "presence.forgetAnswers()",
      "CompanionWidgetSnapshot(displayStatus: .offline).save()",
      "endCurrentActivity()",
    ]) {
      expect(drop, part).toContain(part);
    }
    // The page of a PC that is not the paired one any more ends nothing and signs nobody in.
    const view = await app("StationWebView.swift");
    expect(view).toMatch(
      /guard await StationCredentialStore\.shared\.forget\(from: from\) else \{ return \}/,
    );
    expect(view).toMatch(
      /let isIn = await StationCredentialStore\.shared\.take\(handOver, from: from\)\s*if isIn \{ then\(\) \}/,
    );
  });

  it("binds what is asked, answered and kept to one pairing", async () => {
    // Nothing the app or the watch sends or keeps goes through the store itself, which would
    // give it to whichever PC is paired by then.
    const places: [string, string[]][] = [
      ["AstraStation", await filesOf("AstraStation")],
      ["AstraWatchStation", await filesOf("AstraWatchStation")],
    ];
    let kept = 0;
    for (const [target, files] of places) {
      for (const file of files) {
        const source = await swift(target, file);
        expect(source, file).not.toMatch(
          /using: (?:StationCredentialStore\.shared|credentialStore|store)\s*[,)]/,
        );
        expect(source, file).not.toMatch(/fallbackOutbox: (?!nil)/);
        for (const [call] of source.matchAll(
          /await (?:\w+|OfflineOutboxQueue\.shared)\.(?:enqueue\w*|tell)\([^\n]*/g,
        )) {
          expect(call, file).toContain("for: station)");
          kept += 1;
        }
      }
    }
    expect(kept).toBeGreaterThan(6);

    // Whoever shows an answer, keeps it or goes on with it asks again after it whether the
    // pairing is still the same.
    const askers: [string, string, RegExp, RegExp][] = [
      [
        "AstraStation",
        "CompanionContinuityModel.swift",
        /await client\.\w+\(/g,
        /await station\.isCurrent/g,
      ],
      [
        "AstraStation",
        "PresenceReporter.swift",
        /await client\.report\(/g,
        /await station\.isCurrent/g,
      ],
      [
        "AstraStation",
        "AstraStationApp.swift",
        /await (?:client|queue)\.\w+\([^\n]*using:/g,
        /await station\.isCurrent/g,
      ],
      [
        "AstraStation",
        "AstraAppIntents.swift",
        /await client\.\w+\(/g,
        /await station\.isCurrent/g,
      ],
      [
        "AstraWatchStation",
        "WatchStationView.swift",
        /await (?:(?:approvalClient|pttController)\.\w+|outbox\.(?:enqueue\w*|flush)|relay)\(/g,
        /await (?:goesOn|lasts)\(station\)/g,
      ],
    ];
    const lastOf = (body: string, what: RegExp): number =>
      Math.max(-1, ...[...body.matchAll(what)].map((found) => found.index));
    for (const [target, file, asks, compares] of askers) {
      const functions = [
        ...(await swift(target, file)).matchAll(/^ {4}(?:\w+ )*func (\w+)\([\s\S]*?\n {4}\}\n/gm),
      ].filter(([body]) => lastOf(body, asks) >= 0);
      expect(functions.length, file).toBeGreaterThan(0);
      for (const [body, name] of functions) {
        expect(lastOf(body, compares), `${file} ${name}`).toBeGreaterThan(lastOf(body, asks));
      }
    }

    // On the watch the phone is told which PC it is for.
    const view = await watch("WatchStationView.swift");
    const clip = /func sendVoiceClip\([\s\S]*?\n {4}\}\n/.exec(view)?.[0] ?? "";
    expect(clip.indexOf("let station = self.station")).toBeGreaterThan(0);
    expect(clip.indexOf("let station = self.station")).toBeLessThan(clip.indexOf("await "));
    const requests = [...view.matchAll(/WatchRelayRequest\(\s*(?:requestId: [\w.]+,\s*)?action:/g)];
    expect(requests.length).toBe(6);
    expect(view.match(/station: station\.pin\?\.hex/g)).toHaveLength(requests.length);
    expect(view.match(/\.sendRelayRequest\(/g)).toHaveLength(1);
    // The watch is told a PC and its token from one reading, never one with the other's.
    const home = await app("AstraStationApp.swift");
    expect(home).toMatch(
      /if let credentials = await station\.credentials\(\) \{\s*PhoneWatchRelay\.shared\.push\(credentials\)/,
    );
    expect(home).toMatch(/func push\(_ credentials: StationCredentials\)/);
  });

  it("makes the id of a message once, with the words, and gives it to every way they go", async () => {
    const view = await watch("WatchStationView.swift");
    for (const [name, ways] of [
      [
        "sendTextPushToTalk",
        ["id: message,", "requestId: message.uuidString,", "id: message, for:"],
      ],
      ["sendVoiceClip", ["id: message,", "requestId: message.uuidString,"]],
    ] as const) {
      const body = new RegExp(`func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`).exec(view)?.[0] ?? "";
      expect(body.match(/UUID\(\)/g), name).toHaveLength(1);
      const made = body.indexOf("let message = UUID()");
      expect(made, name).toBeGreaterThan(0);
      for (const way of ways) expect(body.indexOf(way), `${name} ${way}`).toBeGreaterThan(made);
      // Nothing that sends or keeps these words does it without the id.
      const sends = body.match(/pttController\.send\w+\(|WatchRelayRequest\(|outbox\.enqueue\(/g);
      expect(sends, name).toHaveLength(ways.length);
    }
  });

  it("reads her answer aloud on the watch only to somebody who is there and wants it", async () => {
    const audio = await watch("WatchAudioBridge.swift");
    const body = (name: string): string =>
      new RegExp(`func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`).exec(audio)?.[0] ?? "";
    // The category of a recording would be heard in Silent Mode.
    const speak = body("speakReply");
    const quiet = speak.indexOf("setCategory(.soloAmbient)");
    expect(quiet).toBeGreaterThan(0);
    expect(speak.indexOf("synthesizer.speak(")).toBeGreaterThan(quiet);
    expect(speak).toMatch(/guard [^\n]*!isRecording else/);
    // He talks: she is quiet before the microphone opens.
    const record = body("startRecording");
    expect(record.indexOf("stopSpeaking()")).toBeGreaterThan(0);
    expect(record.indexOf("setCategory(.playAndRecord")).toBeGreaterThan(
      record.indexOf("stopSpeaking()"),
    );
    expect(body("speakingEnded")).toContain("giveSoundBack()");

    const view = await watch("WatchStationView.swift");
    expect(view).toContain("didSet { if isInBackground { stopSpeaking() } }");
    expect(view).toContain("model.isInBackground = phase == .background");
    expect(view.match(/audio\.speakReply\(/g)).toHaveLength(1);
    // Turned off, it stays off after the watch app was closed.
    expect(view).toContain("sharedDefaults?.set(!speakRepliesAloud, forKey: Self.unreadKey)");
    expect(view).toContain(
      "self.speakRepliesAloud = !(sharedDefaults?.bool(forKey: Self.unreadKey) ?? false)",
    );
    expect(view).toMatch(
      /if speakRepliesAloud, !isInBackground, let words = response\.words \{\s*audio\.speakReply\(words\)/,
    );
    // The PC sends an empty reply while she has not answered: that is not shown as her answer.
    expect(view.match(/lastReply = response\.words \?\? Self\.answersThereWords/g)).toHaveLength(2);
    expect(view).not.toMatch(/response\.reply/);
  });

  it("does what is tapped on the watch only for the PC whose page was shown", async () => {
    const view = await watch("WatchStationView.swift");
    // The work of a button starts a moment after the finger. Whatever a page has done takes the
    // pairing the page was drawn with, and asks about it before anything else.
    const model = view.slice(0, view.indexOf("enum WatchFaceNews"));
    const pages = view.slice(view.indexOf("public struct WatchStationView: View"));
    const tapped = [...pages.matchAll(/Task \{ await model\.(\w+)\(([^\n]*)\) \}/g)].filter(
      ([, name]) => name !== "pairingWasSaid",
    );
    expect(tapped.map(([, name]) => name).sort()).toEqual([
      "answer",
      "claimHandoff",
      "flushOutbox",
      "sendTextPushToTalk",
      "toggleVoicePushToTalk",
    ]);
    for (const [, name, given] of tapped) expect(given, name).toMatch(/for: station$/);
    // It is read in the same drawing as the rest: never when the button's work begins.
    expect(pages.match(/model\.station\b/g)).toHaveLength(3);
    expect(
      pages.match(/var body: some View \{\n(?: +\/\/[^\n]*\n)* +let station = model\.station\n/g),
    ).toHaveLength(3);

    const method = (name: string): string =>
      new RegExp(`func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`).exec(model)?.[0] ?? "";
    for (const name of [
      "claimHandoff",
      "decide",
      "decideRecovery",
      "toggleVoicePushToTalk",
      "sendTextPushToTalk",
      "flushOutbox",
    ]) {
      const body = method(name);
      expect(body, name).toMatch(/for (?:shown|station): PairedStation/);
      expect(body.slice(body.indexOf("await ")), name).toMatch(
        /^await isStillMeant\(for: (?:shown|station)\)/,
      );
    }
    for (const name of ["claimHandoff", "decide", "decideRecovery"]) {
      expect(method(name), name).not.toContain("self.station");
    }
    expect(method("answer").match(/for: station\)/g)).toHaveLength(2);
    expect(method("lasts")).toContain("isCurrent && !self.station.isLater(than: station)");
    // What was dropped is not passed off as done.
    expect(method("isStillMeant")).toContain("bannerMessage = Self.notSentWords");
    expect(view).toMatch(/notSentWords = "[^"]*Nothing was sent\."/);
  });

  it("sends what waits when it can, and promises no more than that", async () => {
    const home = await app("AstraStationApp.swift");
    const body = (name: string): string =>
      new RegExp(`private func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`).exec(home)?.[0] ?? "";
    // The app comes to the front, its owner unlocks it, the page is there again.
    for (const moment of ["sceneChanged", "unlocked"]) {
      expect(body(moment), moment).toContain("sendWaiting()");
    }
    expect(body("pageChanged")).toMatch(/case \.ready:\s*(?:\/\/[^\n]*\s*)*sendWaiting\(\)/);
    // Only for the phone's owner, in front of the app, and only under a sign-in.
    const send = body("sendWaiting");
    expect(send).toContain("guard isPaired, isUnlocked, currentPhase == .active else { return }");
    expect(send).toContain("credentials()?.session != nil");
    expect(body("sendOutbox")).toMatch(/flushed\.heldBack == nil[\s\S]*tryAgainLater\(\)/);

    // Without a sign-in nothing goes out, and none survives a restart: each promise says so.
    const states = await app("StationStateViews.swift");
    const intents = await app("AstraAppIntents.swift");
    const ask = /struct AskAstraIntent[\s\S]*?\n\}\n/.exec(intents)?.[0] ?? "";
    const settings = await app("CompanionSettingsView.swift");
    for (const source of [states, ask, settings]) {
      const promises = [...source.matchAll(/"([^"]*\b(?:go|goes) out\b[^"]*)"/g)].map(
        (found) => found[1],
      );
      expect(promises.length).toBeGreaterThan(0);
      for (const promise of promises) expect(promise).toMatch(/you are signed in/);
    }
  });

  it("has Siri say what became of the words, and only on an unlocked phone", async () => {
    const intents = await app("AstraAppIntents.swift");
    const intent = (name: string): string =>
      new RegExp(`struct ${name}[\\s\\S]*?\\n\\}\\n`).exec(intents)?.[0] ?? "";
    const [ask, note] = [intent("AskAstraIntent"), intent("QuickVoiceNoteIntent")];
    for (const source of [ask, note]) {
      expect(source).toMatch(/OfflineOutboxQueue\.shared\.tell\(/);
      expect(source).not.toContain(".enqueue(");
      // The queue's file and the Keychain are closed while the phone is locked.
      expect(source).toContain(
        "static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }",
      );
    }
    expect(ask).toMatch(/case \.sent:\s*said\.append\("Sent to Astra\."\)/);
    expect(ask).toMatch(
      /case \.waits where flushed\.heldBack == nil:\s*said\.append\("Kept on this phone\./,
    );
    expect(ask).toMatch(/case \.dropped:\s*said\.append\(AstraIntentStationConfig\.droppedWords\)/);
    expect(note).toMatch(/guard told\?\.fate == \.waits else \{\s*return[^\n]*droppedWords/);
    expect(intents).toMatch(/droppedWords = "[^"]*neither sent nor kept\."/);
  });

  it("covers what it shows in the app switcher and locks again after a while", async () => {
    const home = await app("AstraStationApp.swift");
    expect(home.match(/\.overlay \{ appSwitcherCover \}/g)).toHaveLength(2);
    expect(home).toMatch(/timeIntervalSince\(left\) > Self\.locksAfter/);
    expect(home).toMatch(/locksAfter: TimeInterval = 5 \* 60/);
    // The only way to `isUnlocked = true` is the system's own answer.
    expect(home.match(/isUnlocked = true/g)).toHaveLength(1);
    expect(home).toMatch(/if isOwner \{\s*lockProblem = ""\s*isUnlocked = true/);
  });

  it("closes what is open when it locks, and pairs or replaces a PC only when it is open", async () => {
    const home = await app("AstraStationApp.swift");
    const body = (name: string): string =>
      new RegExp(`private func ${name}\\([\\s\\S]*?\\n {4}\\}\\n`).exec(home)?.[0] ?? "";
    for (const part of [
      "nextSheet = nil",
      "sheet = nil",
      "pairing.question = nil",
      "isUnlocked = false",
    ]) {
      expect(body("lock"), part).toContain(part);
    }
    // iOS draws an alert over the lock and over the cover for the app switcher.
    expect(home).toContain("private var isOpen: Bool { isUnlocked || !isPaired }");
    expect(home).toContain("private var mayAsk: Bool { isOpen && currentPhase == .active }");
    expect(home).toContain("get: { mayAsk && outboxRefusals != nil }");
    expect(home.match(/isActive: mayAsk\b/g)).toHaveLength(2);
    expect(home.match(/\.alert\(/g)).toHaveLength(1);
    for (const name of ["pair", "forgetThisPC"]) {
      expect(body(name), name).toMatch(/\{\s*guard isOpen else \{ return \}/);
    }
  });

  it("tells the PC home or away and nothing of a Wi-Fi, and says so at the switch", async () => {
    const [client, reporter, settings, view, readme, privacy] = await Promise.all([
      core("PresenceClient.swift"),
      app("PresenceReporter.swift"),
      app("CompanionSettingsView.swift"),
      app("AstraStationApp.swift"),
      readFile(join(IOS, "README.md"), "utf8"),
      readFile(join(IOS, "..", "docs", "PRIVACY_POLICY.md"), "utf8"),
    ]);
    const payload = /struct PresenceReportPayload[\s\S]*?\n\}\n/.exec(client)?.[0] ?? "";
    expect([...payload.matchAll(/public let (\w+):/g)].map((found) => found[1]).sort()).toEqual([
      "deviceName",
      "immediate",
      "source",
      "state",
      "timestamp",
    ]);
    // The router is compared on the phone, and its hash is handed to nothing that sends.
    expect(reporter).toContain("HomeCheck.state(");
    expect(client).not.toContain("bssidHash");
    const report = /await client\.report\(([\s\S]*?)\n {8}\)/.exec(reporter)?.[1] ?? "";
    expect([...report.matchAll(/^ {12}(\w+):/gm)].map((found) => found[1])).toEqual([
      "state",
      "source",
      "deviceName",
      "immediate",
      "using",
    ]);
    // Another PC is told nothing until he switches it on again.
    expect(view).toMatch(/if isAnother \{\s*presence\.enabled = false/);

    // The same four things wherever it is explained.
    expect(settings).toContain(
      String.raw`Your PC is told \u{201C}home\u{201D} or \u{201C}away\u{201D}, when, whether Wi-Fi or Bluetooth showed it, and this phone's name.`,
    );
    expect(readme).toContain(
      "The PC is then told **home** or **away**, when, whether Wi-Fi or Bluetooth showed it, and the phone's name;",
    );
    expect(privacy).toContain(
      'sends your PC only `"home"` or `"away"`, the time, whether Wi-Fi or Bluetooth showed it, and the phone\'s name: no Wi-Fi name, no router and no hash of one.',
    );

    // iOS names no router without this one.
    for (const file of ["Entitlements/AstraStationApp.entitlements", "project.yml"]) {
      expect(await readFile(join(IOS, file), "utf8"), file).toContain(
        "com.apple.developer.networking.wifi-info",
      );
    }
  });

  it("puts nothing over the page, and says why there is none", async () => {
    const home = await app("AstraStationApp.swift");
    expect(home).not.toContain("companionToolsMenu");
    expect(home).toContain("StationFootBar(");
    expect(home).toMatch(/case \.openSettings:\s*show\(\.settings\)/);
    const states = await app("StationStateViews.swift");
    expect(states).toContain("Can't reach your PC");
    expect(states).toContain("This isn't the PC you paired");

    const view = await app("StationWebView.swift");
    for (const heard of [
      "didFailProvisionalNavigation",
      "webViewWebContentProcessDidTerminate",
      "decidePolicyFor navigationAction",
      "underPageBackgroundColor",
    ]) {
      expect(view, heard).toContain(heard);
    }
    // Declared without `@MainActor`, the certificate check is no delegate method any more.
    for (const handler of view.matchAll(
      /(completionHandler|decisionHandler): @escaping ([^\n]+)/g,
    )) {
      expect(handler[2], handler[0]).toMatch(/^@MainActor /);
    }
  });

  it("stops looking for a PC by itself, and never takes a fingerprint from the network", async () => {
    const discovery = await app("StationDiscovery.swift");
    expect(discovery).toMatch(/case searching/);
    expect(discovery).toMatch(/case done/);
    expect(discovery).toMatch(/Task\.sleep\(/);
    expect(await app("StationSetupView.swift")).toContain("draft.addressText = station.address");
    expect(discovery.replace(/^\s*\/\/.*$/gm, "")).not.toMatch(/pinText|sha256/i);
  });
});

describe("questions of hers on a phone and a watch", () => {
  it("leaves Double Tap to talking and going on from the PC", async () => {
    const view = await watch("WatchStationView.swift");
    const uses = [...view.matchAll(/\.astraDoubleTapPrimary\(enabled: ([^\n]+)\)/g)].map(
      (use) => use[1],
    );
    expect(uses).toEqual(["page == WatchStationViewModel.handoffPage", "isInFront"]);
    const question =
      /private struct WatchQuestionPage: View \{[\s\S]*?\n\}\n/.exec(view)?.[0] ?? "";
    expect(question).toContain('Button("Don\'t allow")');
    expect(question).not.toMatch(/DoubleTap|handGestureShortcut|keyboardShortcut|onTapGesture/);
    // The safe answer is the first one; both come after the whole command.
    expect(question.indexOf("Text(question.command)")).toBeLessThan(
      question.indexOf('Button("Don\'t allow")'),
    );
    expect(question.indexOf('Button("Don\'t allow")')).toBeLessThan(
      question.indexOf('"Allow once"'),
    );
    expect(question).not.toContain("lineLimit");
    // Whatever the page shows, the model refuses what is not for a watch to answer.
    expect(view).toMatch(
      /func answer\([^)]*\) async \{[^}]*guard question\.place == \.here else \{ return \}/,
    );
  });

  it("says on the page itself what came of an answer given there", async () => {
    const view = await watch("WatchStationView.swift");
    // Written by the model only, and read through the one function that knows whose it is.
    const read = [...view.matchAll(/\bbannerMessage\b(?! = )[^\n]*/g)].map((use) => use[0]);
    expect(read).toEqual(["bannerMessage: String?", "bannerMessage : nil"]);
    const shown = [...view.matchAll(/model\.result\(on: ([\w.]+)\)/g)].map((use) => use[1]);
    expect(new Set(shown)).toEqual(
      new Set([
        "WatchStationViewModel.talkPage",
        "WatchStationViewModel.handoffPage",
        "WatchStationViewModel.statusPage",
        "question.id",
      ]),
    );
    // Each thing a person can do says first on which page it is done.
    expect([...view.matchAll(/ begin\(on: ([^)]+)\)/g)].map((use) => use[1])).toEqual([
      "question.id",
      // What was dropped because the iPhone has left that PC: once told by the news of it, once
      // by the tap.
      "Self.talkPage",
      "Self.talkPage",
      "Self.handoffPage",
      "Self.talkPage",
      "Self.talkPage",
      "Self.talkPage",
      "Self.statusPage",
    ]);
    // A result moves the buttons: for a moment they take no answer.
    expect(view).toContain('.task(id: [question.id, result ?? ""])');
    // Nothing on the watch sends what waits by itself, so nothing may say that it does.
    expect(view).not.toMatch(/goes out|hears it when/);
    expect(view.match(/outbox\.flush\(/g)).toHaveLength(1);
  });

  it("shows a command whole or offers no yes", async () => {
    const card = await app("HybridRecoveryCardView.swift");
    const order = [
      "proposal.effectivePcOnly",
      "!proposal.isWithinAttemptCap",
      "proposal.mayBeCutShort",
    ];
    const answer = card.slice(
      card.indexOf("private var answer"),
      card.indexOf("private var buttons"),
    );
    const places = order.map((rule) => answer.indexOf(rule));
    expect(places.every((place) => place >= 0)).toBe(true);
    expect(answer.lastIndexOf("buttons")).toBeGreaterThan(Math.max(...places));
    expect(card).not.toContain("lineLimit");
    // The watch gives the reason that is true: too long to show is not "not for a watch".
    const view = await watch("WatchStationView.swift");
    expect(view).toMatch(/case \.atThePC:\s*elsewhere\([^\n]*WatchStationViewModel\.pcOnlyWords/);
    expect(view).toMatch(
      /case \.wholeAtThePC:\s*elsewhere\([^\n]*WatchStationViewModel\.cutShortWords/,
    );

    // As long as the PC's own limit: a preview of that length may have been cut there.
    const inbox = await readFile(join(IOS, "..", "src", "core", "missionInbox.ts"), "utf8");
    const limit = /const MAX_PREVIEW_CHARS = (\d+);/.exec(inbox)?.[1];
    expect(await core("HybridRecoveryClient.swift")).toContain(`previewLimit = ${limit}`);
  });

  it("puts no words of a question on a widget, a watch face or a Live Activity", async () => {
    for (const source of [
      await app("AstraStatusWidget.swift"),
      await app("AstraLiveActivityManager.swift"),
      await watch("WatchComplicationWidget.swift"),
    ]) {
      expect(source).not.toMatch(
        /proposedCommandPreview|\.command\b|decideRecovery|submitApproval/,
      );
    }
  });

  it("gives every widget a background, without which iOS 17 and watchOS 10 draw none", async () => {
    expect(await app("AstraTheme.swift")).toMatch(
      /#available\(iOS 17\.0, \*\)[\s\S]*containerBackground\(/,
    );
    const widget = await app("AstraStatusWidget.swift");
    expect(widget.match(/\.astraWidgetGround\(/g)?.length).toBe(4);
    expect(await watch("WatchComplicationWidget.swift")).toMatch(
      /#available\(watchOS 10\.0, \*\) \{\s*self\.containerBackground\(/,
    );
  });
});

describe("how the Apple apps are built", () => {
  it("has one entry point for each program, outside of the libraries", async () => {
    for (const target of ["AstraStationCore", "AstraStation", "AstraWatchStation"]) {
      for (const file of await readdir(join(IOS, "Sources", target))) {
        expect(await swift(target, file), file).not.toMatch(/^\s*@main\b/m);
      }
    }
    const project = await readFile(join(IOS, "project.yml"), "utf8");
    const entries = await readdir(join(IOS, "AppEntries"));
    expect(entries.length).toBe(4);
    for (const entry of entries) {
      const source = await readFile(join(IOS, "AppEntries", entry), "utf8");
      expect(source.match(/^@main$/gm), entry).toHaveLength(1);
      expect(project.split(`- path: AppEntries/${entry}`).length, entry).toBe(2);
      // The bundle builder has no `else`.
      expect(source, entry).not.toMatch(/@WidgetBundleBuilder[\s\S]*?else if #available/);
    }
  });

  it("makes no main-actor object in a default argument, which Swift 5 mode refuses", async () => {
    const sources = new Map<string, string>();
    for (const target of ["AstraStationCore", "AstraStation", "AstraWatchStation"]) {
      for (const file of await readdir(join(IOS, "Sources", target))) {
        sources.set(file, await swift(target, file));
      }
    }
    const onMain = [...sources.values()].flatMap((source) =>
      [...source.matchAll(/^@MainActor\n(?:public )?(?:final class|struct) (\w+)/gm)].map(
        (found) => found[1] ?? "",
      ),
    );
    expect(onMain).toContain("WatchStationViewModel");
    for (const [file, source] of sources) {
      for (const [line, type] of source.matchAll(/^.*\w+: \w+ = (\w+)\(.*$/gm)) {
        // A stored property is made where its object is made.
        if (/\b(?:let|var) \w+: /.test(line)) continue;
        expect(onMain, `${file}: ${line.trim()}`).not.toContain(type);
      }
    }
  });

  it("builds the watch app and the code only a real iPhone has", async () => {
    const ci = await readFile(join(IOS, "..", ".github", "workflows", "ci.yml"), "utf8");
    const job = /\n {2}verify-ios-app-build:\n([\s\S]*?)(?=\n {2}\S)/.exec(ci)?.[1] ?? "";
    expect(job).toMatch(/-scheme AstraStation\s+-destination 'generic\/platform=iOS Simulator'/);
    expect(job).toMatch(/-scheme AstraStation\s+-destination 'generic\/platform=iOS'/);
    expect(job).toMatch(
      /-scheme AstraWatchStation\s+-destination 'generic\/platform=watchOS Simulator'/,
    );
    // The logs are piped: without `bash` named there is no pipefail, and a failed build passes.
    expect(job).toMatch(/shell: bash\n/);
    expect(job).toContain('grep -h "nearly matches"');
    expect(job).not.toContain("continue-on-error");
    for (const entry of await readdir(join(IOS, "AppEntries"))) {
      expect(job, entry).toContain(entry.replace(/\.swift$/, ""));
    }
    expect(ci).toContain("node ios-app/Tests/AstraStationCoreTests/verify-companion-protocol.mjs");
  });
});
