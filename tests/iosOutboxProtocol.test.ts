import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Station } from "../src/core/station.ts";
import { STATION_SCRIPT } from "../src/core/stationPageScript.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * The protocol the iOS app's offline outbox is written against, proven on a real Station.
 *
 * There is no Swift toolchain on this machine, so the Swift is not run here. What is run is
 * every request the Swift outbox makes, exactly as `station-outbox-protocol.json` writes it
 * (the same file the XCTest in `ios-app/Tests` reads), against the Station that `AstraDaemon`
 * builds, on loopback, with the certificate checked by its SHA-256 fingerprint as the phone
 * pins it. The Station's real answer must equal the answer written in the file, and the
 * outcome the file gives must follow from those answers by the keep/drop rules.
 *
 * So: if the Station changes what it answers, this fails; if the Swift changes what it sends
 * or how it reads an answer, the XCTest fails against the same file.
 */

// The Station the daemon builds advertises itself over multicast DNS; a test must not.
vi.mock("../src/core/mdns.ts", () => ({
  startMdnsAdvertiser: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

// A message that reaches her is recorded at the Brain's door (see `rig`), so no turn runs.
// Should one run all the same, loading llama.cpp or fetching a model is refused, not done.
vi.mock("node-llama-cpp", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getLlama: () => Promise.reject(new Error("test: llama.cpp was loaded")),
  };
});
vi.mock("../src/core/models.ts", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    downloadModelResumable: () => Promise.reject(new Error("test: a model download was started")),
  };
});

const FIXTURE = join(
  process.cwd(),
  "ios-app",
  "Tests",
  "AstraStationCoreTests",
  "Fixtures",
  "station-outbox-protocol.json",
);

type Meaning = "sent" | "later" | "refused";

interface FixtureRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface Exchange {
  request: FixtureRequest;
  response: { status: number; body: Record<string, unknown> };
}

interface QueuedItem {
  kind: "say" | "command" | "note";
  /** Made once, when the words were written, and sent with them every time. */
  id?: string;
  text: string;
  commandName?: string;
  commandArgs?: Record<string, string>;
}

interface Outcome {
  sent: number;
  refused: { text: string; status: number; reason: string }[];
  heldBack: string | null;
  left: string[];
  askedToSignInAgain: number;
}

interface Scenario {
  name: string;
  about: string;
  station: string;
  queue: QueuedItem[];
  exchanges: Exchange[];
  renewal: string | null;
  outcome: Outcome;
}

interface Shape {
  alphabet: string;
  min: number;
  max: number;
}

interface Fixture {
  page: { tokenStorageKey: string; sessionHook: string; messageHandler: string };
  shapes: { deviceToken: Shape; session: Shape };
  signIn: {
    request: FixtureRequest;
    response: { status: number; bodyKeys: string[] };
  };
  sample: { address: string; deviceToken: string; session: string; newerSession: string };
  certificate: { derBase64: string; sha256: string; anotherSha256: string };
  answers: { rows: { status: number; need: string | null; meaning: Meaning }[] };
  scenarios: Scenario[];
}

const fixture = JSON.parse(await readFile(FIXTURE, "utf8")) as Fixture;

const shapeOf = (shape: Shape): RegExp =>
  new RegExp(`^[${shape.alphabet}]{${shape.min},${shape.max}}$`);

const USERNAME = "captain";
const PASSWORD = "correct-horse-battery-staple";

interface Reply {
  status: number;
  json: Record<string, unknown>;
}

interface Rig {
  daemon: AstraDaemon;
  station: Station;
  port: number;
  /** The certificate's fingerprint as the phone stores it at pairing: 64 lowercase hex. */
  pin: string;
  /** What reached her, in order: the texts handed to the Brain as messages from a device. */
  heard: string[];
}

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const bound = probe.address();
      const port = typeof bound === "object" && bound ? bound.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Opens a connection to the Station and keeps it only if the certificate shown is the pinned
 * one (the SHA-256 of its DER bytes), which is the phone's rule. The certificate is one the
 * Station made itself, so no authority is asked; and nothing is written to the connection
 * before the fingerprint has been compared.
 */
function pinnedConnection(rig: Rig): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: "127.0.0.1", port: rig.port, rejectUnauthorized: false });
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      const der = socket.getPeerCertificate(false).raw;
      const shown = createHash("sha256").update(der).digest("hex");
      if (shown === rig.pin) {
        resolve(socket);
        return;
      }
      socket.destroy();
      reject(new Error(`the certificate shown (${shown}) is not the pinned one`));
    });
  });
}

/**
 * Sends one request exactly as written: its method, path, headers and JSON body, and nothing
 * else of the caller's choosing, over a connection pinned as above.
 */
async function send(rig: Rig, asked: FixtureRequest): Promise<Reply> {
  const socket = await pinnedConnection(rig);
  const payload = JSON.stringify(asked.body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        createConnection: () => socket,
        host: "127.0.0.1",
        port: rig.port,
        path: asked.path,
        method: asked.method,
        headers: {
          ...asked.headers,
          "Content-Length": Buffer.byteLength(payload, "utf8"),
          Connection: "close",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          socket.destroy();
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not JSON
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** Boots the daemon and opens the Station its Reach builds, with or without an account set. */
async function startRig(withAccount: boolean): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-ios-outbox-"));
  tempDirs.push(dir);
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "ios-outbox-protocol-test",
  });
  daemons.push(daemon);
  await daemon.start();
  const port = await freePort();
  const config = daemon.getConfigStore();
  await config.update({ devices: { ...config.value.devices, stationPort: port } });
  const reach = daemon.getReach();
  if (!reach) throw new Error("The daemon built no Reach.");
  await reach.setStation(true);
  const station = reach.station;
  if (!station) throw new Error("The daemon's Reach opened no Station.");
  if (withAccount) await station.setAccount(USERNAME, PASSWORD);

  // Her Brain is the daemon's own. What a device says is written down at its door in place of
  // being answered: answering would mean running a model.
  const brain = daemon.getBrain();
  if (!brain) throw new Error("The daemon built no Brain.");
  const heard: string[] = [];
  brain.send = (text, options) => {
    if (!brain.wouldTake(text, options)) return false;
    heard.push(text.trim());
    return true;
  };

  const pin = (station.fingerprint() ?? "").replaceAll(":", "").toLowerCase();
  return { daemon, station, port, pin, heard };
}

interface Phone {
  deviceId: string;
  token: string;
}

async function pair(rig: Rig, name: string): Promise<Phone> {
  const { code } = rig.station.beginPairing();
  const paired = await send(rig, {
    method: "POST",
    path: "/pair",
    headers: { "Content-Type": "application/json" },
    body: { code, name },
  });
  expect(paired.status).toBe(200);
  const device = paired.json["device"] as { id?: unknown } | undefined;
  return { deviceId: String(device?.id ?? ""), token: String(paired.json["token"] ?? "") };
}

const fill = (text: string, values: Record<string, string>): string =>
  text.replace(/\{([A-Za-z]+)\}/g, (whole, name: string) => values[name] ?? whole);

function filled(asked: FixtureRequest, values: Record<string, string>): FixtureRequest {
  const body = JSON.parse(fill(JSON.stringify(asked.body), values)) as Record<string, unknown>;
  const headers = Object.fromEntries(
    Object.entries(asked.headers).map(([name, value]) => [name, fill(value, values)]),
  );
  return { method: asked.method, path: asked.path, headers, body };
}

/** Signs in exactly as the fixture's `signIn` request says, and returns the session given. */
async function signIn(rig: Rig, phone: Phone): Promise<string> {
  const answered = await send(
    rig,
    filled(fixture.signIn.request, {
      deviceToken: phone.token,
      username: USERNAME,
      password: PASSWORD,
    }),
  );
  expect(answered.status).toBe(fixture.signIn.response.status);
  expect(Object.keys(answered.json).sort()).toEqual([...fixture.signIn.response.bodyKeys].sort());
  return String(answered.json["session"] ?? "");
}

async function signOut(rig: Rig, phone: Phone, session: string): Promise<void> {
  const answered = await send(rig, {
    method: "POST",
    path: "/sign-out",
    headers: {
      Authorization: `Bearer ${phone.token}`,
      "X-Session": session,
      "Content-Type": "application/json",
    },
    body: {},
  });
  expect(answered.status).toBe(200);
}

/** What one queued item is sent as: the mapping `StationRequests` makes in the Swift. */
function requestFor(item: QueuedItem): { path: string; body: Record<string, unknown> } {
  if (item.kind !== "command") return { path: "/say", body: { text: item.text, id: item.id } };
  return {
    path: "/api/command",
    body: { command: item.commandName ?? item.text, args: item.commandArgs ?? { text: item.text } },
  };
}

function meaningOf(status: number, need: string | null): Meaning {
  const row = fixture.answers.rows.find((r) => r.status === status && r.need === need);
  if (!row) throw new Error(`the fixture's answers have no row for ${status} (need: ${need})`);
  return row.meaning;
}

/**
 * The outbox's rules, walked over a scenario's queue and the answers written for it: which
 * request comes next, and what is left at the end. Written here a second time, apart from
 * the Swift, so the outcome in the file is derived and not merely asserted.
 */
function walk(scenario: Scenario): { outcome: Outcome; exchangesUsed: number } {
  const outcome: Outcome = {
    sent: 0,
    refused: [],
    heldBack: null,
    left: [],
    askedToSignInAgain: 0,
  };
  let session = "{session}";
  let next = 0;
  let stopped = false;
  for (const item of scenario.queue) {
    if (stopped) {
      outcome.left.push(item.text);
      continue;
    }
    for (;;) {
      const exchange = scenario.exchanges[next];
      if (!exchange) throw new Error(`${scenario.name}: no exchange written for "${item.text}"`);
      next += 1;
      const expected = requestFor(item);
      expect(exchange.request.method, scenario.name).toBe("POST");
      expect(exchange.request.path, scenario.name).toBe(expected.path);
      expect(exchange.request.body, scenario.name).toEqual(expected.body);
      expect(exchange.request.headers, scenario.name).toEqual({
        Authorization: "Bearer {deviceToken}",
        "X-Session": session,
        "Content-Type": "application/json",
      });
      const { status, body } = exchange.response;
      const need = typeof body["need"] === "string" ? body["need"] : null;
      const said = typeof body["error"] === "string" ? body["error"] : "";
      if (status === 401 && need === "sign-in" && outcome.askedToSignInAgain === 0) {
        outcome.askedToSignInAgain = 1;
        if (scenario.renewal !== null && scenario.renewal !== session) {
          session = scenario.renewal;
          continue;
        }
        outcome.heldBack = said;
        outcome.left.push(item.text);
        stopped = true;
        break;
      }
      const meaning = meaningOf(status, need);
      if (meaning === "sent") outcome.sent += 1;
      if (meaning === "refused") outcome.refused.push({ text: item.text, status, reason: said });
      if (meaning === "later") {
        if (status === 401 || need !== null) outcome.heldBack = said;
        outcome.left.push(item.text);
        stopped = true;
      }
      break;
    }
  }
  return { outcome, exchangesUsed: next };
}

let withAccount: Rig;
let withoutAccount: Rig;

beforeAll(async () => {
  withAccount = await startRig(true);
  withoutAccount = await startRig(false);
}, 120_000);

afterAll(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/** Brings a real Station to the state a scenario starts from, with one freshly paired phone. */
async function arrange(
  scenario: Scenario,
): Promise<{ rig: Rig; phone: Phone; values: Record<string, string> }> {
  const rig = scenario.station === "no-account" ? withoutAccount : withAccount;
  const phone = await pair(rig, `iPhone (${scenario.name})`.slice(0, 40));
  const values: Record<string, string> = { deviceToken: phone.token };
  switch (scenario.station) {
    case "signed-in":
      values["session"] = await signIn(rig, phone);
      break;
    case "signed-out":
      values["session"] = await signIn(rig, phone);
      await signOut(rig, phone, values["session"]);
      break;
    case "signed-in-again":
      // One session a device: the second sign-in ends the first.
      values["session"] = await signIn(rig, phone);
      values["newerSession"] = await signIn(rig, phone);
      break;
    case "signed-in-again-then-out":
      values["session"] = await signIn(rig, phone);
      values["newerSession"] = await signIn(rig, phone);
      await signOut(rig, phone, values["newerSession"]);
      break;
    case "no-account":
      // Whatever session the phone still holds from before: the Station never gets to it.
      values["session"] = randomBytes(32).toString("base64url");
      break;
    case "unpaired":
      values["session"] = await signIn(rig, phone);
      await rig.station.forget(phone.deviceId);
      break;
    case "says-used-up": {
      values["session"] = await signIn(rig, phone);
      for (let n = 1; n <= 12; n += 1) {
        const taken = await send(rig, {
          method: "POST",
          path: "/say",
          headers: {
            Authorization: `Bearer ${phone.token}`,
            "X-Session": values["session"],
            "Content-Type": "application/json",
          },
          body: { text: `message ${n} of this minute` },
        });
        expect(taken.status, `message ${n}`).toBe(202);
      }
      break;
    }
    default:
      throw new Error(`${scenario.name}: this test cannot arrange a Station "${scenario.station}"`);
  }
  rig.heard.length = 0;
  return { rig, phone, values };
}

describe("the iOS outbox's protocol, played against the Station the daemon builds", () => {
  it("pins the SHA-256 of the certificate's DER bytes, which is the fingerprint the PC shows", () => {
    const shown = withAccount.station.fingerprint() ?? "";
    // As the PC shows it: 32 pairs of hex digits with colons. The phone stores it bare.
    expect(shown).toMatch(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(withAccount.pin).toMatch(/^[0-9a-f]{64}$/);
    // The fixture's own certificate: its fingerprint is the SHA-256 of its DER bytes, the
    // same thing Node calls fingerprint256, so the XCTest pins what a real Station shows.
    const der = Buffer.from(fixture.certificate.derBase64, "base64");
    expect(createHash("sha256").update(der).digest("hex")).toBe(fixture.certificate.sha256);
    expect(new X509Certificate(der).fingerprint256.replaceAll(":", "").toLowerCase()).toBe(
      fixture.certificate.sha256,
    );
    expect(fixture.certificate.anotherSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fixture.certificate.anotherSha256).not.toBe(fixture.certificate.sha256);
  });

  it("refuses to talk to a server that shows another certificate", async () => {
    const wrong: Rig = { ...withAccount, pin: fixture.certificate.anotherSha256 };
    await expect(
      send(wrong, {
        method: "POST",
        path: "/say",
        headers: { "Content-Type": "application/json" },
        body: { text: "never sent" },
      }),
    ).rejects.toThrow(/not the pinned one/);
  });

  it("is turned away when it sends as the outbox used to: with no session, or with no device token", async () => {
    // What the audit found. The native outbox sent neither a session nor (its token being
    // read from a place nothing ever wrote to) a device token, so a real Station refused
    // every item: nothing queued on the phone could arrive.
    const phone = await pair(withAccount, "iPhone (as it was)");
    try {
      const session = await signIn(withAccount, phone);
      withAccount.heard.length = 0;
      const noSession = await send(withAccount, {
        method: "POST",
        path: "/say",
        headers: { Authorization: `Bearer ${phone.token}`, "Content-Type": "application/json" },
        body: { text: "queued on the phone" },
      });
      expect(noSession).toEqual({
        status: 401,
        json: { error: "Sign in first.", need: "sign-in" },
      });
      const noToken = await send(withAccount, {
        method: "POST",
        path: "/say",
        headers: { "X-Session": session, "Content-Type": "application/json" },
        body: { text: "queued on the phone" },
      });
      expect(noToken).toEqual({
        status: 401,
        json: { error: "This device is not paired with her." },
      });
      expect(withAccount.heard).toEqual([]);
    } finally {
      await withAccount.station.forget(phone.deviceId);
    }
  });

  it("gets its device token at pairing and its session at sign-in, both shaped as the fixture says", async () => {
    const phone = await pair(withAccount, "iPhone (shapes)");
    try {
      const session = await signIn(withAccount, phone);
      expect(phone.token).toMatch(shapeOf(fixture.shapes.deviceToken));
      expect(session).toMatch(shapeOf(fixture.shapes.session));
      // The Swift test's made-up values have the same shapes, or it would be testing nothing.
      expect(fixture.sample.deviceToken).toMatch(shapeOf(fixture.shapes.deviceToken));
      expect(fixture.sample.session).toMatch(shapeOf(fixture.shapes.session));
      expect(fixture.sample.newerSession).toMatch(shapeOf(fixture.shapes.session));
      expect(fixture.sample.newerSession).not.toBe(fixture.sample.session);
      // And its address is this machine, so even an unstubbed request would go nowhere else.
      expect(new URL(fixture.sample.address).hostname).toBe("127.0.0.1");
      expect(new URL(fixture.sample.address).protocol).toBe("https:");
    } finally {
      await withAccount.station.forget(phone.deviceId);
    }
  });

  it("is told the session by the Station's page through the hook the page already calls", () => {
    // The page keeps the device token under this key and calls this hook with the session
    // when its user signs in: the two things the app's bridge script relies on.
    expect(STATION_SCRIPT).toContain(`var TOKEN_KEY = "${fixture.page.tokenStorageKey}";`);
    expect(STATION_SCRIPT).toContain(`app.${fixture.page.sessionHook}(session)`);
    expect(STATION_SCRIPT).toContain(`app.${fixture.page.sessionHook}("")`);
  });

  it("has a rule for every answer a scenario writes, and names its scenarios once", () => {
    const names = fixture.scenarios.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    const words = fixture.scenarios.flatMap((s) => s.queue.filter((i) => i.kind !== "command"));
    for (const { id } of words) expect(id).toMatch(/^[\w-]{8,64}$/);
    expect(new Set(words.map(({ id }) => id)).size).toBe(words.length);
    const keys = fixture.answers.rows.map((r) => `${r.status} ${r.need}`);
    expect(new Set(keys).size).toBe(keys.length);
    // The rules decided earlier, as the table must have them.
    for (const row of fixture.answers.rows) {
      const { status, need } = row;
      const expected: Meaning =
        status >= 200 && status < 300
          ? "sent"
          : status === 401 || (status === 403 && need !== null)
            ? "later"
            : status === 408 || status === 429 || (status >= 500 && status !== 501)
              ? "later"
              : "refused";
      expect(row.meaning, `${status} (need: ${need})`).toBe(expected);
    }
  });

  it.each(fixture.scenarios.map((scenario) => [scenario.name, scenario] as const))(
    "%s",
    async (_name, scenario) => {
      // The outcome the file gives follows from its own answers by the rules.
      const walked = walk(scenario);
      expect(walked.exchangesUsed, "every exchange written is one the outbox makes").toBe(
        scenario.exchanges.length,
      );
      expect(walked.outcome).toEqual(scenario.outcome);

      // And those answers are the real Station's, to exactly these requests.
      const { rig, phone, values } = await arrange(scenario);
      try {
        const delivered: string[] = [];
        for (const exchange of scenario.exchanges) {
          const asked = filled(exchange.request, values);
          expect(JSON.stringify(asked), "no placeholder is left unfilled").not.toMatch(
            /\{[a-z]+\}/i,
          );
          const answered = await send(rig, asked);
          expect(
            { status: answered.status, body: answered.json },
            `${exchange.request.path} ${JSON.stringify(exchange.request.body)}`,
          ).toEqual(exchange.response);
          if (exchange.request.path === "/say" && answered.status === 202) {
            delivered.push(String(exchange.request.body["text"]));
          }
        }
        // What the file calls sent is what reached her, and nothing else did.
        expect(rig.heard).toEqual(delivered);
        expect(delivered.length).toBe(scenario.outcome.sent);
        // Had such an answer been lost, the phone would send the same again: she hears it once.
        for (const exchange of scenario.name === "delivered" ? scenario.exchanges : []) {
          const again = await send(rig, filled(exchange.request, values));
          expect({ status: again.status, body: again.json }).toEqual(exchange.response);
        }
        expect(rig.heard).toEqual(delivered);
      } finally {
        await rig.station.forget(phone.deviceId);
      }
    },
    60_000,
  );
});
