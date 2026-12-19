import { execFile } from "node:child_process";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  ML_KEM_768_CIPHERTEXT_BYTES,
  ML_KEM_768_SHARED_SECRET_BYTES,
  parseLlamaServerHelpCapabilities,
  probeMlKem768,
  probeProxmox,
  probeTls13HybridLoopback,
  redactHomePath,
  runV8TestbedProbe,
  type V8TestbedHealthReport,
} from "../scripts/check-v8-testbed.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");

async function allocateClosedLoopbackPort(): Promise<number> {
  const srv = createNetServer();
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    srv.once("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        rejectPort(new Error("Failed to bind ephemeral port"));
        return;
      }
      resolvePort(addr.port);
    });
  });
  await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  return port;
}

describe("Pre-v8 Gate G8.3 automated testbed health probe (scripts/check-v8-testbed.ts)", () => {
  it("runs live FIPS 203 ML-KEM-768 encap/decap (ctLen=1088) and live TLS 1.3 X25519MLKEM768 loopback handshake", async () => {
    const mlkem = probeMlKem768();
    expect(mlkem.ok).toBe(true);
    expect(mlkem.algorithm).toBe("ml-kem-768");
    expect(mlkem.ciphertextBytes).toBe(ML_KEM_768_CIPHERTEXT_BYTES);
    expect(mlkem.sharedSecretBytes).toBe(ML_KEM_768_SHARED_SECRET_BYTES);
    expect(mlkem.roundTripMatch).toBe(true);

    const tlsRes = await probeTls13HybridLoopback();
    expect(tlsRes.ok).toBe(true);
    expect(tlsRes.protocol).toBe("TLSv1.3");
    expect(tlsRes.ephemeralGroup).toBe("X25519MLKEM768");
    expect(tlsRes.cipher).toMatch(/^TLS_/);
  });

  it("candidly reports offline on unreachable ports and online on a live loopback listener without fabricating", async () => {
    const closedApiPort = await allocateClosedLoopbackPort();
    const closedSshPort = await allocateClosedLoopbackPort();
    const offline = await probeProxmox({
      host: "127.0.0.1",
      apiPort: closedApiPort,
      sshPort: closedSshPort,
      timeoutMs: 1_000,
    });
    expect(offline.status).toBe("offline");
    expect(offline.apiPort?.reachable).toBe(false);
    expect(offline.sshPort?.reachable).toBe(false);

    const listener = createNetServer((sock) => sock.end());
    try {
      const livePort = await new Promise<number>((resolvePort, rejectPort) => {
        listener.once("error", rejectPort);
        listener.listen(0, "127.0.0.1", () => {
          const addr = listener.address();
          if (!addr || typeof addr === "string") {
            rejectPort(new Error("Failed to bind loopback server"));
            return;
          }
          resolvePort(addr.port);
        });
      });

      const online = await probeProxmox({
        host: "127.0.0.1",
        apiPort: livePort,
        sshPort: closedSshPort,
        timeoutMs: 1_000,
      });
      expect(online.status).toBe("online");
      expect(online.apiPort?.reachable).toBe(true);
      expect(online.sshPort?.reachable).toBe(false);
    } finally {
      await new Promise<void>((resolveClose) => listener.close(() => resolveClose()));
    }
  });

  it("parses llama-server capability flags and redacts user home directories from reported paths", () => {
    const parsed = parseLlamaServerHelpCapabilities(
      [
        "  -ctxcp, --ctx-checkpoints, --swa-checkpoints N",
        "  --spec-type none,draft-simple,draft-mtp,ngram-mod",
        "  --control-vector FNAME",
      ].join("\n"),
    );
    expect(parsed.ctxCheckpoints).toBe(true);
    expect(parsed.specType).toBe(true);
    expect(parsed.specTypes).toEqual(["none", "draft-simple", "draft-mtp", "ngram-mod"]);
    expect(parsed.controlVector).toBe(true);

    const home = homedir();
    expect(redactHomePath(join(home, "Android", "Sdk"))).toBe("~/Android/Sdk");
    expect(redactHomePath("/usr/local/lib/ollama/llama-server")).toBe(
      "/usr/local/lib/ollama/llama-server",
    );
    expect(redactHomePath(null)).toBeNull();
  });

  it("executes scripts/check-v8-testbed.ts --json --skip-proxmox end-to-end with valid schema and zero home-path leaks", async () => {
    const direct = await runV8TestbedProbe({ skipProxmox: true });
    expect(direct.schemaVersion).toBe("v8-testbed-health.v1");
    expect(direct.pqc.mlKem768.ok).toBe(true);
    expect(direct.pqc.tls13HybridLoopback.ok).toBe(true);
    expect(direct.proxmox.status).toBe("skipped");

    const scriptPath = join(REPO_ROOT, "scripts", "check-v8-testbed.ts");
    const { stdout } = await execFileAsync(
      process.execPath,
      [scriptPath, "--json", "--skip-proxmox"],
      { cwd: REPO_ROOT, timeout: 30_000 },
    );
    const parsed = JSON.parse(stdout) as V8TestbedHealthReport;
    expect(parsed.schemaVersion).toBe("v8-testbed-health.v1");
    expect(parsed.host.nodeVersion).toBe(process.version);
    expect(parsed.pqc.mlKem768.ok).toBe(true);
    expect(parsed.pqc.mlKem768.ciphertextBytes).toBe(1_088);
    expect(parsed.pqc.tls13HybridLoopback.ok).toBe(true);
    expect(parsed.pqc.tls13HybridLoopback.ephemeralGroup).toBe("X25519MLKEM768");
    expect(parsed.readinessSummary.coreLocalPqcReady).toBe(true);
    expect(parsed.proxmox.status).toBe("skipped");

    const home = homedir();
    if (home.length > 1) {
      expect(stdout).not.toContain(home);
    }
  });
});
