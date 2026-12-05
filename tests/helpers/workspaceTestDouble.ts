/**
 * An in-process stand-in for an isolated workspace, for tests of everything around the display:
 * control states, the queue pausing on takeover, RPC and IPC plumbing.
 *
 * It starts no process and isolates nothing. Its picture is a blank image and its input goes into
 * a list. It lives here, under `tests/`, so that the app cannot select it: the manager only uses
 * it when a test passes it in as `driver`.
 */
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type {
  WorkspaceDriver,
  WorkspaceDriverHandle,
  WorkspaceInputEvent,
} from "../../src/core/isolatedWorkspace.ts";

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

/** A small valid PNG of one colour. */
export function blankPngBase64(width: number, height: number): string {
  const w = Math.max(1, Math.min(256, Math.round(width)));
  const h = Math.max(1, Math.min(256, Math.round(height)));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const stride = 1 + w * 4;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const px = y * stride + 1 + x * 4;
      raw[px] = 15;
      raw[px + 1] = 23;
      raw[px + 2] = 42;
      raw[px + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

export class TestDoubleWorkspaceDriver implements WorkspaceDriver {
  readonly backend = "test-double" as const;
  /** Every input event any workspace of this driver was sent, oldest first. */
  readonly inputLog: WorkspaceInputEvent[] = [];
  private readonly now: () => Date;

  constructor(now?: () => Date) {
    this.now = now ?? (() => new Date());
  }

  async start(config: {
    id: string;
    width: number;
    height: number;
    runtimeDir: string;
  }): Promise<WorkspaceDriverHandle> {
    const profileDir = join(config.runtimeDir, config.id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const base64 = blankPngBase64(Math.min(64, config.width), Math.min(64, config.height));
    return {
      backend: "test-double",
      profileDir,
      env: { AI_CHAN_NO_VIRTUAL_INPUT: "1", AI_CHAN_ISOLATED_WORKSPACE: config.id },
      captureFrame: async () => ({
        mimeType: "image/png",
        base64,
        width: config.width,
        height: config.height,
        capturedAt: this.now().toISOString(),
      }),
      sendInput: async (event) => {
        this.inputLog.push(event);
      },
      stop: async () => {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

/** A fresh stand-in driver, for `new IsolatedWorkspaceManager({ driver: testDoubleDriver() })`. */
export function testDoubleDriver(now?: () => Date): TestDoubleWorkspaceDriver {
  return new TestDoubleWorkspaceDriver(now);
}
