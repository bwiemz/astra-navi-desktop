import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { basename, extname, join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { dialog, net, protocol } from "electron";
import {
  analyzeAvatarCompatibility,
  type AvatarCompatibilityReport,
} from "../shared/avatarDiagnostics.ts";
import {
  openSignedCharacterBundle,
  type CharacterBundleManifest,
} from "../core/characterBundle.ts";
import {
  openLooseModelFolder,
  openModelBundle,
  packModel,
  type ModelBundle,
} from "../core/modelBundle.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import { ModelKeyMissingError, sealedModelKeyMaterial } from "../core/modelKey.ts";
import { modelBundleFile, modelKeyFile } from "../core/paths.ts";
import { UNOFFICIAL_NOTICE, type AppState } from "../shared/ipc.ts";
import { DEFAULT_PAGE_LOOK, type PageLook } from "../shared/appearance.ts";
import { oneAtATime } from "./once.ts";
import { withPageLook } from "./pageLook.ts";
import { buildAppPageCspHeader, type AppPageName } from "./windowSecurity.ts";

/**
 * The character model's files: packing a model the user imports into one encrypted
 * file that only opens on this computer, opening it, and handing its parts to her own
 * window and to nothing else.
 *
 * This is where the rule that the raw model can never be taken out of the project is
 * kept: the packed file is read with a key made for this computer and this account, its
 * parts are served only at the app's own address, to the app's own page, and are never
 * written anywhere as files.
 *
 * The secret that key is made from is kept sealed with her data (`model-key.enc`), never as
 * a readable file. So while her data is not open (locked, or she is stopped) an imported
 * model stays closed and none can be imported: nothing falls back to a readable key.
 */

const MIME_TYPES: Record<string, string> = {
  ".vrm": "model/gltf-binary",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".gif": "image/gif",
  ".tga": "image/x-tga",
  ".dds": "image/vnd-ms.dds",
};

/** 100% MIT open-core avatar extensions supported for import and drop-loading. */
export const SUPPORTED_MODEL_EXTENSIONS = ["vrm", "pmx", "pmd", "glb", "gltf", "json"] as const;

export const SUPPORTED_MODEL_DIALOG_FILTERS = [
  {
    name: "Avatar models (.vrm, .pmx, .pmd, .glb, .gltf, 2D rig.json)",
    extensions: [...SUPPORTED_MODEL_EXTENSIONS],
  },
  { name: "3D avatars (.vrm, .pmx, .pmd, .glb, .gltf)", extensions: ["vrm", "pmx", "pmd", "glb", "gltf"] },
  { name: "2D layered-sprite rig (rig.json)", extensions: ["json"] },
] as const;

export interface ModelFilesDeps {
  /** The app's own address scheme, and the origin of her page under it. */
  scheme: string;
  appOrigin: string;
  /** Where the built page is. */
  rendererDir: string;
  /** Unpacked bundled resources root (`process.resourcesPath` in packaged builds) for optional 2D sprite overlays. */
  bundledRoot?: string;
  sendToWindow(channel: string, payload?: unknown): void;
  appState(showNotice: boolean): AppState;
  /** The appearance and text size each page is served with; left out, the built page's own. */
  pageLook?(): PageLook;
  /** Optional distributable loose .pmx fallback when no user-imported model bundle exists yet. */
  defaultModelPath?: string;
  /** Her unlocked store, which keeps the model's key sealed; null while her data is not open. */
  encryptedStore(): EncryptedStore | null;
  /** Optional A-8 import-time compatibility diagnostics callback. */
  onAvatarDiagnostics?(report: AvatarCompatibilityReport): void;
  /** Called after importing a standalone model so any older saved characterBundle reference is cleared. */
  onImportedStandaloneModel?(): Promise<void> | void;
}

export interface ModelFiles {
  /** The model that is open now, or null when none has been imported. */
  bundle(): ModelBundle | null;
  /** Goes up each time the model is opened afresh, so a new one is not served from a cache. */
  revision(): number;
  loadModelBundle(): Promise<void>;
  switchCharacterBundle(
    bundlePath: string,
    options?: { trustedPublicKeysPem?: readonly string[]; requireSignature?: boolean },
  ): Promise<CharacterBundleManifest>;
  packIntoBundle(file: string): Promise<number>;
  importModelFile(
    filePath: string,
  ): Promise<
    | { ok: true; files: number; name: string; compatibility?: AvatarCompatibilityReport }
    | { ok: false; error: string }
  >;
  registerProtocol(): void;
  importModel(): Promise<void>;
  removeModel(): Promise<void>;
}

export function createModelFiles(deps: ModelFilesDeps): ModelFiles {
  let modelBundle: ModelBundle | null = null;
  let modelRevision = 0;

  async function loadModelBundle(): Promise<void> {
    modelBundle = null;
    modelRevision += 1;
    try {
      const store = deps.encryptedStore();
      if (!store && existsSync(modelBundleFile())) {
        console.warn("[model] her data is not open, so the imported model stays closed for now.");
      }
      const key = store ? await sealedModelKeyMaterial(store, modelKeyFile(), false) : null;
      // A model is there and its key is not: it is said, and the default model does not
      // quietly take its place. The bundle is left as it is.
      if (store && !key && existsSync(modelBundleFile())) throw new ModelKeyMissingError();
      // No key means nothing was ever imported with this version; fall back to the bundled default if present.
      if (key) modelBundle = await openModelBundle(modelBundleFile(), key);
      if (!modelBundle && deps.defaultModelPath) {
        modelBundle = await openLooseModelFolder(deps.defaultModelPath);
      }
    } catch (error) {
      console.error("[model]", error);
      dialog.showErrorBox(
        "Character model",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async function packIntoBundle(file: string): Promise<number> {
    const store = deps.encryptedStore();
    if (!store) {
      throw new Error(
        "Her data is not open right now (it is locked, or she is stopped), so the key for the model cannot be kept sealed. Open it and import the model again.",
      );
    }
    const key = await sealedModelKeyMaterial(store, modelKeyFile(), true);
    if (!key) throw new Error("Could not create this computer's key for the model.");
    const { files } = await packModel(file, modelBundleFile(), key);
    return files;
  }

  function serveModelFile(url: URL): Response {
    // Path looks like /<revision>/<path inside the bundle>.
    const path = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
    const data = modelBundle?.get(path);
    if (!data) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(data), {
      headers: {
        "content-type": MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream",
        "access-control-allow-origin": deps.appOrigin,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }

  async function withAppResponseHeaders(
    responsePromise: Promise<Response>,
    pageName: AppPageName | null,
  ): Promise<Response> {
    const res = await responsePromise;
    const headers = new Headers(res.headers);
    headers.set("x-content-type-options", "nosniff");
    headers.set("x-frame-options", "DENY");
    headers.set("referrer-policy", "no-referrer");
    if (pageName) {
      headers.set("content-security-policy", buildAppPageCspHeader(pageName));
      // The page is written anew each time, so its length on disk no longer holds.
      headers.delete("content-length");
      if (res.ok) {
        const page = withPageLook(await res.text(), deps.pageLook?.() ?? DEFAULT_PAGE_LOOK);
        return new Response(page, { status: res.status, statusText: res.statusText, headers });
      }
    }
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  function resolveAppPageName(pathname: string): AppPageName | null {
    if (pathname === "/" || pathname === "/index.html") return "index";
    if (pathname === "/settings.html") return "settings";
    if (pathname === "/workbench.html") return "workbench";
    if (pathname === "/subtitles.html") return "subtitles";
    if (pathname === "/coach.html") return "coach";
    return null;
  }

  function serveAppFile(url: URL): Promise<Response> | Response {
    const pathname = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    if (pathname.startsWith("/avatar2d/")) {
      if (!deps.bundledRoot) return new Response(null, { status: 404 });
      const avatarRoot = normalize(join(deps.bundledRoot, "assets", "avatar2d"));
      const rel = pathname.slice("/avatar2d/".length);
      const assetFile = normalize(join(avatarRoot, rel));
      if (!assetFile.startsWith(avatarRoot + sep)) return new Response(null, { status: 403 });
      const ext = extname(assetFile).toLowerCase();
      if (ext !== ".json" && ext !== ".png" && ext !== ".webp" && ext !== ".svg") {
        return new Response(null, { status: 403 });
      }
      if (!existsSync(assetFile)) return new Response(null, { status: 404 });
      return withAppResponseHeaders(net.fetch(pathToFileURL(assetFile).toString()), null);
    }
    const file = normalize(join(deps.rendererDir, pathname));
    if (!file.startsWith(deps.rendererDir + sep)) return new Response(null, { status: 403 });
    return withAppResponseHeaders(
      net.fetch(pathToFileURL(file).toString()),
      resolveAppPageName(pathname),
    );
  }

  function registerProtocol(): void {
    const handle = (request: Request): Promise<Response> | Response => {
      const url = new URL(request.url);
      if (url.host === "model") return serveModelFile(url);
      if (url.host === "app") return serveAppFile(url);
      return new Response(null, { status: 404 });
    };
    protocol.handle(deps.scheme, handle);
    if (deps.scheme !== "aichan") protocol.handle("aichan", handle);
  }

  async function inspectImportedModelDiagnostics(
    filePath: string,
  ): Promise<AvatarCompatibilityReport | undefined> {
    try {
      const bytes = await readFile(filePath);
      const report = analyzeAvatarCompatibility({
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        filename: basename(filePath),
      });
      deps.onAvatarDiagnostics?.(report);
      console.info(
        `[model] compatibility (${report.format}): ${report.grade} (${report.score}/100, missing required: ${report.missingRequired.length})`,
      );
      return report;
    } catch {
      return undefined;
    }
  }

  /** One import at a time: a second request while its dialogs are open is not a second import. */
  const importModel = oneAtATime(chooseAndImportModel, (error) =>
    console.error("[model] import failed:", error),
  );

  async function chooseAndImportModel(): Promise<void> {
    const consent = await dialog.showMessageBox({
      type: "info",
      title: "Import a character model",
      message: "Choose a .vrm, .pmx/.pmd, .glb/.gltf, or 2D rig.json file",
      detail:
        "Use a .vrm, .pmx/.pmd, .glb/.gltf, or open 2D layered-sprite rig.json model you are permitted to use and follow its creator's license terms.\n\n" +
        "The model and its textures are packed into one encrypted file that only opens on this computer, " +
        "for this user account. The app never shares, uploads or exposes the raw model files.\n\n" +
        UNOFFICIAL_NOTICE,
      buttons: ["Choose file…", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    if (consent.response !== 0) return;

    const picked = await dialog.showOpenDialog({
      title: "Choose a .vrm, .pmx/.pmd, .glb/.gltf, or 2D rig.json file",
      properties: ["openFile"],
      filters: SUPPORTED_MODEL_DIALOG_FILTERS.map((f) => ({
        name: f.name,
        extensions: [...f.extensions],
      })),
    });
    const file = picked.filePaths[0];
    if (picked.canceled || !file) return;

    try {
      const files = await packIntoBundle(file);
      await deps.onImportedStandaloneModel?.();
      await loadModelBundle();
      await inspectImportedModelDiagnostics(file);
      deps.sendToWindow("app:state", deps.appState(false));
      console.log(`[model] imported ${files} files`);
    } catch (error) {
      dialog.showErrorBox(
        "Could not import the model",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async function importModelFile(
    filePath: string,
  ): Promise<
    | { ok: true; files: number; name: string; compatibility?: AvatarCompatibilityReport }
    | { ok: false; error: string }
  > {
    try {
      const files = await packIntoBundle(filePath);
      await deps.onImportedStandaloneModel?.();
      await loadModelBundle();
      const compatibility = await inspectImportedModelDiagnostics(filePath);
      deps.sendToWindow("app:state", deps.appState(false));
      const name = modelBundle?.info?.name?.trim() || "Custom Avatar";
      console.log(`[model] imported ${files} files (${name})`);
      return { ok: true, files, name, ...(compatibility ? { compatibility } : {}) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function removeModel(): Promise<void> {
    const answer = await dialog.showMessageBox({
      type: "question",
      message: "Remove the imported character model?",
      detail: "The packed copy is deleted from this computer. Your original files are not touched.",
      buttons: ["Remove", "Cancel"],
      defaultId: 1,
      cancelId: 1,
    });
    if (answer.response !== 0) return;
    await rm(modelBundleFile(), { force: true });
    await loadModelBundle();
    deps.sendToWindow("app:state", deps.appState(false));
  }

  async function switchCharacterBundle(
    bundlePath: string,
    options: { trustedPublicKeysPem?: readonly string[]; requireSignature?: boolean } = {},
  ): Promise<CharacterBundleManifest> {
    const opened = await openSignedCharacterBundle(bundlePath, options);
    modelBundle = opened.bundle;
    modelRevision += 1;
    deps.sendToWindow("app:state", deps.appState(false));
    return opened.manifest;
  }

  return {
    bundle: () => modelBundle,
    revision: () => modelRevision,
    loadModelBundle,
    switchCharacterBundle,
    packIntoBundle,
    importModelFile,
    registerProtocol,
    importModel,
    removeModel,
  };
}
