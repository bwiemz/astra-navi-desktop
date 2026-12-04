import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * README (R3): screenshots are read by the local `LlamaVisionSidecar`. This drives the
 * daemon's own Sight and sidecar, configured the way a user does (`sight.visionEndpoint`),
 * against a stand-in vision server on 127.0.0.1.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

interface SeenVisionRequest {
  path: string;
  prompt: string;
  imageUrl: string;
}

/** A loopback stand-in for an OpenAI-compatible vision server (llama-server + mmproj). */
async function startFakeVisionServer(): Promise<{ origin: string; seen: SeenVisionRequest[] }> {
  const seen: SeenVisionRequest[] = [];
  const server: Server = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
        messages?: { role: string; content: unknown }[];
      };
      const user = body.messages?.find((m) => m.role === "user");
      let prompt = "";
      let imageUrl = "";
      if (Array.isArray(user?.content)) {
        for (const part of user.content as {
          type: string;
          text?: string;
          image_url?: { url: string };
        }[]) {
          if (part.type === "text" && part.text) prompt = part.text;
          if (part.type === "image_url" && part.image_url) imageUrl = part.image_url.url;
        }
      }
      seen.push({ path: req.url ?? "", prompt, imageUrl });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "A terminal showing a failed build." } }],
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, seen };
}

describe("LlamaVisionSidecar through AstraDaemon", () => {
  it("reads a screenshot with the daemon's vision sidecar at a loopback endpoint, and refuses a LAN one", async () => {
    const vision = await startFakeVisionServer();
    const dir = await mkdtemp(join(tmpdir(), "astra-vision-daemon-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      encryptionPassphrase: "vision-daemon-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    const cfg = daemon.getConfigStore();
    const sidecar = daemon.getVisionSidecar();
    const sight = daemon.getSight();
    if (!sidecar || !sight) throw new Error("Expected the daemon's vision sidecar and Sight");

    // A vision server elsewhere on the network is refused.
    await cfg.update({
      sight: { ...cfg.value.sight, nativeVision: true, visionEndpoint: "http://192.168.1.50:8080" },
    });
    expect(sidecar.status()).toMatchObject({
      available: false,
      mode: "unavailable",
      endpoint: null,
    });

    await cfg.update({ sight: { ...cfg.value.sight, visionEndpoint: vision.origin } });
    expect(sidecar.status()).toMatchObject({ available: true, mode: "loopback-endpoint" });

    const shot = join(dir, "shot.png");
    await writeFile(
      shot,
      await sharp({
        create: { width: 640, height: 360, channels: 3, background: { r: 20, g: 20, b: 20 } },
      })
        .png()
        .toBuffer(),
    );
    const seen = await sight.read(shot, undefined, { question: "Did the build pass?" });

    expect(seen.description).toBe("A terminal showing a failed build.");
    expect(seen.visionEngine).toBe("llama-mmproj");
    expect(vision.seen).toHaveLength(1);
    expect(vision.seen[0]?.path).toBe("/v1/chat/completions");
    expect(vision.seen[0]?.prompt).toContain("Did the build pass?");
    expect(vision.seen[0]?.imageUrl.startsWith("data:image/png;base64,")).toBe(true);
  });
});
