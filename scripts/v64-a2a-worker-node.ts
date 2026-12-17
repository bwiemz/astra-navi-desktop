#!/usr/bin/env node
/**
 * Standalone Pinned-mTLS AAIF A2A Worker Node Process (`scripts/v64-a2a-worker-node.ts`).
 *
 * Spawned as an independent OS process (`child_process.spawn`) to prove real cross-process
 * pinned-mTLS AAIF Agent Card handshake, signed Ed25519 task execution, real SHA-256 artifact
 * round-trip, zero secret canary leaks, and mid-flight SIGKILL crash recovery.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";
import {
  createPinnedMtlsA2aWorkerServer,
  signAaifAgentCard,
  type FleetExecutionEnvelope,
  type FleetWorkerExecutionResult,
} from "../src/core/a2aFleetOrchestrator.ts";
import { writeFileDurably } from "../src/core/durableFile.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import type { SignedAaifAgentCard } from "../src/shared/v64A2aFleetIpc.ts";

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function main(): Promise<void> {
  const nodeId = argValue("--node-id") ?? `worker-node-${process.pid}`;
  const displayName = argValue("--display-name") ?? "Worker Node (Standalone OS Process)";
  const workDir = resolve(argValue("--work-dir") ?? join(process.cwd(), ".tmp-a2a-worker"));
  const allowedClientPin = (
    argValue("--allowed-client-pin") ??
    process.env["A2A_WORKER_ALLOWED_CLIENT_PIN"] ??
    ""
  ).trim();
  const clientNodeId = (
    argValue("--client-node-id") ??
    process.env["A2A_WORKER_CLIENT_NODE_ID"] ??
    ""
  ).trim();
  const clientPubKeyPem = (process.env["A2A_WORKER_CLIENT_PUBKEY_PEM"] ?? "").trim();

  const tamperSignature = hasFlag("--tamper-signature");
  const expiredCard = hasFlag("--expired-card");
  const wrongCertPin = hasFlag("--wrong-cert-pin");

  await mkdir(workDir, { recursive: true });

  const signing = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const tls = generateSelfSignedCertPem({
    commonName: nodeId,
    ipAddresses: ["127.0.0.1"],
    dnsNames: ["localhost"],
    days: 7,
  });

  let currentCard: SignedAaifAgentCard | null = null;

  const onExecute = async (
    envelope: FleetExecutionEnvelope,
    signal: AbortSignal,
  ): Promise<FleetWorkerExecutionResult> => {
    if (envelope.skill === "fleet.build_probe") {
      const target = typeof envelope.payload["target"] === "string" ? envelope.payload["target"] : "default";
      const reportJson = JSON.stringify(
        {
          workerPid: process.pid,
          workerNodeId: nodeId,
          missionId: envelope.missionId,
          stepId: envelope.stepId,
          target,
          status: "probe_ok",
        },
        null,
        2,
      );
      const buf = Buffer.from(reportJson, "utf8");
      const sha256 = createHash("sha256").update(buf).digest("hex");
      return {
        ok: true,
        outputSummary: `Build probe completed in worker PID ${process.pid} for target "${target}".`,
        vramUsedMb: 128,
        costUsd: 0.0005,
        artifactName: "build-probe.json",
        artifactBase64: buf.toString("base64"),
        artifactSha256: sha256,
      };
    }

    if (envelope.skill === "fleet.write_artifact") {
      const rawName = String(envelope.payload["fileName"] ?? "fleet-artifact.txt");
      const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
      if (!safeName || safeName === "." || safeName === ".." || safeName.includes("..")) {
        return {
          ok: false,
          outputSummary: "",
          error: "Refused invalid or parent-traversal artifact filename.",
        };
      }
      const outPath = resolve(workDir, safeName);
      const relOut = relative(workDir, outPath);
      if (!relOut || relOut === ".." || relOut.startsWith("..") || isAbsolute(relOut)) {
        return {
          ok: false,
          outputSummary: "",
          error: "Refused artifact output path escaping worker directory.",
        };
      }
      const bodyText =
        typeof envelope.payload["content"] === "string"
          ? envelope.payload["content"]
          : `verified-write:${envelope.missionId}:${envelope.stepId}`;
      const outBuf = Buffer.from(bodyText, "utf8");
      await writeFileDurably(outPath, outBuf);
      const sha256 = createHash("sha256").update(outBuf).digest("hex");
      return {
        ok: true,
        outputSummary: `Wrote verified artifact "${safeName}" (${outBuf.byteLength} bytes) in worker PID ${process.pid}.`,
        vramUsedMb: 256,
        costUsd: 0.0012,
        artifactName: safeName,
        artifactBase64: outBuf.toString("base64"),
        artifactSha256: sha256,
      };
    }

    if (envelope.skill === "fleet.long_running_job") {
      const waitMs = Math.max(
        500,
        Math.min(30_000, Number(envelope.payload["durationMs"] ?? 15_000)),
      );
      process.stdout.write(
        `${JSON.stringify({ event: "step_started", pid: process.pid, stepId: envelope.stepId, missionId: envelope.missionId })}\n`,
      );
      await new Promise<void>((resolveWait, rejectWait) => {
        const timer = setTimeout(resolveWait, waitMs);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            rejectWait(new Error("Long running worker job aborted."));
          },
          { once: true },
        );
      });
      const doneBuf = Buffer.from("long-running-completed", "utf8");
      return {
        ok: true,
        outputSummary: "Long running job finished.",
        vramUsedMb: 64,
        costUsd: 0.0002,
        artifactName: "long-job.txt",
        artifactBase64: doneBuf.toString("base64"),
        artifactSha256: createHash("sha256").update(doneBuf).digest("hex"),
      };
    }

    return {
      ok: false,
      outputSummary: "",
      error: `Unsupported worker skill "${envelope.skill}".`,
    };
  };

  const server = await createPinnedMtlsA2aWorkerServer({
    host: "127.0.0.1",
    port: 0,
    tlsKeyPem: tls.keyPem,
    tlsCertPem: tls.certPem,
    getAgentCard: () => {
      if (!currentCard) throw new Error("Worker card not initialized yet.");
      return currentCard;
    },
    allowedClientCertSha256: allowedClientPin ? [allowedClientPin] : [],
    trustedClientPublicKeys:
      clientNodeId && clientPubKeyPem ? { [clientNodeId]: clientPubKeyPem } : {},
    onExecute,
    onMetrics: (metrics) => {
      process.stdout.write(`${JSON.stringify({ event: "metrics", ...metrics })}\n`);
    },
  });

  const nowMs = Date.now();
  const issuedAt = new Date(expiredCard ? nowMs - 7_200_000 : nowMs - 5_000).toISOString();
  const expiresAt = new Date(expiredCard ? nowMs - 3_600_000 : nowMs + 3_600_000).toISOString();
  const advertisedPin = wrongCertPin ? "f".repeat(64) : server.certSha256;

  let signedCard = signAaifAgentCard(
    {
      protocolVersion: "1.0",
      nodeId,
      displayName,
      endpoint: server.url,
      pinnedCertSha256: advertisedPin,
      signingPublicKeyPem: signing.publicKey,
      capabilities: [
        {
          id: "fleet.build_probe",
          name: "Build Probe",
          description: "Read-only remote build probe returning verified SHA-256 artifact.",
          accessClass: "read_only",
        },
        {
          id: "fleet.write_artifact",
          name: "Write Verified Artifact",
          description: "Writes an owner-approved artifact file and returns its SHA-256 digest.",
          accessClass: "write_or_destructive",
        },
        {
          id: "fleet.long_running_job",
          name: "Long-Running Compute Step",
          description: "Cancellable compute step for crash/disconnect recovery verification.",
          accessClass: "read_only",
        },
      ],
      mcpTools: ["mcp:fleet.build_probe", "mcp:fleet.write_artifact"],
      vramTotalMb: 24576,
      vramFreeMb: 19200,
      gpuModel: "Worker Process GPU",
      issuedAt,
      expiresAt,
    },
    signing.privateKey,
  );

  if (tamperSignature) {
    signedCard = {
      ...signedCard,
      signature: Buffer.from("forged-signature-bytes-0000000000000000").toString("base64"),
    };
  }
  currentCard = signedCard;

  process.stdout.write(
    `${JSON.stringify({
      event: "ready",
      pid: process.pid,
      port: server.port,
      url: server.url,
      certSha256: server.certSha256,
      workDir,
      card: signedCard,
    })}\n`,
  );

  const shutdown = async (): Promise<void> => {
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

void main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
