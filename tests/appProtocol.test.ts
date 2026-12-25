import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The app's own `astranavi://` protocol, through the handler `createModelFiles` registers
 * with Electron (CLM-45): an imported model is served only from its encrypted bundle,
 * decrypted in memory at `astranavi://model/...`, and the app's pages are served with the
 * strict Content-Security-Policy header from `buildAppPageCspHeader`.
 *
 * Electron's `protocol.handle` is replaced by a recorder of the handler, and `net.fetch`
 * (used to read the built pages from disk) by a plain file read.
 */

type Handler = (request: Request) => Promise<Response> | Response;

const electronFake = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  errors: [] as string[],
}));

vi.mock("electron", () => ({
  dialog: {
    showErrorBox: (title: string, message: string) => {
      electronFake.errors.push(`${title}: ${message}`);
    },
    showMessageBox: vi.fn(),
    showOpenDialog: vi.fn(),
  },
  net: {
    fetch: async (url: string): Promise<Response> => {
      try {
        return new Response(new Uint8Array(await readFile(fileURLToPath(url))), { status: 200 });
      } catch {
        return new Response(null, { status: 404 });
      }
    },
  },
  protocol: {
    handle: (scheme: string, handler: Handler) => {
      electronFake.handlers.set(scheme, handler);
    },
  },
}));

import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { createModelFiles } from "../src/main/modelFiles.ts";
import { buildAppPageCspHeader } from "../src/main/windowSecurity.ts";
import type { PageLook } from "../src/shared/appearance.ts";
import type { AppState } from "../src/shared/ipc.ts";

const APP_ORIGIN = "astranavi://app";
const cleanups: (() => Promise<void>)[] = [];
const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  electronFake.handlers.clear();
  electronFake.errors.length = 0;
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function request(url: string): Request {
  return { url } as Request;
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
  }
  return out;
}

/** Her store on a temp data folder, with a keyring that lives in memory only. */
function memoryStore(dataDir: string): EncryptedStore {
  const secrets = new Map<string, Buffer>();
  return new EncryptedStore({
    dataDir,
    keyring: {
      getSecret: (id) => secrets.get(id) ?? null,
      setSecret: (id, secret) => {
        secrets.set(id, Buffer.from(secret));
      },
    },
    secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
  });
}

async function setUp(options: { dataOpen?: boolean; look?: PageLook } = {}): Promise<{
  dataDir: string;
  rendererDir: string;
  files: ReturnType<typeof createModelFiles>;
  handler: Handler;
}> {
  const dataDir = await tempDir("astra-protocol-data-");
  const store = options.dataOpen === false ? null : memoryStore(dataDir);
  // The model key and bundle live under the data folder; never the real one.
  process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;
  const rendererDir = await tempDir("astra-protocol-renderer-");
  for (const page of ["index.html", "settings.html", "workbench.html"]) {
    await writeFile(join(rendererDir, page), `<!doctype html><title>${page}</title>`);
  }
  await mkdir(join(rendererDir, "assets"));
  await writeFile(join(rendererDir, "assets", "app.js"), "console.log(1);");
  const files = createModelFiles({
    scheme: "astranavi",
    appOrigin: APP_ORIGIN,
    rendererDir,
    sendToWindow: () => undefined,
    appState: () => ({}) as AppState,
    encryptedStore: () => store,
    ...(options.look === undefined ? {} : { pageLook: () => options.look as PageLook }),
  });
  files.registerProtocol();
  const handler = electronFake.handlers.get("astranavi");
  if (!handler) throw new Error("astranavi:// was not registered");
  return { dataDir, rendererDir, files, handler };
}

describe("astranavi:// protocol handler (CLM-45)", () => {
  it("serves an imported .pmx only from its encrypted bundle, decrypted in memory, at astranavi://model", async () => {
    const { dataDir, files, handler } = await setUp();
    const source = await tempDir("astra-protocol-model-");
    const marker = `PMX-RAW-${randomBytes(12).toString("hex")}`;
    const textureMarker = `TEXTURE-RAW-${randomBytes(12).toString("hex")}`;
    await mkdir(join(source, "Tex"));
    await writeFile(join(source, "Chara.pmx"), marker);
    await writeFile(join(source, "Tex", "Face.png"), textureMarker);

    const imported = await files.importModelFile(join(source, "Chara.pmx"));
    expect(imported).toMatchObject({ ok: true, files: 2 });
    expect(electronFake.errors).toEqual([]);

    // On disk under the data folder: the encrypted bundle, its key sealed by her store (whose
    // own wrapped key slots are beside it), and no raw bytes. No readable key file.
    const onDisk = await filesUnder(dataDir);
    expect(onDisk.map((f) => f.slice(dataDir.length + 1)).sort()).toEqual([
      "key-slots.json",
      "model-key.enc",
      "model.astranavi",
    ]);
    const sealedKey = JSON.parse(await readFile(join(dataDir, "model-key.enc"), "utf8")) as {
      version: number;
      alg: string;
      ciphertext: string;
    };
    expect(sealedKey).toMatchObject({ version: 1, alg: "aes-256-gcm" });
    for (const file of onDisk) {
      const bytes = await readFile(file);
      expect(bytes.includes(Buffer.from(marker)), file).toBe(false);
      expect(bytes.includes(Buffer.from(textureMarker)), file).toBe(false);
      expect(bytes.includes(Buffer.from("Chara.pmx")), file).toBe(false);
    }

    const rev = files.revision();
    const model = await handler(request(`astranavi://model/${rev}/Chara.pmx`));
    expect(model.status).toBe(200);
    expect(Buffer.from(await model.arrayBuffer()).toString()).toBe(marker);
    expect(model.headers.get("content-type")).toBe("application/octet-stream");
    expect(model.headers.get("access-control-allow-origin")).toBe(APP_ORIGIN);
    expect(model.headers.get("cache-control")).toBe("no-store");
    expect(model.headers.get("x-content-type-options")).toBe("nosniff");

    const texture = await handler(request(`astranavi://model/${rev}/Tex/Face.png`));
    expect(texture.status).toBe(200);
    expect(texture.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await texture.arrayBuffer()).toString()).toBe(textureMarker);

    // Nothing outside the bundle: other names, traversal and other hosts are not found.
    for (const url of [
      `astranavi://model/${rev}/Missing.pmx`,
      `astranavi://model/${rev}/..%2f..%2fmodel.key`,
      `astranavi://model/${rev}/%2e%2e/%2e%2e/etc/passwd`,
      "astranavi://elsewhere/Chara.pmx",
    ]) {
      const res = await handler(request(url));
      expect(res.status, url).toBe(404);
    }

    // The legacy aichan:// scheme is the same handler, not a second way in.
    expect(electronFake.handlers.get("aichan")).toBe(handler);
  });

  it("imports no model while her data is not open: no key is written readable instead", async () => {
    const { dataDir, files, handler } = await setUp({ dataOpen: false });
    const source = await tempDir("astra-protocol-model-");
    await writeFile(join(source, "Chara.pmx"), "PMX-RAW-not-imported");
    // An older version's readable key is neither used nor moved while nothing can seal it.
    const oldKey = randomBytes(32);
    await writeFile(join(dataDir, "model.key"), oldKey, { mode: 0o600 });

    const imported = await files.importModelFile(join(source, "Chara.pmx"));
    expect(imported.ok).toBe(false);
    expect(imported).toMatchObject({ error: expect.stringMatching(/not open/) as unknown });
    await files.loadModelBundle();
    expect(files.bundle()).toBeNull();
    expect(electronFake.errors).toEqual([]);

    expect((await filesUnder(dataDir)).map((f) => f.slice(dataDir.length + 1))).toEqual([
      "model.key",
    ]);
    expect((await readFile(join(dataDir, "model.key"))).equals(oldKey)).toBe(true);
    const res = await handler(request(`astranavi://model/${files.revision()}/Chara.pmx`));
    expect(res.status).toBe(404);
  });

  it("serves the app pages with the strict CSP header (style-src 'self', no inline) and refuses paths outside the build", async () => {
    const { handler } = await setUp();
    for (const [path, page] of [
      ["/", "index"],
      ["/index.html", "index"],
      ["/settings.html", "settings"],
      ["/workbench.html", "workbench"],
    ] as const) {
      const res = await handler(request(`${APP_ORIGIN}${path}`));
      expect(res.status, path).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp, path).toBe(buildAppPageCspHeader(page));
      expect(/style-src\s+([^;]+)/.exec(csp)?.[1], path).toBe("'self'");
      expect(/script-src\s+([^;]+)/.exec(csp)?.[1] ?? "", path).not.toContain("blob:");
      expect(csp, path).not.toContain("'unsafe-inline'");
      expect(csp, path).not.toContain("'unsafe-eval'");
      expect(csp, path).toContain("object-src 'none'");
      expect(csp, path).toContain("frame-ancestors 'none'");
      expect(res.headers.get("x-frame-options"), path).toBe("DENY");
      expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(res.headers.get("referrer-policy"), path).toBe("no-referrer");
    }

    // The page itself goes out unchanged when it has no <html> tag to write in.
    const plain = await handler(request(`${APP_ORIGIN}/index.html`));
    expect(await plain.text()).toBe("<!doctype html><title>index.html</title>");

    const script = await handler(request(`${APP_ORIGIN}/assets/app.js`));
    expect(script.status).toBe(200);
    expect(script.headers.get("x-content-type-options")).toBe("nosniff");

    // A file beside the build is never served: an encoded "../" is refused, and a dot
    // segment is already folded away by the URL parser, leaving a path inside the build.
    const outside = await tempDir("astra-protocol-outside-");
    const secret = `OUTSIDE-${randomBytes(8).toString("hex")}`;
    await writeFile(join(outside, "secret.txt"), secret);
    const name = outside.split("/").pop() ?? "";
    const refused = await handler(request(`${APP_ORIGIN}/..%2f${name}%2fsecret.txt`));
    expect(refused.status).toBe(403);
    const folded = await handler(request(`${APP_ORIGIN}/%2e%2e/${name}/secret.txt`));
    expect(folded.status).toBe(404);
    for (const res of [refused, folded]) {
      expect(Buffer.from(await res.arrayBuffer()).toString()).not.toContain(secret);
    }
  });

  it("writes the chosen appearance and text size into the page's <html>, and into nothing else", async () => {
    const { rendererDir, handler } = await setUp({ look: { appearance: "light", textSize: 130 } });
    const page = (theme: string, text: string): string =>
      `<!doctype html>\n<html lang="en" data-platform="desktop" data-theme="${theme}" data-text="${text}">\n<p>ü &lt;html data-theme="dark"></p></html>`;
    await writeFile(join(rendererDir, "settings.html"), page("dark", "100"));
    const script = 'const page = `<html data-theme="dark">`;';
    await writeFile(join(rendererDir, "assets", "app.js"), script);

    const served = await handler(request(`${APP_ORIGIN}/settings.html`));
    expect(await served.text()).toBe(page("light", "130"));
    expect(served.headers.get("content-security-policy")).toBe(buildAppPageCspHeader("settings"));
    expect(served.headers.get("content-length")).toBeNull();
    const code = await handler(request(`${APP_ORIGIN}/assets/app.js`));
    expect(await code.text()).toBe(script);
  });
});
