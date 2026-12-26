import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runBootstrapTask } from "../src/core/bootstrap.ts";
import {
  CharacterBundleManifestSchema,
  inspectCharacterBundle,
  openSignedCharacterBundle,
  packSignedCharacterBundle,
} from "../src/core/characterBundle.ts";
import { recommendHardwareTier } from "../src/core/hardwareTuner.ts";
import { encodeMdnsResponse, parseMdnsQuery } from "../src/core/mdns.ts";
import { checkFreeDiskSpace, downloadModelResumable } from "../src/core/modelBundle.ts";
import { WindowsPlatformAdapter } from "../src/core/platform/windows.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
} from "../src/core/profileBackup.ts";
import { buildPairingUri, encodeQrMatrix } from "../src/core/qrCode.ts";
import { StartupGuard } from "../src/core/safeMode.ts";
import { resolveLocalSecretBackend } from "../src/core/secrets.ts";
import {
  checkGithubReleaseUpdate,
  compareSemver,
  parseSha256Sums,
  sanitizePinnedAssetUrl,
  signUpdateManifest,
  verifySignedUpdateManifest,
  verifyUpdateArtifactBytes,
} from "../src/core/updateCheck.ts";
import { detectDistributionChannel } from "../src/shared/distribution.ts";

const ROOT = resolve(import.meta.dirname, "..");
const GIB = 1024 ** 3;

function parseXmlStringKeys(xml: string): string[] {
  const names: string[] = [];
  const re = /<string\s+name="([^"]+)">/g;
  for (let m = re.exec(xml); m !== null; m = re.exec(xml)) {
    if (m[1]) names.push(m[1]);
  }
  return names;
}

describe("pre-launch release hardening, mobile QR/mDNS, profile backup, variants & store assets", () => {
  it("pins all Python dependencies with == in voice-server and train requirements and passes -r to bootstrap", async () => {
    for (const rel of ["voice-server/requirements.txt", "train/requirements.txt"]) {
      const content = await readFile(join(ROOT, rel), "utf8");
      const lines = content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));
      expect(lines.length).toBeGreaterThanOrEqual(5);
      for (const pkg of lines) {
        expect(pkg).toMatch(/^[A-Za-z0-9_.-]+==[0-9]+(\.[0-9]+)*$/);
      }
    }

    const root = await mkdtemp(join(tmpdir(), "astranavi-voice-req-"));
    try {
      const appRoot = join(root, "app");
      const dataRoot = join(root, "data");
      await mkdir(join(appRoot, "voice-server"), { recursive: true });
      await writeFile(join(appRoot, "voice-server", "requirements.txt"), "qwen-tts==0.0.5\n", "utf8");

      const calls: string[][] = [];
      const res = await runBootstrapTask("voice", {
        platform: "linux",
        home: root,
        appRoot,
        dataRoot,
        dryRun: false,
        runCommand: vi.fn(async (cmd: string, args: readonly string[]) => {
          calls.push([cmd, ...args]);
          if (cmd === "uv" && args[0] === "--version") return { stdout: "uv 0.6.0", stderr: "" };
          return { stdout: "", stderr: "" };
        }),
      });
      expect(res.ok).toBe(true);
      const installCall = calls.find((c) => c.includes("-r"));
      expect(installCall).toBeDefined();
      expect(installCall).toContain(join(appRoot, "voice-server", "requirements.txt"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("supports resumable HTTP 206 downloads, 200 restarts, abort cleanup, disk space guard, and SHA-256 tamper cleanup", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astranavi-dl-"));
    try {
      await expect(checkFreeDiskSpace(dir, 100_000_000 * GIB)).rejects.toThrow(
        /Insufficient disk space/i,
      );

      const payload = Buffer.from("ASTRA_NAVI_GGUF_MOCK_PAYLOAD_0123456789ABCDEF");
      const expectedSha = createHash("sha256").update(payload).digest("hex");
      const destPath = join(dir, "model.gguf");
      const partPath = `${destPath}.part`;

      // Seed first 16 bytes as interrupted .part file and resume via HTTP 206
      await writeFile(partPath, payload.subarray(0, 16));
      let seenRange: string | null = null;
      const resumed = await downloadModelResumable({
        url: "https://example.local/model.gguf",
        destPath,
        expectedSizeBytes: payload.length,
        expectedSha256: expectedSha,
        fetchImpl: vi.fn(async (_url, init) => {
          seenRange = (init?.headers as Record<string, string> | undefined)?.Range ?? null;
          return new Response(payload.subarray(16), {
            status: 206,
            headers: {
              "content-range": `bytes 16-${payload.length - 1}/${payload.length}`,
              "content-length": String(payload.length - 16),
            },
          });
        }) as unknown as typeof fetch,
      });
      expect(seenRange).toBe("bytes=16-");
      expect(resumed.resumed).toBe(true);
      expect(resumed.bytes).toBe(payload.length);
      expect(await readFile(destPath)).toEqual(payload);

      // Corrupt SHA-256 must fail and clean up .part
      const badDest = join(dir, "bad.gguf");
      await expect(
        downloadModelResumable({
          url: "https://example.local/bad.gguf",
          destPath: badDest,
          expectedSizeBytes: payload.length,
          expectedSha256: "0".repeat(64),
          fetchImpl: vi.fn(async () => new Response(payload, { status: 200 })) as unknown as typeof fetch,
        }),
      ).rejects.toThrow(/does not match the SHA-256 .* its publisher lists/i);
      await expect(stat(`${badDest}.part`)).rejects.toThrow();

      // Abort mid-stream with cleanupPartialOnAbort cleans up .part
      const abortDest = join(dir, "abort.gguf");
      const controller = new AbortController();
      await expect(
        downloadModelResumable({
          url: "https://example.local/abort.gguf",
          destPath: abortDest,
          expectedSha256: expectedSha,
          cleanupPartialOnAbort: true,
          signal: controller.signal,
          fetchImpl: vi.fn(async () => {
            const stream = new ReadableStream({
              start(ctrl) {
                ctrl.enqueue(new Uint8Array([1, 2, 3, 4]));
                controller.abort();
                ctrl.error(new DOMException("Aborted", "AbortError"));
              },
            });
            return new Response(stream, { status: 200 });
          }) as unknown as typeof fetch,
        }),
      ).rejects.toThrow();
      await expect(stat(`${abortDest}.part`)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("activates StartupGuard safe mode after consecutive crashes and clears on exitSafeMode", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astranavi-safemode-"));
    try {
      const guard = new StartupGuard(dir, 2);
      const first = await guard.recordBootStart();
      expect(first.safeMode).toBe(false);
      expect(first.consecutiveCrashes).toBe(1);

      const second = await guard.recordBootStart();
      expect(second.safeMode).toBe(true);
      expect(second.consecutiveCrashes).toBe(2);
      expect(second.reason).toContain("Safe Mode active");

      await guard.markBootHealthy();
      const whileStillFlagged = await guard.recordBootStart();
      expect(whileStillFlagged.safeMode).toBe(true);

      await guard.exitSafeMode();
      const recovered = await guard.recordBootStart();
      expect(recovered.safeMode).toBe(false);
      expect(recovered.consecutiveCrashes).toBe(1);
      // The file is readable before her key is: it may not say when she was started.
      const written = await readFile(join(dir, "startup-state.json"), "utf8");
      expect(Object.keys(JSON.parse(written) as object).sort()).toEqual([
        "consecutiveCrashes",
        "manualReason",
        "safeMode",
      ]);
      expect(written).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("suppresses GitHub release update checks on Steam, itch, and Flatpak builds", async () => {
    expect(detectDistributionChannel({ SteamAppId: "12345" })).toBe("steam");
    expect(detectDistributionChannel({ WHARF_CHANNEL: "win-64" })).toBe("itch");
    expect(detectDistributionChannel({ FLATPAK_ID: "app.astranavi.desktop" })).toBe("flatpak");

    for (const env of [
      { SteamAppId: "12345" },
      { BUTLER_INSTALL: "1" },
      { FLATPAK_ID: "app.astranavi.desktop" },
    ]) {
      const res = await checkGithubReleaseUpdate({
        currentVersion: "0.1.0",
        env,
        exists: () => false,
        fetchImpl: vi.fn(() => {
          throw new Error("Should never fetch on a managed storefront");
        }) as unknown as typeof fetch,
      });
      expect(res.status).toBe("disabled");
    }

    const avail = await checkGithubReleaseUpdate({
      currentVersion: "0.1.0",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: "v0.2.0",
              html_url: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v0.2.0",
            }),
            { status: 200 },
          ),
      ) as unknown as typeof fetch,
    });
    expect(avail.status).toBe("update-available");
    expect(avail.latestVersion).toBe("0.2.0");

    const current = await checkGithubReleaseUpdate({
      currentVersion: "0.2.0",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(
        async () => new Response(JSON.stringify({ tag_name: "v0.2.0" }), { status: 200 }),
      ) as unknown as typeof fetch,
    });
    expect(current.status).toBe("up-to-date");
  });

  it("asks only the GitHub releases API once and fetches none of the release's files", async () => {
    const download = "https://github.com/bwiemz/astra-navi-desktop/releases/download/v0.2.0";
    const requested: { url: string; redirect: RequestInit["redirect"] }[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requested.push({ url: String(input), redirect: init?.redirect });
      return new Response(
        JSON.stringify({
          tag_name: "v0.2.0",
          html_url: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v0.2.0",
          assets: [
            { browser_download_url: `${download}/AstraNavi-0.2.0.AppImage` },
            { browser_download_url: `${download}/SHA256SUMS.txt` },
          ],
        }),
        { status: 200 },
      );
    });

    const res = await checkGithubReleaseUpdate({
      currentVersion: "0.1.0",
      env: {},
      exists: () => false,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(res.status).toBe("update-available");
    expect(res.releaseUrl).toBe("https://github.com/bwiemz/astra-navi-desktop/releases/tag/v0.2.0");
    expect(requested).toEqual([
      {
        url: "https://api.github.com/repos/bwiemz/astra-navi-desktop/releases/latest",
        redirect: "error",
      },
    ]);
  });

  it("degrades secrets backend cleanly on minimal Linux and excludes win_hands.ps1 in packaging", async () => {
    const minimal = resolveLocalSecretBackend({
      platform: "linux",
      safeStorageAvailable: false,
      hasSecretService: false,
    });
    expect(minimal.backend).toBe("owner-file-0600");
    expect(minimal.degraded).toBe(true);
    expect(minimal.notice).toContain("0600");

    const desktop = resolveLocalSecretBackend({
      platform: "linux",
      safeStorageAvailable: true,
      hasSecretService: true,
    });
    expect(desktop.backend).toBe("os-keyring");
    expect(desktop.degraded).toBe(false);

    const builderYaml = await readFile(join(ROOT, "electron-builder.yml"), "utf8");
    expect(builderYaml).toContain('"!win_hands.ps1"');

    // WindowsPlatformAdapter must construct cleanly even when win_hands.ps1 does not exist
    const dir = await mkdtemp(join(tmpdir(), "astranavi-win-nops1-"));
    try {
      const adapter = new WindowsPlatformAdapter({
        scriptPath: join(dir, "missing-win_hands.ps1"),
      });
      await adapter.dispose?.();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("generates valid ISO 18004 QR matrices and mDNS _astranavi._tcp.local DNS-SD packets", () => {
    const uri = buildPairingUri({
      address: "https://192.168.1.42:47821",
      fingerprint: "AA:BB:CC:DD:11:22:33:44:55:66:77:88:99:00:AA:BB:CC:DD:EE:FF:01:23:45:67:89:AB:CD:EF:00:11:22:33",
      code: "654321",
    });
    expect(uri).toContain("astranavi://station?");
    expect(uri).toContain("at=192.168.1.42%3A47821");
    expect(uri).toContain("code=654321");

    const qr = encodeQrMatrix(uri);
    expect(qr.size).toBeGreaterThanOrEqual(29);
    expect(qr.modules.length).toBe(qr.size);
    for (const row of qr.modules) expect(row.length).toBe(qr.size);

    const mdnsPacket = encodeMdnsResponse({
      instanceName: "Astra Test Deck",
      hostName: "bridge-pc",
      port: 47821,
      addresses: ["192.168.1.42"],
      fingerprintTail: "11223344",
    });
    expect(mdnsPacket.toString("ascii")).toContain("_astranavi");
    expect(mdnsPacket.toString("ascii")).toContain("bridge-pc");

    // Verify parseMdnsQuery decodes a minimal query frame cleanly
    const qHeader = Buffer.alloc(12);
    qHeader.writeUInt16BE(1, 4); // QDCOUNT = 1
    const qName = Buffer.concat([
      Buffer.from([10]),
      Buffer.from("_astranavi"),
      Buffer.from([4]),
      Buffer.from("_tcp"),
      Buffer.from([5]),
      Buffer.from("local"),
      Buffer.from([0]),
    ]);
    const qMeta = Buffer.from([0x00, 0x0c, 0x00, 0x01]);
    const questions = parseMdnsQuery(Buffer.concat([qHeader, qName, qMeta]));
    expect(questions).toEqual([{ name: "_astranavi._tcp.local", qtype: 12, qclass: 1 }]);
  });

  it("exports, inspects, snapshots, and verifies SHA-256 profile backups cleanly", async () => {
    const root = await mkdtemp(join(tmpdir(), "astranavi-profile-"));
    try {
      const srcDir = join(root, "src");
      const dstDir = join(root, "dst");
      const archivePath = join(root, "backup.anprof");
      await mkdir(srcDir, { recursive: true });
      await mkdir(dstDir, { recursive: true });

      await writeFile(join(srcDir, "config.json"), '{"brain":"standard"}\n', "utf8");
      await writeFile(join(srcDir, "memory.json"), '{"notes":[]}\n', "utf8");
      await writeFile(join(dstDir, "config.json"), '{"brain":"small"}\n', "utf8");

      const passphrase = "release-hardening-profile-pass";
      await expect(exportProfileBackup(srcDir, archivePath)).rejects.toThrow(/passphrase/i);
      await expect(exportProfileBackup(srcDir, archivePath, { passphrase: "   \t " })).rejects.toThrow(
        /passphrase/i,
      );

      const exported = await exportProfileBackup(srcDir, archivePath, { passphrase });
      expect(exported.files.map((f) => f.name)).toEqual(["config.json", "memory.json"]);

      const rawArchiveBytes = await readFile(archivePath);
      expect(rawArchiveBytes.includes(Buffer.from("ASTRANAVI_PROFILE_V1", "utf8"))).toBe(false);
      expect(rawArchiveBytes.includes(Buffer.from("standard", "utf8"))).toBe(false);

      await expect(inspectProfileBackup(archivePath)).rejects.toThrow(/passphrase/i);
      const inspected = await inspectProfileBackup(archivePath, { passphrase });
      expect(inspected.totalBytes).toBe(exported.totalBytes);

      const restored = await importProfileBackup(archivePath, dstDir, { passphrase });
      expect(restored.restoredFiles).toEqual(["config.json", "memory.json"]);
      expect(restored.backupSnapshotDir).not.toBeNull();
      expect(await readFile(join(dstDir, "config.json"), "utf8")).toBe('{"brain":"standard"}\n');
      const snapDir = restored.backupSnapshotDir;
      if (!snapDir) throw new Error("Expected snapshot dir");
      expect(await readFile(join(snapDir, "config.json"), "utf8")).toBe(
        '{"brain":"small"}\n',
      );

      // Tampering with encrypted archive ciphertext must be rejected before modifying destination
      const { gunzipSync, gzipSync } = await import("node:zlib");
      const raw = JSON.parse(gunzipSync(rawArchiveBytes).toString("utf8")) as {
        magic: string;
        version: number;
        alg: string;
        salt: string;
        iv: string;
        tag: string;
        ciphertext: string;
      };
      expect(raw.magic).toBe("ASTRANAVI_PROFILE_ENC_V1");
      const ctBuf = Buffer.from(raw.ciphertext, "base64");
      ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
      raw.ciphertext = ctBuf.toString("base64");
      const tampered = join(root, "tampered.anprof");
      await writeFile(tampered, gzipSync(Buffer.from(JSON.stringify(raw), "utf8")));
      await expect(importProfileBackup(tampered, dstDir, { passphrase })).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("steps down cleanly on 6 GB and 8 GB GPUs to prevent OOM", () => {
    const rec6Gb = recommendHardwareTier({
      gpuName: "RTX 3060 Laptop 6GB",
      totalVramBytes: 6 * GIB,
      freeVramBytes: 5.5 * GIB,
      systemRamBytes: 16 * GIB,
      cpuThreads: 8,
      activeGameOrRender: false,
    });
    expect(rec6Gb.tier).toBe("small");

    const rec8GbGaming = recommendHardwareTier({
      gpuName: "RTX 4060 8GB",
      totalVramBytes: 8 * GIB,
      freeVramBytes: 5.0 * GIB,
      systemRamBytes: 16 * GIB,
      cpuThreads: 12,
      activeGameOrRender: true,
    });
    expect(["small", "standard"]).toContain(rec8GbGaming.tier);
    if (rec8GbGaming.tier === "standard") {
      expect(rec8GbGaming.leanMemory).toBe(true);
    }
  });

  it("maintains Android strings.xml key parity across EN/JA/ZH and hardens Android 15+ lifecycle/NSD", async () => {
    const baseXml = await readFile(join(ROOT, "phone-app/res/values/strings.xml"), "utf8");
    const jaXml = await readFile(join(ROOT, "phone-app/res/values-ja/strings.xml"), "utf8");
    const zhXml = await readFile(join(ROOT, "phone-app/res/values-zh/strings.xml"), "utf8");
    const baseKeys = parseXmlStringKeys(baseXml).sort();
    expect(parseXmlStringKeys(jaXml).sort()).toEqual(baseKeys);
    expect(parseXmlStringKeys(zhXml).sort()).toEqual(baseKeys);

    const pollerJava = await readFile(
      join(ROOT, "phone-app/java/app/astranavi/station/AlertPollerService.java"),
      "utf8",
    );
    expect(pollerJava).toContain("onStopJob");
    expect(pollerJava).toContain("activeConnection");
    expect(pollerJava).toContain("CONNECT_TIMEOUT_MS");

    const mainJava = await readFile(
      join(ROOT, "phone-app/java/app/astranavi/station/MainActivity.java"),
      "utf8",
    );
    expect(mainJava).toContain("WindowInsets");
    const setupJava = await readFile(
      join(ROOT, "phone-app/java/app/astranavi/station/SetupScreen.java"),
      "utf8",
    );
    expect(setupJava).toContain("NsdManager");
    expect(setupJava).toContain("_astranavi._tcp.");
  });

  it("ships valid default Astra Navi asset under All-Rights-Reserved bundled license and packs cleanly", async () => {
    const work = await mkdtemp(join(tmpdir(), "astranavi-default-asset-"));
    try {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const dir = join(ROOT, "assets", "models", "ai-navigator");
      const manifestJson = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8")) as unknown;
      const parsed = CharacterBundleManifestSchema.parse(manifestJson);
      expect(parsed.id).toBe("astra-navi-chibi");
      expect(parsed.license).toMatch(/All-Rights-Reserved/i);

      const licenseTxt = await readFile(join(dir, "LICENSE.txt"), "utf8");
      expect(licenseTxt).toContain("All Rights Reserved");
      expect(licenseTxt).toContain("excluded from");
      expect(existsSync(join(dir, "ai-navigator.blend"))).toBe(false);

      const inspected = await inspectCharacterBundle(dir);
      expect(inspected.ok).toBe(true);

      const bundleOut = join(work, "astra-navi.bundle");
      const packed = await packSignedCharacterBundle(dir, bundleOut, { privateKeyPem: privateKey });
      expect(packed.files).toBeGreaterThanOrEqual(8);

      const opened = await openSignedCharacterBundle(bundleOut, {
        trustedPublicKeysPem: [publicKey],
        requireSignature: true,
      });
      expect(opened.verifiedSignature).toBe(true);
      expect(opened.manifest.id).toBe("astra-navi-chibi");
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it("keeps private source assets out of the public repo and .gitignore secret/checkpoint hygiene", async () => {
    for (const privatePath of [
      "assets/models/variants",
      "assets/models/ai-navigator/ai-navigator.blend",
      "scripts/blender",
      "scripts/build-character-variants.ts",
      "scripts/build-store-assets.ts",
      "scripts/publish-store.ts",
      "store",
      "build/steam",
    ]) {
      expect(existsSync(join(ROOT, privatePath)), `Private path leaked into public repo: ${privatePath}`).toBe(false);
    }

    const voiceFiles = (await readdir(join(ROOT, "assets", "voice"))).filter((f) => f.endsWith(".wav")).sort();
    expect(voiceFiles).toEqual(["aria.wav", "bright.wav", "perky.wav"]);

    for (const dir of ["train", "voice-server"]) {
      const entries = await readdir(join(ROOT, dir));
      expect(entries.some((name) => /\.(safetensors|gguf|pt|pth|ckpt)$/i.test(name))).toBe(false);
    }

    const gitignore = await readFile(join(ROOT, ".gitignore"), "utf8");
    for (const rule of [
      "*.p12",
      "*.jks",
      "*.keystore",
      "*.pfx",
      "*.safetensors",
      "*.gguf",
      ".env",
      "*.blend",
      "assets/models/variants/",
    ]) {
      expect(gitignore).toContain(rule);
    }
  });

  it("enforces prerelease SemVer precedence, downgrade blocking, origin/asset checks, and SHA-256 + Ed25519 manifest integrity (F07)", async () => {
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0-rc.2", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);

    // 1.0.0-rc.1 -> 1.0.0 GA upgrade detected
    const gaFromRc = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-rc.1",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(async () => {
        const res = new Response(
          JSON.stringify({
            tag_name: "v1.0.0",
            html_url: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0",
            assets: [
              {
                name: "astra-navi-1.0.0.AppImage",
                browser_download_url:
                  "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0/astra-navi-1.0.0.AppImage",
                digest: `sha256:${"a".repeat(64)}`,
              },
            ],
          }),
          { status: 200 },
        );
        Object.defineProperty(res, "url", {
          value: "https://api.github.com/repos/bwiemz/astra-navi-desktop/releases/latest",
        });
        return res;
      }) as unknown as typeof fetch,
    });
    expect(gaFromRc.status).toBe("update-available");
    expect(gaFromRc.latestVersion).toBe("1.0.0");

    // Downgrade feed rejected (fail closed)
    const downgrade = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(
        async () =>
          new Response(JSON.stringify({ tag_name: "v0.9.0" }), { status: 200 }),
      ) as unknown as typeof fetch,
    });
    expect(downgrade.status).toBe("error");
    expect(downgrade.reason).toMatch(/downgrade/i);

    // Spoofed response.url on same API prefix rejected
    const spoofedPath = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-rc.1",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(async () => {
        const res = new Response(JSON.stringify({ tag_name: "v2.0.0" }), { status: 200 });
        Object.defineProperty(res, "url", {
          value: "https://api.github.com/repos/bwiemz/astra-navi-desktop/evil",
        });
        return res;
      }) as unknown as typeof fetch,
    });
    expect(spoofedPath.status).toBe("error");
    expect(spoofedPath.reason).toMatch(/unexpected update response/i);

    // Untrusted asset download URL rejected
    const badAssetUrl = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-rc.1",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              tag_name: "v1.0.0",
              assets: [
                {
                  name: "evil.exe",
                  browser_download_url: "https://evil.example/evil.exe",
                },
              ],
            }),
            { status: 200 },
          ),
      ) as unknown as typeof fetch,
    });
    expect(badAssetUrl.status).toBe("error");
    expect(badAssetUrl.reason).toMatch(/untrusted release asset/i);

    expect(sanitizePinnedAssetUrl("https://evil.example/a.exe")).toBeNull();
    expect(
      sanitizePinnedAssetUrl(
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0/app.AppImage",
      ),
    ).toBe("https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0/app.AppImage");

    // SHA256SUMS + Ed25519 manifest + artifact bytes verification
    const payload = Buffer.from("authentic-installer-bytes", "utf8");
    const digest = createHash("sha256").update(payload).digest("hex");
    const sums = parseSha256Sums(`${digest}  astra-navi-1.0.0.AppImage\n`);
    expect(sums.get("astra-navi-1.0.0.AppImage")).toBe(digest);
    expect(() => parseSha256Sums(`${digest}  ../escape.AppImage\n`)).toThrow(/Unsafe filename/);
    expect(() => parseSha256Sums(`${digest}  .\n`)).toThrow(/Unsafe filename/);

    // Malformed repeated-v tag (e.g. "vv1.0.0") rejected fail-closed
    const repeatedVTag = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0-rc.1",
      env: {},
      exists: () => false,
      fetchImpl: vi.fn(
        async () => new Response(JSON.stringify({ tag_name: "vv1.0.0" }), { status: 200 }),
      ) as unknown as typeof fetch,
    });
    expect(repeatedVTag.status).toBe("error");
    expect(repeatedVTag.reason).toMatch(/Could not parse latest release version/i);

    expect(verifyUpdateArtifactBytes(payload, digest).ok).toBe(true);
    expect(verifyUpdateArtifactBytes(Buffer.from("tampered"), digest).ok).toBe(false);

    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

    const unsigned = {
      version: "1.0.0",
      tag: "v1.0.0",
      releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0",
      assets: [
        {
          name: "astra-navi-1.0.0.AppImage",
          url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0/astra-navi-1.0.0.AppImage",
          sha256: digest,
        },
      ],
      issuedAt: "2026-12-01T00:00:00.000Z",
    };
    const sig = signUpdateManifest(unsigned, privPem);
    const signed = { ...unsigned, signature: sig };

    const verified = verifySignedUpdateManifest(signed, {
      currentVersion: "1.0.0-rc.1",
      trustedPublicKeysPem: [pubPem],
    });
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.updateAvailable).toBe(true);

    // Tampered manifest fails closed
    const tampered = { ...signed, version: "9.9.9" };
    expect(
      verifySignedUpdateManifest(tampered, {
        currentVersion: "1.0.0-rc.1",
        trustedPublicKeysPem: [pubPem],
      }).ok,
    ).toBe(false);

    // Downgrade manifest fails closed even with valid signature
    expect(
      verifySignedUpdateManifest(signed, {
        currentVersion: "1.1.0",
        trustedPublicKeysPem: [pubPem],
      }).ok,
    ).toBe(false);
  });
});
