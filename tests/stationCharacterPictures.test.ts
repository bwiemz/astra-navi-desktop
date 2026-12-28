import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { writeSelfSignedCertFiles } from "../src/core/selfSignedCert.ts";
import { Station } from "../src/core/station.ts";
import {
  bundledCharacterPictures,
  CHARACTER_PICTURES,
  CHARACTER_PICTURES_PREFIX,
} from "../src/core/station/characterPictures.ts";
import { HEARTBEAT_MS } from "../src/core/station/types.ts";
import { stationPage } from "../src/core/stationPage.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

/**
 * Still pictures of the bundled Astra Navi go to a device that is paired and signed in, while
 * she is the character shown, and to nobody else. Nothing but those files can be asked for.
 */

const ROOT = join(import.meta.dirname, "..");
const PICTURES = join(ROOT, "assets", "models", "ai-navigator-pictures");
const FACE = `${CHARACTER_PICTURES_PREFIX}face-neutral.webp`;
const NAME = "captain";
const PASSWORD = "correct horse battery";

let dir = "";
let station: Station;
let port = 0;
let folder: string | null = PICTURES;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "astranavi-pictures-"));
  station = new Station({
    dir: join(dir, "station"),
    port: 0,
    onSay: () => true,
    onStop: () => undefined,
    passwordCost: 1 << 14,
    localAddresses: () => ["127.0.0.1"],
    mdns: false,
    characterPictures: () => folder,
    callsUser: () => "Captain Sam",
    makeCertificate: async (target) => {
      await writeSelfSignedCertFiles(join(target, "key.pem"), join(target, "cert.pem"), {
        commonName: "test",
        ipAddresses: ["127.0.0.1"],
        days: 2,
      });
    },
  });
  await station.start();
  await trustStation(station);
  port = Number(new URL(station.addresses()[0] ?? "").port);
  await station.setAccount(NAME, PASSWORD);
});

beforeEach(() => {
  folder = PICTURES;
});

afterAll(async () => {
  await station.stop();
  await rm(dir, { recursive: true, force: true });
});

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  json: Record<string, unknown>;
}

function call(
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<Answer> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const asking = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        ...trustedOn(port),
        agent: false,
        headers: {
          ...(payload ? { "Content-Type": "application/json" } : {}),
          ...options.headers,
        },
      },
      (answer) => {
        const parts: Buffer[] = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("end", () => {
          const body = Buffer.concat(parts);
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
          } catch {
            // not every answer is JSON
          }
          resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body, json });
        });
      },
    );
    asking.on("error", reject);
    asking.end(payload);
  });
}

interface Phone {
  id: string;
  paired: Record<string, string>;
  signedIn: Record<string, string>;
}

async function phone(): Promise<Phone> {
  const { code } = station.beginPairing();
  const paired = await call("/pair", { method: "POST", body: { code, name: "Phone" } });
  const token = { Authorization: `Bearer ${String(paired.json["token"])}` };
  const signedIn = await call("/sign-in", {
    method: "POST",
    headers: token,
    body: { username: NAME, password: PASSWORD },
  });
  expect(signedIn.status).toBe(200);
  return {
    id: (paired.json["device"] as { id: string }).id,
    paired: token,
    signedIn: { ...token, "X-Session": String(signedIn.json["session"]) },
  };
}

/** The first events of a device's stream, until `enough` says so. */
function events(
  headers: Record<string, string>,
  enough: (seen: Record<string, unknown>[]) => boolean,
): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const asking = request(
      {
        host: "127.0.0.1",
        port,
        path: "/events",
        ...trustedOn(port),
        agent: false,
        headers,
      },
      (answer) => {
        let text = "";
        answer.on("data", (part: Buffer) => {
          text += part.toString("utf8");
          const seen = text
            .split("\n\n")
            .filter((each) => each.startsWith("data: "))
            .map((each) => JSON.parse(each.slice(6)) as Record<string, unknown>);
          if (!enough(seen)) return;
          answer.destroy();
          resolve(seen);
        });
      },
    );
    asking.on("error", reject);
    asking.end();
  });
}

describe("pictures of her for a paired phone", () => {
  it("go whole to a device that is paired and signed in, and are kept by nobody on the way", async () => {
    const { signedIn, id } = await phone();
    for (const name of CHARACTER_PICTURES) {
      const answer = await call(`${CHARACTER_PICTURES_PREFIX}${name}`, { headers: signedIn });
      expect(answer.status, name).toBe(200);
      expect(answer.headers["content-type"]).toBe("image/webp");
      expect(answer.headers["cache-control"]).toBe("no-store");
      expect(answer.headers["x-content-type-options"]).toBe("nosniff");
      expect(answer.headers["cross-origin-resource-policy"]).toBe("same-origin");
      expect(answer.body.equals(await readFile(join(PICTURES, name))), name).toBe(true);
    }
    await station.forget(id);
    // Forgotten at the PC: the token and the session it was opened under are worth nothing.
    expect((await call(FACE, { headers: signedIn })).status).toBe(401);
  });

  it("are refused to a stranger, to a phone that has not signed in, and to a made-up session", async () => {
    const { paired, id } = await phone();
    const other = await phone();
    const refused: [string, Record<string, string>][] = [
      ["no token", {}],
      ["a made-up token", { Authorization: "Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
      ["paired only", paired],
      [
        "a made-up session",
        { ...paired, "X-Session": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      ],
      ["another phone's session", { ...paired, "X-Session": other.signedIn["X-Session"] ?? "" }],
    ];
    for (const [who, headers] of refused) {
      const answer = await call(FACE, { headers });
      expect(answer.status, who).toBe(401);
      expect(answer.body.includes("WEBP"), who).toBe(false);
    }
    await station.forget(id);
    await station.forget(other.id);
  });

  it("are not sent while a character of the user's own is shown", async () => {
    const { signedIn, id } = await phone();
    expect((await call(FACE, { headers: signedIn })).status).toBe(200);
    folder = null;
    expect((await call(FACE, { headers: signedIn })).status).toBe(404);
    await station.forget(id);
  });

  it("can be asked for by their names only: no other file, no other folder, no other method", async () => {
    const { signedIn, id } = await phone();
    const outside = join(dir, "station", "devices.json");
    for (const name of [
      "",
      "face-angry.webp",
      "FACE-NEUTRAL.webp",
      "face-neutral.png",
      "face-neutral.webp/",
      "face-neutral.webp%00.txt",
      "../ai-navigator/ai-navigator.pmx",
      "..%2fai-navigator%2fai-navigator.pmx",
      "%2e%2e/ai-navigator/textures/tex_face.png",
      "....//ai-navigator/LICENSE.txt",
      "..\\ai-navigator\\LICENSE.txt",
      "LICENSE.txt",
      outside,
      encodeURIComponent(outside),
    ]) {
      const answer = await call(CHARACTER_PICTURES_PREFIX + name.replace(/\\/g, "%5c"), {
        headers: signedIn,
      });
      expect(answer.status, name).toBe(404);
    }
    // What is asked behind a question mark is not read, as everywhere in the station.
    expect((await call(`${FACE}?file=../x`, { headers: signedIn })).status).toBe(200);
    for (const method of ["HEAD", "PUT", "DELETE", "OPTIONS"]) {
      const answer = await call(FACE, { method, headers: signedIn });
      expect(answer.status, method).toBe(405);
      expect(answer.body.length, method).toBe(0);
    }
    expect((await call(FACE, { method: "POST", headers: signedIn, body: {} })).status).toBe(404);
    await station.forget(id);
  });

  it("are not handed out in parts, and a part asked for is refused like the whole", async () => {
    const { signedIn, paired, id } = await phone();
    const range = { Range: "bytes=0-9" };
    const whole = await call(FACE, { headers: { ...signedIn, ...range } });
    expect(whole.status).toBe(200);
    expect(whole.headers["accept-ranges"]).toBeUndefined();
    expect(whole.headers["content-range"]).toBeUndefined();
    expect(whole.body.length).toBe((await stat(join(PICTURES, "face-neutral.webp"))).size);
    expect((await call(FACE, { headers: { ...paired, ...range } })).status).toBe(401);
    expect((await call(FACE, { headers: range })).status).toBe(401);
    await station.forget(id);
  });

  it("tells the page whether there are any, at the start and when another character is chosen", async () => {
    const { signedIn, id } = await phone();
    const hello = (await events(signedIn, (seen) => seen.length > 0))[0];
    expect(hello).toMatchObject({ type: "hello", pictures: true });
    folder = null;
    expect((await events(signedIn, (seen) => seen.length > 0))[0]).toMatchObject({
      type: "hello",
      pictures: false,
    });

    folder = PICTURES;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let opened = (): void => undefined;
      const open = new Promise<void>((resolve) => (opened = resolve));
      const told = events(signedIn, (seen) => {
        if (seen.length > 0) opened();
        return seen.some((each) => each["type"] === "pictures");
      });
      await open;
      folder = null;
      vi.advanceTimersByTime(HEARTBEAT_MS + 1);
      expect((await told).at(-1)).toEqual({ type: "pictures", pictures: false });
    } finally {
      vi.useRealTimers();
    }
    await station.forget(id);
  });

  it("are out of reach of what the phone keeps for when the PC is off", async () => {
    const worker = (await call("/sw.js")).body.toString("utf8");
    expect(worker).not.toContain(CHARACTER_PICTURES_PREFIX);
    expect(/BYPASS_PREFIXES = (\[.*?\]);/.exec(worker)?.[1]).toContain('"/api/"');
  });
});

describe("whose pictures they are", () => {
  it("are the bundled character's only while no other was brought in", async () => {
    const from = {
      bundledRoot: "/app",
      dataDir: await mkdtemp(join(dir, "data-")),
      characterBundle: null,
    };
    const there = join("/app", "assets", "models", "ai-navigator-pictures");
    expect(bundledCharacterPictures(from)).toBe(there);
    expect(bundledCharacterPictures({ ...from, characterBundle: "/home/x/mia.anpack" })).toBeNull();
    // An imported model file counts from the moment it lies there, whether it can be opened or not.
    for (const name of ["model.astranavi", "model.aichan"]) {
      await writeFile(join(from.dataDir, name), "");
      expect(bundledCharacterPictures(from), name).toBeNull();
      await rm(join(from.dataDir, name));
    }
    expect(bundledCharacterPictures(from)).toBe(there);
  });

  it("ship with the app: every one that can be asked for, small, and nothing else", async () => {
    expect((await readdir(PICTURES)).sort()).toEqual([...CHARACTER_PICTURES].sort());
    let total = 0;
    for (const name of CHARACTER_PICTURES) {
      const bytes = await readFile(join(PICTURES, name));
      expect(bytes.subarray(8, 12).toString("latin1"), name).toBe("WEBP");
      total += bytes.length;
    }
    expect(total).toBeLessThan(500_000);
    const packaging = await readFile(join(ROOT, "electron-builder.yml"), "utf8");
    expect(packaging).toMatch(/- from: assets\n\s+to: assets\n\s+filter:\n\s+- "\*\*\/\*"/);
    expect(packaging).not.toMatch(/!.*webp/);
  });

  it("stand under the licence of her model, and the notice says who gets them", async () => {
    const licence = await readFile(join(ROOT, "assets/models/ai-navigator/LICENSE.txt"), "utf8");
    expect(licence).toContain("ai-navigator-pictures");
    const notice = await readFile(join(ROOT, "NOTICE.md"), "utf8");
    expect(notice).not.toContain("contains no character art and never serves");
    expect(notice).toContain("paired and signed in");
    expect(notice).toMatch(/imported character[^.]*no picture/);
    expect(notice).toMatch(/model file, its textures and its animations are never sent/);
  });
});

describe("how her page travels", () => {
  it("is packed for whoever can unpack it, and is the same page either way", async () => {
    const plain = await call("/");
    const packed = await call("/", { headers: { "Accept-Encoding": "br;q=1.0, gzip;q=0.8" } });
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(packed.headers["content-encoding"]).toBe("gzip");
    for (const answer of [plain, packed]) {
      expect(answer.headers["vary"]).toBe("Accept-Encoding");
      expect(answer.headers["cache-control"]).toBe("no-store");
      expect(Number(answer.headers["content-length"])).toBe(answer.body.length);
    }
    expect(packed.body.length).toBeLessThan(plain.body.length / 3);
    const page = gunzipSync(packed.body).toString("utf8");
    const nonce = /<script nonce="([^"]+)">/.exec(page)?.[1] ?? "";
    expect(String(packed.headers["content-security-policy"])).toContain(`'nonce-${nonce}'`);
    expect(page).toBe(stationPage(nonce));
    const refused = await call("/", { headers: { "Accept-Encoding": "gzip;q=0, identity" } });
    expect(refused.headers["content-encoding"]).toBeUndefined();
  });

  it("is never packed when it is about the user", async () => {
    const { signedIn, id } = await phone();
    for (const path of ["/account", "/api/companion/state", "/state"]) {
      const answer = await call(path, { headers: { ...signedIn, "Accept-Encoding": "gzip" } });
      expect(answer.headers["content-encoding"], path).toBeUndefined();
      expect(answer.headers["cache-control"], path).toBe("no-store");
    }
    await station.forget(id);
  });

  it("greets by name on the owner's devices only: a guest's phone is not told it", async () => {
    const { signedIn, id } = await phone();
    const hello = async (): Promise<Record<string, unknown> | undefined> =>
      (await events(signedIn, (seen) => seen.length > 0))[0];
    expect(await hello()).toMatchObject({ type: "hello", calls: "Captain Sam" });
    await station.setDeviceIdentity(id, { role: "member", userId: "guest-1" });
    const guest = await hello();
    expect(guest).toMatchObject({ type: "hello", device: "Phone" });
    expect(guest).not.toHaveProperty("calls");
    await station.forget(id);
  });

  it("comes once: script and style are inside it and are not fetched a second time", async () => {
    const answer = await call("/");
    expect(String(answer.headers["link"])).not.toContain("station-app");
    expect(answer.body.toString("utf8")).not.toContain("/station-app");
    expect((await call("/station-app.js")).status).toBe(404);
    expect((await call("/station-app.css")).status).toBe(404);
  });
});
