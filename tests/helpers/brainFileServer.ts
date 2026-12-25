import { createHash, randomBytes } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ConfigStore } from "../../src/core/config.ts";
import type { LocalEngine, ModelDownloadState } from "../../src/core/engine.ts";
import type * as models from "../../src/core/models.ts";
import { GAMING_PC } from "./gamingPcHardware.ts";

type Catalogue = (typeof models)["BRAIN_MODELS"];
type BrainId = keyof Catalogue;

/** Bytes that arrive as soon as a file is asked for. The rest comes when the test says so. */
const FIRST_BYTES = 8192;

export interface BrainFileServer {
  /** The files that were asked for, in order: the brain, and the byte it began at. */
  readonly asked: { id: BrainId; from: number }[];
  /** How many files are being sent right now. */
  sending(): number;
  /** A few more bytes of every file that is being sent. */
  trickle(): void;
  /** All that is left of every file that is being sent. A file asked for after it waits again. */
  finish(): void;
  /** The connection of every file that is being sent is lost. */
  cut(): void;
  /** From now on a file arrives with other bytes than its checksum says, or as it should again. */
  spoil(isSpoilt: boolean): void;
  /** The file, as it has to be on the disk. */
  bytesOf(id: BrainId): Buffer;
  close(): Promise<void>;
}

/**
 * Hugging Face for tests: her brains, a few kilobytes each, sent from this computer as slowly as
 * a test needs. The catalogue of `models` keeps its names and addresses, and gets the sizes and
 * checksums of these files. Give it the page's own module when a page is open, and only then:
 * the addresses are answered in place of the `fetch` that is in use now.
 */
export async function serveBrains({ BRAIN_MODELS }: typeof models): Promise<BrainFileServer> {
  const ids: BrainId[] = ["small", "standard", "large"];
  const files = new Map(ids.map((id, at) => [id, randomBytes(65_536 + at * 16_384)]));
  const kept = ids.map((id) => ({ ...BRAIN_MODELS[id] }));
  const paths = new Map(ids.map((id) => [new URL(BRAIN_MODELS[id].url).pathname, id]));
  const asked: { id: BrainId; from: number }[] = [];
  const open = new Map<ServerResponse, { bytes: Buffer; at: number }>();
  let spoilt = false;

  const send = (to: ServerResponse, count: number): void => {
    const file = open.get(to);
    if (!file) return;
    const until = Math.min(file.bytes.length, file.at + count);
    const piece = file.bytes.subarray(file.at, until);
    file.at = until;
    if (until < file.bytes.length) to.write(piece);
    else {
      open.delete(to);
      to.end(piece);
    }
  };

  const server = createServer((request, response) => {
    const id = paths.get(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
    const bytes = id && files.get(id);
    if (!id || !bytes) {
      response.writeHead(404).end();
      return;
    }
    const from = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    asked.push({ id, from });
    if (from >= bytes.length) {
      response.writeHead(416).end();
      return;
    }
    response.writeHead(from > 0 ? 206 : 200, {
      "content-length": String(bytes.length - from),
      ...(from > 0
        ? { "content-range": `bytes ${from}-${bytes.length - 1}/${bytes.length}` }
        : {}),
    });
    open.set(response, { bytes: spoilt ? Buffer.alloc(bytes.length) : bytes, at: from });
    response.on("close", () => open.delete(response));
    send(response, FIRST_BYTES);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  for (const id of ids) {
    const bytes = files.get(id) ?? Buffer.alloc(0);
    Object.assign(BRAIN_MODELS[id], {
      sizeBytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  const before = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return before(paths.has(url.pathname) ? `http://127.0.0.1:${port}${url.pathname}` : input, init);
  };

  return {
    asked,
    sending: () => open.size,
    trickle: () => [...open.keys()].forEach((to) => send(to, 512)),
    finish: () => [...open.keys()].forEach((to) => send(to, Number.POSITIVE_INFINITY)),
    cut: () => {
      for (const to of open.keys()) to.destroy();
      open.clear();
    },
    spoil: (isSpoilt) => {
      spoilt = isSpoilt;
    },
    bytesOf: (id) => files.get(id) ?? Buffer.alloc(0),
    close: async () => {
      globalThis.fetch = before;
      ids.forEach((id, at) => Object.assign(BRAIN_MODELS[id], kept[at]));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A brain chosen in the app: it is saved, and then she changes over to it. */
export const brainChooser =
  (config: ConfigStore, engine: () => LocalEngine) =>
  (id: string): void =>
    void config.update({ brain: id }).then(() => engine().setChoice(id));

/**
 * Her engine as the daemon builds it when the app starts: what he asked for is in his settings,
 * and a download that was not finished is taken up from there, paused.
 */
export async function engineAtStart(app: {
  config: ConfigStore;
  modelsDir: string;
  /** The end of what she is saying. */
  whenIdle?: () => Promise<void>;
  onDownload: (now: ModelDownloadState) => void;
}): Promise<LocalEngine> {
  const { LocalEngine: Engine } = await import("../../src/core/engine.ts");
  const { brainWishInSettings } = await import("../../src/daemon/bootstrap/brainWish.ts");
  const engine: LocalEngine = new Engine({
    modelsDir: app.modelsDir,
    choice: app.config.value.brain,
    contextSize: 4096,
    idleUnloadMs: 0,
    hardwareProfile: () => Promise.resolve(GAMING_PC),
    onStatus: () => undefined,
    onDownloadUpdate: app.onDownload,
    brainWish: brainWishInSettings({
      config: app.config,
      getBrain: () => ({ whenIdle: app.whenIdle ?? (() => Promise.resolve()) }),
      getVisionSidecar: () => null,
      useBrain: (tier) => engine.setChoice(tier),
      onSettingsChanged: () => undefined,
    }),
  });
  await engine.brainDownloads.restore();
  return engine;
}
