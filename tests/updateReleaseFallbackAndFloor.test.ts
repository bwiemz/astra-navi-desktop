import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import {
  computeRuntimeManifestSha256,
  DEFAULT_SIGNED_MANIFEST_URL,
  MAX_MANIFEST_LIFETIME_MS,
  signManifestTimestampAttestation,
  signRuntimeManifest,
  UPDATE_FLOOR_SEALED_FILE,
  UpdateFloorStore,
  type SignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import {
  checkSignedRuntimeUpdate,
  type SignedRuntimeUpdateCheckResult,
} from "../src/core/updateCheck.ts";
import {
  advanceUpdateFloor,
  findUpdateRollback,
  type UpdateFloorState,
} from "../src/core/updateFloor.ts";

/**
 * Which release a person is offered, and what the sealed floor remembers of the releases that
 * were only looked at. Real signatures, a real sealed floor file, and a stand-in for GitHub.
 */

const DAY = 24 * 60 * 60 * 1000;
/** A Friday. */
const T0 = Date.parse("2027-01-01T00:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const seqOf = (ms: number): number => Math.floor(ms / 1000);

function keyPair(): { pub: string; priv: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    pub: publicKey.export({ type: "spki", format: "pem" }).toString(),
    priv: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
const root = keyPair();
const timestamp = keyPair();
const stranger = keyPair();

/** A release's manifest as release.yml signs it. */
function signedAt(version: string, atMs: number, key = root.priv): SignedRuntimeManifest {
  const base = "https://github.com/bwiemz/astra-navi-desktop/releases";
  return signRuntimeManifest(
    {
      schemaVersion: 1,
      sequenceNumber: seqOf(atMs),
      issuedAt: iso(atMs),
      expiresAt: iso(atMs + MAX_MANIFEST_LIFETIME_MS),
      appVersion: version,
      tag: `v${version}`,
      releaseUrl: `${base}/tag/v${version}`,
      minimumSafeVersion: version,
      rollbackFloor: seqOf(atMs),
      minCompanionProtocolVersion: 1,
      keyId: "release-test",
      artifacts: [
        {
          id: "app-linux-x64-appimage",
          kind: "app",
          version,
          platform: "linux",
          arch: "x64",
          format: "AppImage",
          url: `${base}/download/v${version}/Astra-Navi-Desktop-${version}.AppImage`,
          sha256: "a".repeat(64),
          sizeBytes: 1024,
          osSignaturePolicy: "ed25519-only",
        },
      ],
    },
    key,
  );
}

/** The same manifest after the weekly job countersigned it. */
function renewedAt(manifest: SignedRuntimeManifest, atMs: number): SignedRuntimeManifest {
  const { signature: _signature, timestampAttestation: _old, ...unsigned } = manifest;
  void _signature;
  void _old;
  return {
    ...manifest,
    timestampAttestation: signManifestTimestampAttestation(
      {
        schemaVersion: 1,
        manifestSha256: computeRuntimeManifestSha256(unsigned),
        sequenceNumber: seqOf(atMs),
        issuedAt: iso(atMs),
        expiresAt: iso(atMs + MAX_MANIFEST_LIFETIME_MS),
        keyId: "timestamp-test",
      },
      timestamp.priv,
    ),
  };
}

type Published = SignedRuntimeManifest | string | number | Error;
interface GitHub {
  /** Manifest behind `releases/latest`; a number is an HTTP status, a string a raw body. */
  latest: Published;
  /** Listed releases by tag. */
  tags?: Record<string, Published>;
  listStatus?: number;
}

function githubStandIn(hub: GitHub): { fetchImpl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const answer = (body: Published | undefined): Response => {
    if (body instanceof Error) throw body;
    if (body === undefined) return new Response("Not Found", { status: 404 });
    if (typeof body === "number") return new Response("", { status: body });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200 });
  };
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    if (url.includes("/releases/latest/download/")) return answer(hub.latest);
    if (url.startsWith("https://api.github.com/")) {
      if (hub.listStatus) return new Response("", { status: hub.listStatus });
      return new Response(
        JSON.stringify(
          Object.keys(hub.tags ?? {}).map((tag) => ({ tag_name: tag, draft: false, prerelease: tag.includes("-") })),
        ),
      );
    }
    const tag = /\/releases\/download\/([^/]+)\//.exec(url)?.[1] ?? "";
    return answer(hub.tags?.[tag]);
  }) as typeof fetch;
  return { fetchImpl, urls };
}

const dirs: string[] = [];
async function floorStore(): Promise<{ store: UpdateFloorStore; dir: string; enc: EncryptedStore }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-update-floor-"));
  dirs.push(dir);
  const enc = new EncryptedStore({ dataDir: dir, passphrase: "update-floor-test" });
  return { store: new UpdateFloorStore({ encryptedStore: enc }), dir, enc };
}

function look(
  currentVersion: string,
  hub: GitHub,
  nowMs: number,
  store?: UpdateFloorStore,
): Promise<SignedRuntimeUpdateCheckResult> {
  return checkSignedRuntimeUpdate({
    currentVersion,
    env: {},
    exists: () => false,
    platform: "linux",
    arch: "x64",
    execPath: "/opt/astra/astra-navi",
    trustedPublicKeysPem: [root.pub],
    trustedTimestampPublicKeysPem: [timestamp.pub],
    ...(store ? { floorStore: store } : {}),
    nowMs: () => nowMs,
    fetchImpl: githubStandIn(hub).fetchImpl,
  });
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("a tester is offered the newest release that verifies", () => {
  const stable = signedAt("1.0.0", T0);
  const beta = signedAt("1.1.0-beta.1", T0 + 2 * DAY);
  const now = T0 + 3 * DAY;

  it.each<[string, Published, RegExp]>([
    ["missing", 404, /could not be downloaded/],
    ["a server error", 503, /could not be downloaded/],
    ["cut off", new TypeError("terminated"), /could not be used/],
    ["empty", "", /could not be used/],
    ["not JSON", "<html>oops</html>", /could not be used/],
    ["expired", signedAt("1.1.0-beta.1", now - 31 * DAY), /has expired/],
    ["signed by another key", signedAt("1.1.0-beta.1", T0 + 2 * DAY, stranger.priv), /signature could not be verified/],
    ["changed after signing", { ...beta, appVersion: "1.1.0-beta.9" }, /signature could not be verified/],
    ["the manifest of another release", stable, /could not be used/],
  ])("offers the stable release and says so when the beta manifest is %s", async (_name, broken, why) => {
    const res = await look(
      "1.0.0-beta.8",
      { latest: stable, tags: { "v1.1.0-beta.1": broken, "v1.0.0": stable } },
      now,
    );
    expect(res.status).toBe("update-available");
    expect(res.latestVersion).toBe("1.0.0");
    expect(res.notices).toHaveLength(1);
    expect(res.notices?.[0]).toContain("v1.1.0-beta.1 is not offered");
    expect(res.notices?.[0]).toMatch(why);
  });

  it("offers a beta that verifies, with nothing to add", async () => {
    const res = await look(
      "1.0.0-beta.8",
      { latest: stable, tags: { "v1.1.0-beta.1": beta, "v1.0.0": stable } },
      now,
    );
    expect(res.latestVersion).toBe("1.1.0-beta.1");
    expect(res.notices).toBeUndefined();
  });

  it("offers the stable release when it is newer than every beta, with nothing to add", async () => {
    const res = await look(
      "1.0.0-beta.8",
      { latest: stable, tags: { "v1.0.0": stable, "v1.0.0-beta.9": "broken" } },
      now,
    );
    expect(res.latestVersion).toBe("1.0.0");
    expect(res.notices).toBeUndefined();
  });

  it("keeps the beta's reason when no stable release can stand in for it", async () => {
    const expired = signedAt("1.1.0-beta.1", now - 31 * DAY);
    const tags = { "v1.1.0-beta.1": expired };
    expect((await look("1.0.0-beta.8", { latest: 404, tags }, now)).errorCode).toBe("MANIFEST_EXPIRED");

    const forgedStable = signedAt("1.0.0", T0, stranger.priv);
    const bothBad = await look("1.0.0-beta.8", { latest: forgedStable, tags }, now);
    expect(bothBad.status).toBe("error");
    expect(bothBad.errorCode).toBe("MANIFEST_EXPIRED");

    // Going back from a beta to an older stable release is not an update.
    const ahead = await look("1.1.0-beta.0", { latest: stable, tags }, now);
    expect(ahead.status).toBe("error");
    expect(ahead.errorCode).toBe("MANIFEST_EXPIRED");
  });

  it.each<[string, Published]>([
    ["missing", 404],
    ["signed by another key", signedAt("1.0.0-beta.8", T0 + 2 * DAY, stranger.priv)],
  ])("offers the beta before the newest one, when that is %s and no stable release is out", async (_name, broken) => {
    const tags = {
      "v1.0.0-beta.6": signedAt("1.0.0-beta.6", T0),
      "v1.0.0-beta.8": broken,
      "v1.0.0-beta.7": signedAt("1.0.0-beta.7", T0 + DAY),
    };
    const behind = await look("1.0.0-beta.6", { latest: 404, tags }, now);
    expect(behind.status).toBe("update-available");
    expect(behind.latestVersion).toBe("1.0.0-beta.7");
    expect(behind.notices).toHaveLength(1);
    expect(behind.notices?.[0]).toContain("v1.0.0-beta.8 is not offered");

    const current = await look("1.0.0-beta.7", { latest: 404, tags }, now);
    expect(current.status).toBe("up-to-date");
    expect(current.notices?.[0]).toContain("v1.0.0-beta.8 is not offered");
  });

  it("names the newest release when nothing can be offered, and never an older one than the running app", async () => {
    const tags = { "v1.0.0-beta.8": 404, "v1.0.0-beta.6": signedAt("1.0.0-beta.6", T0) };
    const hub = githubStandIn({ latest: 404, tags });
    const res = await checkSignedRuntimeUpdate({
      currentVersion: "1.0.0-beta.7",
      env: {},
      exists: () => false,
      platform: "linux",
      arch: "x64",
      execPath: "/opt/astra/astra-navi",
      trustedPublicKeysPem: [root.pub],
      nowMs: () => now,
      fetchImpl: hub.fetchImpl,
    });
    expect(res.status).toBe("error");
    expect(res.errorCode).toBe("HTTP_ERROR");
    expect(res.reason).toBe(
      "The newest release v1.0.0-beta.8 could not be checked because its signed update information could not be downloaded.",
    );
    expect(hub.urls.filter((url) => url.includes("beta.6"))).toEqual([]);
  });

  it("gives up after three broken releases, and still offers the stable one", async () => {
    const tags: Record<string, Published> = { "v1.1.0-beta.1": beta };
    for (const n of [2, 3, 4]) tags[`v1.1.0-beta.${n}`] = 404;
    const res = await look("1.0.0-beta.8", { latest: stable, tags }, now);
    expect(res.latestVersion).toBe("1.0.0");
    expect(res.notices?.[0]).toContain("v1.1.0-beta.4 is not offered");
    delete tags["v1.1.0-beta.4"];
    expect((await look("1.0.0-beta.8", { latest: stable, tags }, now)).latestVersion).toBe("1.1.0-beta.1");
  });

  it("never offers a forged stable release in place of a broken beta", async () => {
    const res = await look(
      "1.0.0-beta.8",
      { latest: signedAt("1.0.0", T0, stranger.priv), tags: { "v1.1.0-beta.1": 404 } },
      now,
    );
    expect(res.status).toBe("error");
    expect(res.latestVersion).toBeUndefined();
  });

  it("does not ask for betas for someone on a stable release", async () => {
    const hub = githubStandIn({ latest: stable, tags: { "v1.1.0-beta.1": beta } });
    const res = await checkSignedRuntimeUpdate({
      currentVersion: "1.0.0",
      env: {},
      exists: () => false,
      platform: "linux",
      arch: "x64",
      execPath: "/opt/astra/astra-navi",
      trustedPublicKeysPem: [root.pub],
      nowMs: () => now,
      fetchImpl: hub.fetchImpl,
    });
    expect(res.status).toBe("up-to-date");
    expect(hub.urls).toEqual([DEFAULT_SIGNED_MANIFEST_URL]);
  });

  it("says that the list of releases could not be read instead of calling the stable release a rollback", async () => {
    const ahead = await look("1.1.0-beta.1", { latest: stable, listStatus: 403 }, now);
    expect(ahead.status).toBe("error");
    expect(ahead.errorCode).toBe("RELEASE_LIST_UNAVAILABLE");
    expect(ahead.reason).toMatch(/list of releases could not be read/);

    const noStableYet = await look("1.0.0-beta.8", { latest: 404, listStatus: 403 }, now);
    expect(noStableYet.errorCode).toBe("RELEASE_LIST_UNAVAILABLE");
    // Any other trouble with the stable release keeps its own reason.
    const forged = signedAt("1.0.0", T0, stranger.priv);
    expect((await look("1.0.0-beta.8", { latest: forged, listStatus: 403 }, now)).errorCode).toBe("SIGNATURE_FAILED");

    const behind = await look("1.0.0-beta.8", { latest: stable, listStatus: 403 }, now);
    expect(behind.latestVersion).toBe("1.0.0");
    expect(behind.notices?.[0]).toMatch(/list of releases could not be read/);
  });
});

describe("looking at a release does not decide what may be installed later", () => {
  it("keeps offering stable releases after a beta was seen, installed or withdrawn", async () => {
    const { store } = await floorStore();
    const stable = signedAt("1.0.0", T0);
    const beta = signedAt("1.1.0-beta.1", T0 + 5 * DAY);
    const tags = { "v1.1.0-beta.1": beta, "v1.0.0": stable };
    expect((await look("1.0.0-beta.8", { latest: stable, tags }, T0 + 6 * DAY, store)).latestVersion).toBe("1.1.0-beta.1");
    expect((await store.load())?.minInstalledVersion).toBe("1.0.0-beta.8");

    // The stable release was signed before the beta that was seen.
    expect((await look("1.0.0", { latest: stable, tags }, T0 + 7 * DAY, store)).status).toBe("up-to-date");
    expect((await store.load())?.minInstalledVersion).toBe("1.0.0");

    const hotfix = signedAt("1.0.1", T0 + 8 * DAY);
    expect((await look("1.0.0", { latest: hotfix, tags }, T0 + 9 * DAY, store)).latestVersion).toBe("1.0.1");
    // The same for a tester whose beta was taken back before 1.0.1 came out.
    const tester = await look("1.0.0-beta.8", { latest: hotfix, tags: { "v1.0.1": hotfix } }, T0 + 9 * DAY, store);
    expect(tester.latestVersion).toBe("1.0.1");
  });

  it("recovers a floor that an earlier build raised to a beta it had only seen", async () => {
    const legacy = {
      version: 1,
      sequenceNumber: seqOf(T0 + 5 * DAY),
      rootSequenceNumber: seqOf(T0 + 5 * DAY),
      minInstalledVersion: "1.1.0-beta.1",
      lastManifestIssuedAt: iso(T0 + 5 * DAY),
      updatedAt: iso(T0 + 5 * DAY),
    };
    const { store, dir, enc } = await floorStore();
    const writeLegacy = (): Promise<void> =>
      new SealedDocument(join(dir, "update-floor.json"), enc, UPDATE_FLOOR_SEALED_FILE).write(
        JSON.stringify(legacy),
      );
    await writeLegacy();
    const stable = signedAt("1.0.0", T0);
    expect((await look("1.0.0", { latest: stable }, T0 + 7 * DAY, store)).status).toBe("up-to-date");
    const recovered = await store.load();
    expect(recovered?.minInstalledVersion).toBe("1.0.0");
    // The beta is still remembered: an older signed pre-release is refused.
    expect(recovered?.rootSequenceNumber).toBe(legacy.rootSequenceNumber);

    // Recording the healthy first start of the stable update does not fail on such a floor.
    await writeLegacy();
    const after = await store.advanceFloor({
      sequenceNumber: seqOf(T0 + 6 * DAY),
      rootSequenceNumber: seqOf(T0 + 6 * DAY),
      minInstalledVersion: "1.0.1",
      lastManifestIssuedAt: iso(T0 + 6 * DAY),
    });
    expect(after.minInstalledVersion).toBe("1.0.1");
  });

  it("keeps the installed version when only a component's release is recorded", async () => {
    const { store } = await floorStore();
    const entry = {
      sequenceNumber: seqOf(T0),
      rootSequenceNumber: seqOf(T0),
      lastManifestIssuedAt: iso(T0),
    };
    await store.advanceFloor({ ...entry, releaseVersion: "1.0.0", minInstalledVersion: "1.0.0" });
    const after = await store.advanceFloor({
      ...entry,
      sequenceNumber: entry.sequenceNumber + 5,
      rootSequenceNumber: entry.rootSequenceNumber + 5,
      releaseVersion: "1.2.0",
    });
    expect(after.minInstalledVersion).toBe("1.0.0");
    expect(after.releaseVersion).toBe("1.2.0");
  });

  it("offers a beta once its manifest is repaired, though the stable release in its place was signed later", async () => {
    const { store } = await floorStore();
    const beta = signedAt("1.1.0-beta.1", T0);
    const stable = signedAt("1.0.1", T0 + 2 * DAY);
    const broken = { latest: stable, tags: { "v1.1.0-beta.1": 404, "v1.0.1": stable } };
    expect((await look("1.0.0-beta.8", broken, T0 + 3 * DAY, store)).latestVersion).toBe("1.0.1");
    const repaired = { latest: stable, tags: { "v1.1.0-beta.1": beta, "v1.0.1": stable } };
    expect((await look("1.0.0-beta.8", repaired, T0 + 4 * DAY, store)).latestVersion).toBe("1.1.0-beta.1");
  });

  it.each([false, true])(
    "offers a beta again after GitHub's list was unreadable once (beta seen before: %s)",
    async (seenBefore) => {
      const { store } = await floorStore();
      const beta = signedAt("1.1.0-beta.1", T0);
      const patch = signedAt("1.0.1", T0 + DAY);
      const healthy = { latest: patch, tags: { "v1.1.0-beta.1": beta, "v1.0.1": patch } };
      if (seenBefore) await look("1.0.0-beta.8", healthy, T0 + 2 * DAY, store);
      const limited = await look("1.0.0-beta.8", { ...healthy, listStatus: 403 }, T0 + 3 * DAY, store);
      expect(limited.latestVersion).toBe("1.0.1");
      const again = await look("1.0.0-beta.8", healthy, T0 + 4 * DAY, store);
      expect(again.latestVersion).toBe("1.1.0-beta.1");
      expect(again.notices).toBeUndefined();

      // Once a readable list names nothing newer than the patch, the beta counts as withdrawn.
      await look("1.0.0-beta.8", { latest: patch, tags: { "v1.0.1": patch } }, T0 + 5 * DAY, store);
      expect((await look("1.0.0-beta.8", healthy, T0 + 6 * DAY, store)).latestVersion).toBe("1.0.1");
    },
  );
});

describe("a release signed before the Monday renewal and published after it", () => {
  const beta7 = signedAt("1.0.0-beta.7", T0);
  const sunday = T0 + 9 * DAY + 18 * 60 * 60 * 1000;
  const monday = T0 + 10 * DAY + 6 * 60 * 60 * 1000;
  const beta8 = signedAt("1.0.0-beta.8", sunday);

  it("is offered at once, before the next renewal and after it", async () => {
    const { store } = await floorStore();
    const before = { latest: 404, tags: { "v1.0.0-beta.7": renewedAt(beta7, monday) } };
    expect((await look("1.0.0-beta.7", before, monday + 60_000, store)).status).toBe("up-to-date");
    const published = { latest: 404, tags: { ...before.tags, "v1.0.0-beta.8": beta8 } };
    expect((await look("1.0.0-beta.7", published, monday + DAY, store)).latestVersion).toBe("1.0.0-beta.8");
    const renewed = { latest: 404, tags: { "v1.0.0-beta.8": renewedAt(beta8, monday + 7 * DAY) } };
    expect((await look("1.0.0-beta.7", renewed, monday + 8 * DAY, store)).latestVersion).toBe("1.0.0-beta.8");
    // Its own renewal is not taken back afterwards.
    const replay = await look("1.0.0-beta.7", published, monday + 9 * DAY, store);
    expect(replay.errorCode).toBe("SEQUENCE_ROLLBACK");
  });

  it("does not let an older release pass with a fresher renewal", async () => {
    const { store } = await floorStore();
    const seen = { latest: 404, tags: { "v1.0.0-beta.8": beta8 } };
    expect((await look("1.0.0-beta.6", seen, sunday + 60_000, store)).latestVersion).toBe("1.0.0-beta.8");
    const old = { latest: 404, tags: { "v1.0.0-beta.7": renewedAt(beta7, monday + 7 * DAY) } };
    const res = await look("1.0.0-beta.6", old, monday + 8 * DAY, store);
    expect(res.status).toBe("error");
    expect(res.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(res.reason).toContain("already seen v1.0.0-beta.8");
  });
});

describe("rollbacks that stay refused", () => {
  const old = signedAt("1.0.1", T0);
  const newer = signedAt("1.0.2", T0 + 5 * DAY);

  it("refuses an older stable release after a newer one was seen, renewed or not", async () => {
    const { store } = await floorStore();
    expect((await look("1.0.0", { latest: newer }, T0 + 6 * DAY, store)).latestVersion).toBe("1.0.2");
    for (const replay of [old, renewedAt(old, T0 + 7 * DAY)]) {
      expect((await look("1.0.0", { latest: replay }, T0 + 8 * DAY, store)).errorCode).toBe("SEQUENCE_ROLLBACK");
    }
    // A beta seen in between does not open the stable line again.
    const beta = signedAt("1.1.0-beta.1", T0 + 9 * DAY);
    await look("1.0.0-beta.9", { latest: newer, tags: { "v1.1.0-beta.1": beta } }, T0 + 10 * DAY, store);
    expect((await look("1.0.0", { latest: old }, T0 + 11 * DAY, store)).errorCode).toBe("SEQUENCE_ROLLBACK");
  });

  it("refuses an older stable release for a tester who was only ever offered the beta", async () => {
    const { store } = await floorStore();
    const beta = signedAt("1.1.0-beta.1", T0 + 7 * DAY);
    const honest = { latest: newer, tags: { "v1.1.0-beta.1": beta, "v1.0.2": newer } };
    expect((await look("1.0.0-beta.8", honest, T0 + 8 * DAY, store)).latestVersion).toBe("1.1.0-beta.1");
    for (const replay of [old, renewedAt(old, T0 + 9 * DAY)]) {
      const lists: Record<string, Published>[] = [
        { "v1.0.1": replay },
        { "v1.0.1": replay, "v1.1.0-beta.1": 404 },
      ];
      for (const tags of lists) {
        const res = await look("1.0.0-beta.8", { latest: replay, tags }, T0 + 10 * DAY, store);
        expect(res.status).toBe("error");
        expect(res.latestVersion).toBeUndefined();
      }
    }

    // What was really published stays on offer: the beta, the stable release and the next one.
    expect((await look("1.0.0-beta.8", honest, T0 + 11 * DAY, store)).latestVersion).toBe("1.1.0-beta.1");
    const withdrawn = { latest: newer, tags: { "v1.0.2": newer } };
    expect((await look("1.0.0-beta.8", withdrawn, T0 + 11 * DAY, store)).latestVersion).toBe("1.0.2");
    const next = signedAt("1.0.3", T0 + 12 * DAY);
    expect((await look("1.0.0-beta.8", { latest: next }, T0 + 13 * DAY, store)).latestVersion).toBe("1.0.3");
  });

  describe("a beta below a stable release that was seen", () => {
    const beta9 = signedAt("1.0.0-beta.9", T0 + DAY);
    const stable = signedAt("1.0.0", T0 + 3 * DAY);
    const nextLine = signedAt("1.1.0-beta.1", T0);
    const now = T0 + 4 * DAY;

    it.each<[string, GitHub, string]>([
      [
        "GitHub's list could not be read",
        { latest: stable, tags: { "v1.0.0": stable, "v1.0.0-beta.9": beta9 }, listStatus: 403 },
        "1.0.0",
      ],
      [
        "the newest beta was broken",
        { latest: stable, tags: { "v1.1.0-beta.1": 404, "v1.0.0": stable, "v1.0.0-beta.9": beta9 } },
        "1.0.0",
      ],
      [
        "a beta of the next version was offered",
        { latest: stable, tags: { "v1.1.0-beta.1": nextLine, "v1.0.0": stable } },
        "1.1.0-beta.1",
      ],
    ])("is refused when it was signed first, though %s", async (_name, hub, offered) => {
      const { store } = await floorStore();
      expect((await look("1.0.0-beta.8", hub, now, store)).latestVersion).toBe(offered);
      const replay = renewedAt(beta9, now + DAY);
      for (const old of [
        { latest: 404, tags: { "v1.0.0-beta.9": replay } },
        { latest: replay, tags: { "v1.0.0-beta.9": replay } },
      ]) {
        const res = await look("1.0.0-beta.8", old, now + DAY, store);
        expect(res.status).toBe("error");
        expect(res.errorCode).toBe("SEQUENCE_ROLLBACK");
        expect(res.reason).toContain("already seen v1.0.0, which may have been withdrawn");
      }
      // The next version's beta stays welcome, though it was signed before the stable release.
      const honest = { latest: stable, tags: { "v1.1.0-beta.1": nextLine, "v1.0.0": stable } };
      expect((await look("1.0.0-beta.8", honest, now + 2 * DAY, store)).latestVersion).toBe("1.1.0-beta.1");
    });

    it("is offered when it was signed after that stable release", async () => {
      const { store } = await floorStore();
      const early = signedAt("1.1.0", T0);
      const limited = { latest: early, tags: { "v1.1.0": early }, listStatus: 403 };
      expect((await look("1.0.0-beta.8", limited, T0 + DAY, store)).latestVersion).toBe("1.1.0");
      const later = signedAt("1.0.1-beta.1", T0 + 2 * DAY);
      const res = await look("1.0.0-beta.8", { latest: 404, tags: { "v1.0.1-beta.1": later } }, now, store);
      expect(res.latestVersion).toBe("1.0.1-beta.1");
    });
  });

  it("remembers a higher version when a patch for an older line was signed after it", async () => {
    const { store } = await floorStore();
    const beta1 = signedAt("1.1.0-beta.1", T0);
    const beta2 = signedAt("1.1.0-beta.2", T0 + 3 * DAY);
    const higher = signedAt("1.1.0", T0 + DAY);
    const patch = signedAt("1.0.1", T0 + 2 * DAY);
    const now = T0 + 4 * DAY;
    for (const latest of [higher, patch]) {
      const res = await look("1.0.0-beta.8", { latest, listStatus: 403 }, now, store);
      expect(res.latestVersion).toBe(latest.appVersion);
    }
    const replay = await look("1.0.0-beta.8", { latest: 404, tags: { "v1.1.0-beta.1": renewedAt(beta1, now) } }, now, store);
    expect(replay.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(replay.reason).toContain("already seen v1.1.0,");
    const later = await look("1.0.0-beta.8", { latest: 404, tags: { "v1.1.0-beta.2": beta2 } }, now, store);
    expect(later.latestVersion).toBe("1.1.0-beta.2");
  });

  it("keeps only the releases that can still refuse something", () => {
    const seenAfter = (...releases: [string, number][]): string[] => {
      let floor: UpdateFloorState | null = null;
      for (const [version, day] of releases) {
        const at = T0 + day * DAY;
        const release = { version, rootSequenceNumber: seqOf(at), sequenceNumber: seqOf(at), issuedAt: iso(at) };
        floor = { ...advanceUpdateFloor(floor, release, { installedVersion: "1.0.0-beta.8" }), updatedAt: iso(at) };
      }
      return (floor?.seenReleases ?? []).map((seen) => seen.version).sort();
    };
    expect(seenAfter(["1.0.0-beta.9", 1], ["1.0.0-beta.10", 2], ["1.0.0", 3], ["1.0.1", 4])).toEqual([
      "1.0.0-beta.10",
      "1.0.1",
    ]);
    expect(seenAfter(["1.1.0", 1], ["1.0.1", 2], ["1.0.1", 2])).toEqual(["1.0.1", "1.1.0"]);
    expect(seenAfter(["1.1.0", 1], ["1.0.1", 2], ["1.1.1", 3])).toEqual(["1.1.1"]);
  });

  it("remembers a beta that was offered in place of a broken newer one", async () => {
    const { store } = await floorStore();
    const beta9 = signedAt("1.0.0-beta.9", T0);
    const beta10 = signedAt("1.0.0-beta.10", T0 + DAY);
    const newest = signedAt("1.1.0-beta.1", T0 - DAY);
    const seen = renewedAt(beta10, T0 + 8 * DAY);
    const tags = { "v1.0.0-beta.9": beta9, "v1.0.0-beta.10": seen, "v1.1.0-beta.1": 404 };
    expect((await look("1.0.0-beta.8", { latest: 404, tags }, T0 + 9 * DAY, store)).latestVersion).toBe("1.0.0-beta.10");

    const older = { latest: 404, tags: { "v1.0.0-beta.9": renewedAt(beta9, T0 + 10 * DAY) } };
    const refused = await look("1.0.0-beta.8", older, T0 + 10 * DAY, store);
    expect(refused.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(refused.reason).toContain("already seen v1.0.0-beta.10");
    const oldRenewal = { latest: 404, tags: { "v1.0.0-beta.10": renewedAt(beta10, T0 + 7 * DAY) } };
    const stale = await look("1.0.0-beta.8", oldRenewal, T0 + 10 * DAY, store);
    expect(stale.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(stale.reason).toContain("older update information for v1.0.0-beta.10");

    // Beta 10 itself stays on offer, and so does the newest beta once its manifest is back.
    const same = { latest: 404, tags: { "v1.0.0-beta.10": seen } };
    const mended = { latest: 404, tags: { ...tags, "v1.1.0-beta.1": newest } };
    const { store: other } = await floorStore();
    await look("1.0.0-beta.8", { latest: 404, tags }, T0 + 9 * DAY, other);
    expect((await look("1.0.0-beta.8", mended, T0 + 10 * DAY, other)).latestVersion).toBe("1.1.0-beta.1");
    expect((await look("1.0.0-beta.8", same, T0 + 10 * DAY, store)).latestVersion).toBe("1.0.0-beta.10");
    const next = { latest: 404, tags: { "v1.0.0-beta.11": signedAt("1.0.0-beta.11", T0 + 2 * DAY) } };
    expect((await look("1.0.0-beta.8", next, T0 + 11 * DAY, store)).latestVersion).toBe("1.0.0-beta.11");
  });

  describe("a floor of an earlier build, whose root number is that of the first release it saw", () => {
    const releases = (versions: [string, string, string, string]): SignedRuntimeManifest[] =>
      versions.map((version, i) => signedAt(version, T0 + i * DAY));
    const publish = (release: SignedRuntimeManifest): GitHub =>
      release.appVersion.includes("-")
        ? { latest: 404, tags: { [release.tag]: release } }
        : { latest: release };

    it.each<[string, [string, string, string, string]]>([
      ["1.0.0-beta.8", ["1.0.0-beta.8", "1.0.0-beta.9", "1.0.0-beta.10", "1.0.0-beta.11"]],
      ["1.0.0", ["1.0.0", "1.0.1", "1.0.2", "1.0.3"]],
    ])("holds a lower version to its root number (running %s)", async (running, versions) => {
      const [first, middle, last, next] = releases(versions) as [
        SignedRuntimeManifest,
        SignedRuntimeManifest,
        SignedRuntimeManifest,
        SignedRuntimeManifest,
      ];
      const legacyStore = async (): Promise<UpdateFloorStore> => {
        const { store, dir, enc } = await floorStore();
        await new SealedDocument(join(dir, "update-floor.json"), enc, UPDATE_FLOOR_SEALED_FILE).write(
          JSON.stringify({
            version: 1,
            sequenceNumber: last.sequenceNumber,
            rootSequenceNumber: first.sequenceNumber,
            minInstalledVersion: last.appVersion,
            lastManifestIssuedAt: last.issuedAt,
            updatedAt: last.issuedAt,
          }),
        );
        return store;
      };
      const now = T0 + 5 * DAY;
      const replay = publish(renewedAt(middle, now));

      const store = await legacyStore();
      const res = await look(running, replay, now, store);
      expect(res.errorCode).toBe("SEQUENCE_ROLLBACK");
      expect(res.reason).toContain(`already seen v${last.appVersion}`);
      expect((await look(running, publish(last), now, store)).latestVersion).toBe(last.appVersion);
      expect((await look(running, publish(next), now, store)).latestVersion).toBe(next.appVersion);

      // A release that is not the newest one is recorded first: the old numbers stay what they are.
      const carried = await legacyStore();
      const kind = last.appVersion.includes("-") ? "1.0.0" : "1.1.0-beta.1";
      await carried.advanceFloor({
        releaseVersion: kind,
        sequenceNumber: first.sequenceNumber,
        rootSequenceNumber: first.sequenceNumber,
        minInstalledVersion: running,
        lastManifestIssuedAt: first.issuedAt,
        notNewest: true,
      });
      expect((await look(running, replay, now, carried)).errorCode).toBe("SEQUENCE_ROLLBACK");
      expect((await look(running, publish(last), now, carried)).latestVersion).toBe(last.appVersion);

      // A lower version that was signed after everything seen is a real new release.
      const respun = publish(signedAt(middle.appVersion, T0 + 4 * DAY));
      expect((await look(running, respun, now, await legacyStore())).latestVersion).toBe(middle.appVersion);
    });
  });

  it("does not record a forged stable release seen next to a beta", async () => {
    const { store } = await floorStore();
    const beta = signedAt("1.1.0-beta.1", T0 + 7 * DAY);
    const forged = signedAt("1.0.9", T0 + 7 * DAY, stranger.priv);
    const res = await look("1.0.0-beta.8", { latest: forged, tags: { "v1.1.0-beta.1": beta } }, T0 + 8 * DAY, store);
    expect(res.latestVersion).toBe("1.1.0-beta.1");
    expect((await store.load())?.seenReleases?.map((seen) => seen.version)).toEqual(["1.1.0-beta.1"]);
    expect((await look("1.0.0-beta.8", { latest: newer }, T0 + 9 * DAY, store)).latestVersion).toBe("1.0.2");
  });

  it("refuses an older beta in place of a broken one when a newer beta was seen", async () => {
    const { store } = await floorStore();
    const betas = {
      "v1.1.0-beta.1": signedAt("1.1.0-beta.1", T0 + DAY),
      "v1.1.0-beta.2": signedAt("1.1.0-beta.2", T0 + 2 * DAY),
    };
    await look("1.0.0-beta.8", { latest: 404, tags: betas }, T0 + 3 * DAY, store);
    const broken = { latest: 404, tags: { ...betas, "v1.1.0-beta.2": 404 } };
    const res = await look("1.0.0-beta.8", broken, T0 + 4 * DAY, store);
    expect(res.status).toBe("error");
    expect(res.reason).toContain("v1.1.0-beta.2");
  });

  it.each([
    ["1.0.0-beta.7", "1.0.0-beta.8"],
    ["1.0.0", "1.0.1"],
  ])("tells someone on %s in plain words that %s may have been withdrawn", async (running, seen) => {
    const { store } = await floorStore();
    const hubWith = (release: SignedRuntimeManifest): GitHub =>
      running.includes("-")
        ? { latest: 404, tags: { [release.tag]: release } }
        : { latest: release };
    const own = hubWith(signedAt(running, T0));
    expect((await look(running, hubWith(signedAt(seen, T0 + DAY)), T0 + 2 * DAY, store)).latestVersion).toBe(seen);
    const res = await look(running, own, T0 + 3 * DAY, store);
    expect(res.status).toBe("error");
    expect(res.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(res.reason).toContain(`already seen v${seen}, which may have been withdrawn`);
    expect(res.reason).not.toMatch(/TUF|sequenceNumber|manifest|floor|\d{10}/);
    // The exact numbers are kept for the log.
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).toMatch(/root floor \d{10}/);

    const respin = hubWith(signedAt(running.includes("-") ? "1.0.0-beta.9" : "1.0.2", T0 + 4 * DAY));
    expect((await look(running, respin, T0 + 5 * DAY, store)).status).toBe("update-available");
  });

  it("tells in plain words that a higher version was signed before a lower one seen earlier", async () => {
    const { store } = await floorStore();
    const patch = signedAt("1.0.1", T0 + 5 * DAY);
    const higher = signedAt("1.0.2", T0);
    expect((await look("1.0.0", { latest: patch }, T0 + 6 * DAY, store)).latestVersion).toBe("1.0.1");
    const res = await look("1.0.0", { latest: higher }, T0 + 7 * DAY, store);
    expect(res.status).toBe("error");
    expect(res.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(res.reason).toContain("newest release published now is v1.0.2, but it was signed before v1.0.1");
    expect(res.reason).not.toMatch(/TUF|sequenceNumber|manifest|floor|withdrawn|\d{10}/);
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).toMatch(/root floor \d{10}/);

    // Signed again after that release, it is offered.
    const respin = signedAt("1.0.2", T0 + 8 * DAY);
    expect((await look("1.0.0", { latest: respin }, T0 + 9 * DAY, store)).latestVersion).toBe("1.0.2");
  });

  it("refuses an older renewal of the same release", async () => {
    const { store } = await floorStore();
    expect((await look("1.0.0", { latest: renewedAt(newer, T0 + 20 * DAY) }, T0 + 21 * DAY, store)).status).toBe("update-available");
    const res = await look("1.0.0", { latest: renewedAt(newer, T0 + 13 * DAY) }, T0 + 21 * DAY, store);
    expect(res.errorCode).toBe("SEQUENCE_ROLLBACK");
    expect(res.reason).toContain("older update information for v1.0.2");
    expect(res.reason).not.toContain("withdrawn");
  });

  it("refuses a withdrawn beta that was signed before the stable release seen since", async () => {
    const { store } = await floorStore();
    const beta = signedAt("1.1.0-beta.1", T0);
    await look("1.0.0-beta.8", { latest: newer, tags: { "v1.1.0-beta.1": beta } }, T0 + 6 * DAY, store);
    await look("1.0.0-beta.8", { latest: newer, tags: { "v1.0.2": newer } }, T0 + 7 * DAY, store);
    const res = await look(
      "1.0.0-beta.8",
      { latest: newer, tags: { "v1.1.0-beta.1": beta, "v1.0.2": newer } },
      T0 + 8 * DAY,
      store,
    );
    // The beta is passed over, and the valid stable release is still offered.
    expect(res.latestVersion).toBe("1.0.2");
    expect(res.notices?.[0]).toMatch(/signed before a release that this app has already seen/);
  });

  it("refuses a release below the running version, whatever the floor says", async () => {
    const { store } = await floorStore();
    const reSigned = signedAt("1.0.1", T0 + 9 * DAY);
    expect((await look("1.0.2", { latest: reSigned }, T0 + 10 * DAY, store)).errorCode).toBe("VERSION_ROLLBACK");
    expect((await look("1.0.2", { latest: reSigned }, T0 + 10 * DAY)).errorCode).toBe("VERSION_ROLLBACK");
  });

  it("stops when the sealed floor was tampered with, and offers nothing", async () => {
    const { store, dir } = await floorStore();
    await look("1.0.0", { latest: newer }, T0 + 6 * DAY, store);
    await writeFile(join(dir, UPDATE_FLOOR_SEALED_FILE), "tampered", "utf8");
    const res = await look("1.0.0", { latest: newer }, T0 + 6 * DAY, store);
    expect(res.status).toBe("error");
    expect(res.reason).toMatch(/fail-closed/i);
  });

  it("keeps what a floor without a root number knows when only a stable release is recorded", () => {
    const at = (days: number): number => seqOf(T0 + days * DAY);
    const legacy: UpdateFloorState = {
      version: 1,
      sequenceNumber: at(20),
      minInstalledVersion: "1.1.0-beta.3",
      lastManifestIssuedAt: iso(T0 + 20 * DAY),
      updatedAt: iso(T0 + 20 * DAY),
    };
    const release = (version: string, day: number) => ({
      version,
      rootSequenceNumber: at(day),
      sequenceNumber: at(day),
      issuedAt: iso(T0 + day * DAY),
    });
    const candidate = (version: string, day: number) => ({
      version,
      rootSequenceNumber: at(day),
      freshness: { sequenceNumber: at(day), issuedAt: iso(T0 + day * DAY) },
    });
    const running = "1.0.0-beta.8";
    for (const notNewest of [true, false]) {
      const floor: UpdateFloorState = {
        ...advanceUpdateFloor(legacy, release("1.0.0", 2), { installedVersion: running, notNewest }),
        updatedAt: iso(T0 + 21 * DAY),
      };
      expect(findUpdateRollback(floor, candidate("1.1.0-beta.1", 5), running)?.code).toBe("SEQUENCE_ROLLBACK");
      // Signed before the renewal that the old number came from, and still newer.
      expect(findUpdateRollback(floor, candidate("1.1.0-beta.4", 19), running)).toBeNull();
      expect(findUpdateRollback(floor, candidate("1.0.1", 3), running)).toBeNull();
      const after = advanceUpdateFloor(floor, release("1.1.0-beta.4", 19), { installedVersion: running });
      expect(after.rootSequenceNumber).toBe(at(19));
    }
  });

  it("compares a signed file without a timestamp by its release number only", () => {
    const at = T0 + 5 * DAY;
    const floor: UpdateFloorState = {
      ...advanceUpdateFloor(
        null,
        { version: "1.0.2", rootSequenceNumber: seqOf(at), sequenceNumber: seqOf(at + 7 * DAY), issuedAt: iso(at + 7 * DAY) },
        { installedVersion: "1.0.0" },
      ),
      updatedAt: iso(at),
    };
    expect(findUpdateRollback(floor, { version: "1.0.2", rootSequenceNumber: seqOf(at) }, "1.0.0")).toBeNull();
    expect(
      findUpdateRollback(floor, { version: "1.0.1", rootSequenceNumber: seqOf(at) - 1 }, "1.0.0")?.code,
    ).toBe("SEQUENCE_ROLLBACK");
  });
});

describe("the age of the root signature", () => {
  it("is told in plain words from day 150 and not before", async () => {
    const release = signedAt("1.0.0", T0);
    const at = (days: number): Promise<SignedRuntimeUpdateCheckResult> =>
      look("1.0.0", { latest: renewedAt(release, T0 + (days - 1) * DAY) }, T0 + days * DAY);
    expect((await at(149)).notices).toBeUndefined();
    const res = await at(151);
    expect(res.status).toBe("up-to-date");
    expect(res.notices).toHaveLength(1);
    expect(res.notices?.[0]).toContain("After 2027-06-30 (29 days from now)");
    expect(res.notices?.[0]).toMatch(/can no longer check for updates until a newer version is published/);
    expect(res.notices?.[0]).not.toMatch(/root|manifest|key/i);
  });

  it("travels from the check to the Settings page", async () => {
    const ipc = await readFile(
      resolve(import.meta.dirname, "../src/main/settingsHandlers/diagnosticsUpdatesIpc.ts"),
      "utf8",
    );
    expect(ipc).toContain("notices: res.notices");
  });
});
