import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The iOS app's offline outbox, read as source: there is no Swift toolchain here, so nothing
 * of it is compiled on this machine (CI compiles it and runs its XCTest on a Mac). Its rule
 * for what the station's answer means is lifted out of the Swift and run against the shared
 * protocol fixture, and the flush and its callers are checked for using it, for sending only
 * through the pinned session, and for keeping the device token out of UserDefaults. (The
 * requests themselves are played against a real Station in iosOutboxProtocol.test.ts. The
 * Android app hands what it queued to the station page, whose drain is run in
 * stationPageScript.test.ts.)
 */

const IOS = join(process.cwd(), "ios-app");
const CORE = join(IOS, "Sources", "AstraStationCore");
const APP = join(IOS, "Sources", "AstraStation");
const core = (file: string): Promise<string> => readFile(join(CORE, file), "utf8");
const app = (file: string): Promise<string> => readFile(join(APP, file), "utf8");

interface AnswerRow {
  status: number;
  need: string | null;
  meaning: string;
}

async function fixtureRows(): Promise<AnswerRow[]> {
  const raw = await readFile(
    join(IOS, "Tests", "AstraStationCoreTests", "Fixtures", "station-outbox-protocol.json"),
    "utf8",
  );
  return (JSON.parse(raw) as { answers: { rows: AnswerRow[] } }).answers.rows;
}

/** Every Swift source of the app, by its path under ios-app/Sources. */
async function allSources(): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const [name, dir] of [
    ["AstraStationCore", CORE],
    ["AstraStation", APP],
  ] as const) {
    for (const file of await readdir(dir)) {
      if (file.endsWith(".swift"))
        found.set(`${name}/${file}`, await readFile(join(dir, file), "utf8"));
    }
  }
  return found;
}

/** The body of `static func answer(forStatus:need:) -> Answer { ... }`, run as JS. */
function answerRule(swift: string): (status: number, need?: string | null) => string {
  const signature =
    /static func answer\(forStatus status: Int, need: String\? = nil\) -> Answer \{/;
  const body = new RegExp(`${signature.source}\\n([\\s\\S]*?)\\n {4}\\}`).exec(swift)?.[1];
  if (!body) throw new Error("OfflineOutboxQueue.swift has no answer(forStatus:)");
  const js = body
    .replace(/\((\d+) \.\.< (\d+)\)\.contains\(status\)/g, "(status >= $1 && status < $2)")
    .replace(
      /if (.+?) \{/g,
      (_whole, condition: string) => `if (${condition.replace(/, /g, " && ")}) {`,
    )
    .replace(/return \.(\w+)/g, 'return "$1"')
    .replace(/\bnil\b/g, "null");
  // Anything left that is not plain JS (a Swift construct the rewrite missed) fails here.
  const rule = new Function("status", "need", js) as (
    status: number,
    need: string | null,
  ) => string;
  return (status, need = null) => rule(status, need);
}

describe("the iOS offline outbox and what the station answers", () => {
  it("drops what is refused for good (4xx but 401, 408 and 429, and 501), and keeps what may go later", async () => {
    const answer = answerRule(await core("OfflineOutboxQueue.swift"));
    const expected: Record<number, string> = {
      200: "sent",
      202: "sent",
      400: "refused",
      // Not signed in, or no longer paired: about the device, so the whole queue waits.
      401: "later",
      // A 403 that names nothing the device needs is about the item (e.g. not allowed for it).
      403: "refused",
      404: "refused",
      408: "later",
      409: "refused",
      413: "refused",
      429: "later",
      500: "later",
      501: "refused",
      502: "later",
      503: "later",
      504: "later",
      302: "refused",
    };
    for (const [status, meaning] of Object.entries(expected)) {
      expect(answer(Number(status)), `HTTP ${status}`).toBe(meaning);
    }
    // A 403 saying the device needs an account set up on the PC keeps the item.
    expect(answer(403, "account")).toBe("later");
    expect(answer(401, "sign-in")).toBe("later");

    // And every row of the fixture the XCTest and the real-Station test share.
    const rows = await fixtureRows();
    expect(rows.length).toBeGreaterThanOrEqual(20);
    for (const row of rows) {
      expect(answer(row.status, row.need), `HTTP ${row.status} (need: ${row.need})`).toBe(
        row.meaning,
      );
    }
  });

  it("goes on past a refused item, saying which and why, and stops only for one that may go later", async () => {
    const swift = await core("OfflineOutboxQueue.swift");
    const flush = /public func flush\([\s\S]*?\n {4}\}\n/.exec(swift)?.[0] ?? "";
    expect(flush).toContain("-> FlushResult");
    expect(flush).toMatch(/sending: for item in items/);
    // A refusal removes the item, keeps the station's reason, and the loop carries on.
    expect(flush).toMatch(
      /case \.refused:\s*remove\(id: item\.id\)[\s\S]*?refusalReason\(from: data[\s\S]*?result\.refused\.append/,
    );
    // Only "later" and no answer at all stop the flush, with the item kept; when the station
    // turned the device away, its reason is kept to be shown.
    expect(flush).toMatch(/answer\(forStatus: http\.statusCode, need: need\)/);
    expect(flush).toMatch(/case \.later:[^]*?result\.heldBack = [^]*?break sending/);
    expect(flush).toMatch(/catch \{[^}]*break sending/);
    // The ways it stops with everything kept: no request to make, an answer that is not
    // HTTP, no answer, a sign-in that did not come about, and "later".
    expect(flush.match(/break sending/g)).toHaveLength(5);
    // Nothing is removed from the queue except what was sent or refused for good.
    expect(flush.match(/remove\(id: item\.id\)/g)).toHaveLength(2);
    // The old rule (anything but 2xx stops the queue for good) is gone.
    expect(flush).not.toMatch(/\} else \{\s*break\s*\}/);
    // The station's own words are what the user sees.
    expect(swift).toMatch(/object\["error"\] as\? String/);
  });

  it("asks to sign in again once when the station says the session is over, and only then", async () => {
    const swift = await core("OfflineOutboxQueue.swift");
    const flush = /public func flush\([\s\S]*?\n {4}\}\n/.exec(swift)?.[0] ?? "";
    expect(swift).toMatch(/static let needsSignIn = "sign-in"/);
    expect(flush).toMatch(
      /if http\.statusCode == 401, need == Self\.needsSignIn, !askedToSignInAgain \{\s*askedToSignInAgain = true/,
    );
    expect(flush.match(/source\.renew\(after: credentials\)/g)).toHaveLength(1);
    // Tried again only under a different session at the same Station and the same pin.
    expect(flush).toMatch(/fresh\.session != credentials\.session/);
    expect(flush).toMatch(/fresh\.pin == credentials\.pin/);
    expect(flush).toMatch(/fresh\.address == credentials\.address/);
  });

  it("sends only through a session pinned to the paired certificate, never the system's shared one", async () => {
    const sources = await allSources();
    for (const [file, swift] of sources) {
      // No use, and no default argument, of the session that trusts what the system trusts.
      expect(swift, file).not.toMatch(/URLSession\s*\.\s*shared/);
      expect(swift, file).not.toMatch(/URLSession\s*=\s*\.shared/);
      // A challenge is answered or cancelled here, never handed back to the system.
      expect(swift, file).not.toMatch(/performDefaultHandling/);
    }
    // Every source was looked at, not a folder that happened to be empty.
    expect(sources.size).toBeGreaterThanOrEqual(12);

    const queue = sources.get("AstraStationCore/OfflineOutboxQueue.swift") ?? "";
    const flush = /public func flush\([\s\S]*?\n {4}\}\n/.exec(queue)?.[0] ?? "";
    expect(flush).toMatch(
      /using source: any StationSessionSource,\s*transport: StationTransport = \.pinned/,
    );
    // No credentials (no address, pin or token) or no session: nothing is sent at all.
    expect(flush).toMatch(
      /guard var credentials = await source\.credentials\(\) else \{\s*result\.heldBack = Self\.notPairedNotice\s*return result/,
    );
    expect(flush).toMatch(
      /guard credentials\.session != nil else \{\s*result\.heldBack = Self\.signInNotice\s*return result/,
    );
    expect(flush).toMatch(/let pinnedSession = transport\.makeSession\(credentials\.pin\)/);
    expect(flush).toMatch(/try await pinnedSession\.data\(for: request\)/);
    expect(flush.match(/\.data\(for:/g)).toHaveLength(1);

    const requests = sources.get("AstraStationCore/StationRequests.swift") ?? "";
    expect(requests).toMatch(
      /static let pinned = StationTransport \{ pin in\s*URLSession\(\s*configuration: StationTransport\.configuration\(\),\s*delegate: PinnedSessionDelegate\(pin: pin\),/,
    );
    expect(requests).toMatch(/static let sessionHeader = "X-Session"/);
    expect(requests).toMatch(
      /setValue\("Bearer \\\(credentials\.deviceToken\)", forHTTPHeaderField: "Authorization"\)/,
    );
    expect(requests).toMatch(/setValue\(session, forHTTPHeaderField: sessionHeader\)/);

    // The pin is a whole fingerprint or nothing, and an address is https or nothing.
    const pin = sources.get("AstraStationCore/StationPin.swift") ?? "";
    expect(pin).toMatch(/guard cleaned\.count == 64,/);
    const credentials = sources.get("AstraStationCore/StationCredentials.swift") ?? "";
    expect(credentials).toMatch(/guard url\.scheme\?\.lowercased\(\) == "https",/);
    const delegate = sources.get("AstraStationCore/PinnedSessionDelegate.swift") ?? "";
    expect(delegate).toMatch(/return \(\.cancelAuthenticationChallenge, nil\)/);
    expect(delegate.match(/\.useCredential/g)).toHaveLength(1);
  });

  it("keeps the device token in the Keychain and the session in memory, never in UserDefaults", async () => {
    const sources = await allSources();
    for (const [file, swift] of sources) {
      expect(swift, file).not.toMatch(/@AppStorage\("astra_station_token"\)/);
      expect(swift, file).not.toMatch(/forKey: "astra_station_token"/);
      // The only things kept in UserDefaults are the non-secret station address, pin, and mesh transport kind.
      for (const kept of swift.matchAll(/@AppStorage\("([^"]+)"\)/g)) {
        expect(
          ["astra_station_url", "astra_station_cert_sha256", "astra_station_mesh_kind"],
          file,
        ).toContain(kept[1]);
      }
      for (const set of swift.matchAll(/(?:defaults|UserDefaults\.standard)\.set\(/g)) {
        expect(set[0], `${file} writes to UserDefaults`).toBe("");
      }
    }
    const secrets = sources.get("AstraStationCore/SecretStore.swift") ?? "";
    expect(secrets).toMatch(
      /kSecAttrAccessible as String\] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly/,
    );
    // What an earlier build may have left in UserDefaults is removed, whatever it was.
    expect(secrets).toMatch(/static let defaultsKey = "astra_station_token"/);
    expect(secrets).toMatch(/defaults\.removeObject\(forKey: defaultsKey\)/);

    const store = sources.get("AstraStationCore/StationCredentialStore.swift") ?? "";
    expect(store).toMatch(
      /static let shared = StationCredentialStore\(secrets: KeychainSecretStore\(\)\)/,
    );
    expect(store).toMatch(/private var session: String\?/);
    // The session is never handed to the secret store: only the device token is, in one item
    // with the fingerprint of the PC it is for.
    expect([...store.matchAll(/secrets\.write\(([^)]*)\)/g)].map((write) => write[1])).toEqual([
      "kept.text, for: Self.deviceTokenName",
    ]);
    expect(store).toMatch(/let kept = KeptDeviceToken\(token: token, owner: owner\)/);
    // Changed in place: with a removal first, a write that fails would lose the token before.
    const write =
      /func write\(_ value: String, for name: String\) -> Bool \{[\s\S]*?\n {4}\}\n/.exec(
        secrets,
      )?.[0];
    expect(write).toMatch(/SecItemUpdate\([\s\S]*Self\.content\(value\)[\s\S]*SecItemAdd\(/);
    expect(write).not.toContain("SecItemDelete");
  });

  it("tells the user what was refused, and why the rest waits: in the Siri answer and in the app", async () => {
    const swift = await core("OfflineOutboxQueue.swift");
    expect(swift).toMatch(/\[refusalSummary, heldBack\.map \{ "Still queued: /);
    const intents = await app("AstraAppIntents.swift");
    expect(intents).toMatch(
      /let \(fate, flushed\) = await OfflineOutboxQueue\.shared\.tell\(prompt, for: station\)/,
    );
    expect(swift).toMatch(
      /let flushed = sending \? await flush\(using: station, transport: transport\)/,
    );
    expect(intents).toMatch(/let station = await AstraIntentStationConfig\.paired\(\)/);
    expect(intents).toMatch(/return await StationCredentialStore\.shared\.paired\n/);
    expect(intents).toMatch(/flushed\.notice/);
    expect(intents).toMatch(/return \.result\(dialog: "\\\(message\)"\)/);

    const station = await app("AstraStationApp.swift");
    expect(station).toMatch(/let flushed = await queue\.flush\(using: station\)/);
    expect(station).toMatch(/outboxRefusals = notice/);
    expect(station).toMatch(/\.alert\(\s*"Outbox"/);
    expect(station).toMatch(/Text\(outboxRefusals \?\? ""\)/);
    // What is queued goes out when the page's user has signed in, under that session.
    expect(station).toMatch(/onSignedIn: \{ sendQueued\(\) \}/);
    // By itself the app says only what is refused for good: that somebody has to sign in is the
    // page's to say, and an alert for it would come back with every try.
    expect(station).toMatch(
      /saysWhatHoldsItBack \? flushed\.notice : flushed\.refusalSummary\s*if let notice = words/,
    );
    // One queue in the app: two copies over one file would overwrite each other.
    for (const source of [intents, station]) {
      expect(source).not.toMatch(/OfflineOutboxQueue\(\)/);
      expect(source).toMatch(/OfflineOutboxQueue\.shared/);
    }
  });

  it("is built and tested on a Mac in CI: a core target with tests, and an app target for iOS", async () => {
    const manifest = await readFile(join(IOS, "Package.swift"), "utf8");
    expect(manifest).toMatch(/\.macOS\(\.v13\)/);
    expect(manifest).toMatch(
      /\.testTarget\(\s*name: "AstraStationCoreTests",\s*dependencies: \["AstraStationCore"\]/,
    );
    // The app's own sources are for iOS only, so the package still builds on a Mac.
    for (const file of await readdir(APP)) {
      expect(await app(file), file).toMatch(/^#if os\(iOS\)/);
    }
    // The core has nothing of UIKit or WebKit in it.
    for (const file of await readdir(CORE)) {
      expect(await core(file), file).not.toMatch(/^import (UIKit|WebKit|SwiftUI|AppIntents)$/m);
    }
    const ci = await readFile(join(process.cwd(), ".github", "workflows", "ci.yml"), "utf8");
    const job =
      /\n {2}verify-ios-core:\n[\s\S]*?(?=\n {2}[a-z][a-z0-9-]*:\n|$)/.exec(ci)?.[0] ?? "";
    expect(job).toMatch(/runs-on: macos-latest/);
    expect(job).toMatch(/working-directory: ios-app/);
    expect(job).toMatch(/run: swift build\b/);
    expect(job).toMatch(/run: swift test\b/);
  });

  it("enforces Phase 4 Swift macOS CI discipline, pinned 20ms Opus wss:// voice, native QR scanner, and passive VPN hint", async () => {
    // Every AstraStationCore file must avoid AVFoundation as well as UIKit/SwiftUI/WebKit/AppIntents
    for (const file of await readdir(CORE)) {
      const swift = await core(file);
      expect(swift, file).not.toMatch(/^import (UIKit|WebKit|SwiftUI|AppIntents|AVFoundation)$/m);
      // Any struct with custom init(from decoder:) MUST declare explicit CodingKeys for Swift 5.9/6 CI
      if (/init\(from\s+decoder:\s*Decoder\)/.test(swift)) {
        expect(swift, `${file} custom init(from:) missing CodingKeys`).toMatch(
          /enum\s+CodingKeys\s*:\s*String\s*,\s*CodingKey/,
        );
      }
    }

    const voiceClient = await core("VoiceStreamClient.swift");
    expect(voiceClient).toContain("PinnedSessionDelegate(expectedPinHex:");
    expect(voiceClient).toContain("webSocketTask(with: request)");
    expect(voiceClient).toContain("maxFrameBytes = 65_536");
    expect(voiceClient).toContain("public func sendInterrupt()");
    expect(voiceClient).toContain("supportsOpusWss");
    expect(voiceClient).toContain("closeCodeReplaced = 4009");
    expect(voiceClient).toContain("closeCodeOversize = 1009");

    const opusEngine = await app("OpusAudioEngine.swift");
    expect(opusEngine).toMatch(/^#if os\(iOS\)/);
    expect(opusEngine).toContain(".playAndRecord");
    expect(opusEngine).toContain(".voiceChat");
    expect(opusEngine).toContain("setVoiceProcessingEnabled(true)");
    expect(opusEngine).toContain("kAudioFormatOpus");
    expect(opusEngine).toContain("AVAudioCompressedBuffer");
    expect(opusEngine).toContain("public func bargeInFlush()");

    const qrScanner = await app("QrMeshScannerView.swift");
    expect(qrScanner).toMatch(/^#if os\(iOS\)/);
    expect(qrScanner).toContain("#if targetEnvironment(simulator)");
    expect(qrScanner).toContain("AVCaptureSession");
    expect(qrScanner).toContain("AVCaptureMetadataOutput");

    const meshSetup = await app("PrivateMeshSetupView.swift");
    expect(meshSetup).toMatch(/^#if os\(iOS\)/);
    expect(meshSetup).toContain("NWPathMonitor");
    expect(meshSetup).toContain("Scan Desktop QR");
    expect(meshSetup).toContain("Connect Tailscale on this iPhone before scanning");
    expect(meshSetup).toContain("PrivateMeshValidator.parsePairMeshDeepLink");
  });

  it("enforces Phase 5 C-4/C-5 Swift macOS CI guards, 3-tier edge routing, honest Live Activities, ControlWidget, watch relay, and XcodeGen spec", async () => {
    const WATCH = join(IOS, "Sources", "AstraWatchStation");
    const watch = (file: string): Promise<string> => readFile(join(WATCH, file), "utf8");

    // 1. AstraStationCore MUST remain 100% pure Foundation/CryptoKit/Network/Security (zero UI/iOS-only frameworks)
    for (const file of await readdir(CORE)) {
      const swift = await core(file);
      expect(swift, file).not.toMatch(
        /^import (UIKit|WebKit|SwiftUI|AppIntents|AVFoundation|WidgetKit|ActivityKit|FoundationModels|WatchConnectivity|MLX)$/m,
      );
      if (/init\(from\s+decoder:\s*Decoder\)/.test(swift)) {
        expect(swift, `${file} custom init(from:) missing CodingKeys`).toMatch(
          /enum\s+CodingKeys\s*:\s*String\s*,\s*CodingKey/,
        );
      }
    }

    // 2. Every AstraStation file starts with #if os(iOS) and checks CodingKeys on custom Decodable
    for (const file of await readdir(APP)) {
      const swift = await app(file);
      expect(swift, file).toMatch(/^#if os\(iOS\)/);
      if (/init\(from\s+decoder:\s*Decoder\)/.test(swift)) {
        expect(swift, `${file} custom init(from:) missing CodingKeys`).toMatch(
          /enum\s+CodingKeys\s*:\s*String\s*,\s*CodingKey/,
        );
      }
    }

    // 3. Every AstraWatchStation file guards watchOS-only code and NEVER has @main in the .library target
    for (const file of await readdir(WATCH)) {
      const swift = await watch(file);
      expect(swift, file).toMatch(/^#if os\(watchOS\)/);
      expect(swift, `${file} must not declare @main in a SwiftPM .library target`).not.toMatch(
        /^\s*@main\b/m,
      );
      expect(swift, file).not.toMatch(/URLSession\s*\.\s*shared/);
      expect(swift, file).not.toMatch(/performDefaultHandling/);
      if (/init\(from\s+decoder:\s*Decoder\)/.test(swift)) {
        expect(swift, `${file} custom init(from:) missing CodingKeys`).toMatch(
          /enum\s+CodingKeys\s*:\s*String\s*,\s*CodingKey/,
        );
      }
    }

    // 4. Zero new external SwiftPM dependencies in Package.swift (keeps macOS CI 100% offline-safe)
    const pkgManifest = await readFile(join(IOS, "Package.swift"), "utf8");
    expect(pkgManifest).not.toContain(".package(");

    // 5. C-4 3-tier edge routing & SDK-safe guards
    const edgeRouter = await core("OfflineEdgeRouter.swift");
    expect(edgeRouter).toContain("7_500_000_000");
    expect(edgeRouter).toContain("4_096");
    expect(edgeRouter).toContain('"qwen3.5-0.8b"');
    expect(edgeRouter).toContain('"qwen3.5-2b"');
    expect(edgeRouter).toContain('"gemma-4-e2b"');
    expect(edgeRouter).toContain('"qwen2.5-omni-3b"');
    expect(edgeRouter).toContain('"gemma-3n"');
    expect(edgeRouter).toContain("ContextWindowRollover");

    const appleEngine = await app("AppleFoundationModelEngine.swift");
    expect(appleEngine).toContain("#if canImport(FoundationModels)");
    expect(appleEngine).toContain("@available(iOS 26.0, *)");
    expect(appleEngine).toContain("exceededContextWindowSize");

    const mlxManager = await app("EdgeMlxModelManager.swift");
    expect(mlxManager).toContain("didReceiveMemoryWarningNotification");
    expect(mlxManager).toContain("unloadModel");
    expect(mlxManager).toContain("cacheLimit = 0");

    // 6. C-5 Honest Live Activities, interactive WidgetKit, iOS 18 ControlWidget, WatchConnectivity relay, watchOS 11 Double Tap & Smart Stack
    const livePolicy = await core("AstraLiveActivityPolicy.swift");
    expect(livePolicy).toContain("snapshotSuspended");

    const liveMgr = await app("AstraLiveActivityManager.swift");
    expect(liveMgr).toContain("#if canImport(ActivityKit)");
    expect(liveMgr).toContain("@available(iOS 16.2, *)");
    expect(liveMgr).toContain("snapshotSuspended");
    expect(liveMgr).toContain(".supplementalActivityFamilies([.small])");

    const widget = await app("AstraStatusWidget.swift");
    expect(widget).toContain("Button(intent: StartVoicePttIntent())");
    expect(widget).toContain("Button(intent: QuickMissionStatusIntent())");
    expect(widget).toContain("Button(intent: ToggleHandsOffPauseIntent())");
    expect(widget).toContain("@available(iOS 18.0, *)");
    expect(widget).toContain("AstraQuickVoiceControl: ControlWidget");

    const intents = await app("AstraAppIntents.swift");
    expect(intents).toContain("StartVoicePttIntent");
    expect(intents).toContain("QuickMissionStatusIntent");
    expect(intents).toContain("ToggleHandsOffPauseIntent");

    const relayProto = await core("WatchRelayProtocol.swift");
    expect(relayProto).toContain("maxPayloadBytes = 64 * 1024");
    expect(relayProto).toContain("pcOnlyRefused");
    expect(relayProto).toContain("WatchRelayExecutor");

    const stationApp = await app("AstraStationApp.swift");
    expect(stationApp).toContain("didReceiveMessage message: [String: Any]");
    expect(stationApp).toContain("replyHandler:");

    const watchView = await watch("WatchStationView.swift");
    expect(watchView).toContain("func sendRelayRequest(");
    expect(watchView).toContain(".handGestureShortcut(.primaryAction)");
    expect(watchView).toContain("#available(watchOS 11.0, *)");

    const watchComp = await watch("WatchComplicationWidget.swift");
    // The phone's Live Activity comes to the Smart Stack by itself (watchOS 11), in the layout
    // the phone declares above. ActivityKit is not part of the watch's own code.
    expect(watchComp).not.toMatch(/ActivityKit|ActivityConfiguration|DynamicIsland/);

    // 7. XcodeGen spec & entitlements present and valid
    const projectYml = await readFile(join(IOS, "project.yml"), "utf8");
    expect(projectYml).toContain("AstraStationApp:");
    expect(projectYml).toContain("AstraStatusWidgetExtension:");
    expect(projectYml).toContain("AstraWatchApp:");

    const appEnt = await readFile(
      join(IOS, "Entitlements", "AstraStationApp.entitlements"),
      "utf8",
    );
    expect(appEnt).toContain("group.app.astranavi.station");
    expect(appEnt).toContain("com.apple.developer.kernel.increased-memory-limit");
  });
});
