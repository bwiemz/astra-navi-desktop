import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MATTER_1_4_CLUSTERS,
  MATTER_1_5_DEFERRED_CAMERA_CLUSTERS,
  MATTER_EXPERIMENTAL_CAMERAS_DEFAULT,
  MATTER_FABRIC_STATE_SEALED_FILE,
  parseMatterPairingCode,
  startLocalMatter14DeviceServer,
} from "../src/core/matter14Local.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const closers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const close = closers.pop();
    if (close) await close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase v6.2 Track 2 — Real Pure-Node @matter/main PASE/CASE Protocol Live Integration", () => {
  it("commissions and toggles a real in-process @matter/main ServerNode OnOff light + Thermostat via AstraDaemon over PASE/CASE UDP", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "astra-v62-matter-live-"));
    tempDirs.push(dataDir);

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      encryptionPassphrase: "v62-matter-test-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    closers.push(() => daemon.stop());

    // CLM-60: zero cold-boot disk writes or Matter runtime startup before first use
    expect(existsSync(join(dataDir, MATTER_FABRIC_STATE_SEALED_FILE))).toBe(false);
    const controller = daemon.getRoomProtocols().getMatterController();
    expect(controller.status().runtimeInitialized).toBe(false);
    expect(controller.status().experimentalMatterCameras).toBe(MATTER_EXPERIMENTAL_CAMERAS_DEFAULT);
    expect(controller.status().experimentalMatterCameras).toBe(false);

    // Start a REAL @matter/main ServerNode hosting an ExtendedColorLight (OnOff + Level + Color) and Thermostat
    const virtualNode = await startLocalMatter14DeviceServer(
      {
        "desk-light": { onOff: false, currentLevel: 64, colorTemperatureMireds: 350 },
        "office-thermostat": {
          localTemperature: 2150,
          occupiedHeatingSetpoint: 2000,
          occupiedCoolingSetpoint: 2500,
        },
      },
      { passcode: 20202021, discriminator: 3840 },
    );
    closers.push(() => virtualNode.stop());

    // Validate real @matter/main/types Manual + QR pairing code decoders
    const parsedManual = await parseMatterPairingCode(virtualNode.manualPairingCode);
    expect(parsedManual.kind).toBe("manual");
    expect(parsedManual.passcode).toBe(20202021);
    const parsedQr = await parseMatterPairingCode(virtualNode.qrPairingCode);
    expect(parsedQr.kind).toBe("qr");
    expect(parsedQr.passcode).toBe(20202021);
    expect(parsedQr.discriminator).toBe(3840);

    // Commission the virtual OnOff light live using its real Matter QR pairing code -> PASE + CASE
    const lightDev = await controller.commissionWithPairingCode({
      pairingCode: virtualNode.qrPairingCode,
      nodeId: "desk-light",
      name: "Desk Lamp",
      roomId: "office",
      host: virtualNode.host,
      port: virtualNode.port,
      clusters: [
        MATTER_1_4_CLUSTERS.OnOff,
        MATTER_1_4_CLUSTERS.LevelControl,
        MATTER_1_4_CLUSTERS.ColorControl,
      ],
    });
    expect(lightDev.fabricCommissioned).toBe(true);
    expect(lightDev.transportKind).toBe("matter-js-pase-case");
    expect(lightDev.matterPeerId).toBeTruthy();
    expect(controller.status().runtimeInitialized).toBe(true);
    // Encrypted state sealed under dataDir/matter-fabric.enc (zero plaintext JSON)
    expect(existsSync(join(dataDir, MATTER_FABRIC_STATE_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dataDir, "matter-fabric.json"))).toBe(false);

    // Read initial OnOff over real CASE session
    const initialRead = await controller.readCluster("desk-light", "OnOff");
    expect(initialRead.transportKind).toBe("matter-js-pase-case");
    expect(initialRead.attributes["onOff"]).toBe(false);

    // Toggle OnOff live over CASE (Captain-confirmed) and verify physical/virtual ServerNode flipped
    const toggle1 = await controller.invokeCommand(
      "desk-light",
      "OnOff",
      "toggle",
      {},
      { confirm: () => true },
    );
    expect(toggle1.state["onOff"]).toBe(true);
    expect(virtualNode.getNodeState("desk-light")?.onOff).toBe(true);

    const offRes = await controller.invokeCommand(
      "desk-light",
      "OnOff",
      "off",
      {},
      { confirm: () => true },
    );
    expect(offRes.state["onOff"]).toBe(false);
    expect(virtualNode.getNodeState("desk-light")?.onOff).toBe(false);

    // Commission Thermostat endpoint on the same Matter ServerNode and raise setpoint over CASE
    const thermoDev = await controller.commissionDevice({
      nodeId: "office-thermostat",
      name: "Office Thermostat",
      roomId: "office",
      host: virtualNode.host,
      port: virtualNode.port,
      clusters: [MATTER_1_4_CLUSTERS.Thermostat],
      pairingCode: virtualNode.qrPairingCode,
    });
    expect(thermoDev.fabricCommissioned).toBe(true);
    const thermoBefore = await controller.readCluster("office-thermostat", "Thermostat");
    expect(thermoBefore.attributes["occupiedHeatingSetpoint"]).toBe(2000);
    const thermoAfter = await controller.invokeCommand(
      "office-thermostat",
      "Thermostat",
      "setpointRaiseLower",
      { mode: 0, amount: 15 },
      { confirm: () => true },
    );
    expect(thermoAfter.state["occupiedHeatingSetpoint"]).toBe(2150);
    expect(virtualNode.getNodeState("office-thermostat")?.occupiedHeatingSetpoint).toBe(2150);

    // Capability-scoped tool rule: read-only device denies actuation even when Captain confirms
    await controller.commissionDevice({
      nodeId: "readonly-light",
      name: "Read-Only Mirror",
      host: virtualNode.host,
      port: virtualNode.port,
      clusters: [MATTER_1_4_CLUSTERS.OnOff],
      capabilityScopes: ["read"],
      pairingCode: virtualNode.qrPairingCode,
    });
    await expect(
      controller.invokeCommand("readonly-light", "OnOff", "on", {}, { confirm: () => true }),
    ).rejects.toMatchObject({ code: "MATTER_CAPABILITY_DENIED" });

    // Audit log captured real PASE/CASE commission, read, invoke, and capability denial
    const audit = controller.getAuditLog();
    expect(audit.some((e) => e.operation === "commission" && e.allowed && e.reason.includes("PASE/CASE"))).toBe(true);
    expect(audit.some((e) => e.operation === "invoke" && e.allowed && e.command === "toggle")).toBe(true);
    expect(audit.some((e) => e.operation === "invoke" && !e.allowed && e.code === "MATTER_CAPABILITY_DENIED")).toBe(true);
  }, testLimit(15_000));

  it("keeps Matter 1.5.1 camera WebRTC signaling strictly off by default and enforces RAM-only opt-in signaling", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "astra-v62-matter-cam-"));
    tempDirs.push(dataDir);

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      encryptionPassphrase: "v62-matter-cam-passphrase",
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    closers.push(() => daemon.stop());

    const controller = daemon.getRoomProtocols().getMatterController();

    // Off by default: camera cluster commissioning and WebRTC signaling MUST fail closed
    await expect(
      controller.commissionDevice({
        nodeId: "porch-cam",
        name: "Porch Matter 1.5.1 Camera",
        host: "192.168.1.90",
        clusters: [MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.WebRTCTransportProvider],
      }),
    ).rejects.toMatchObject({ code: "MATTER_1_5_CAMERAS_DEFERRED" });

    await expect(
      controller.signalExperimentalCameraWebRtc(
        { nodeId: "porch-cam", action: "solicitOffer" },
        { confirm: () => true },
      ),
    ).rejects.toMatchObject({ code: "MATTER_1_5_CAMERAS_DEFERRED" });

    // Enabling without explicit captainOptIn fails closed
    await expect(controller.setExperimentalMatterCameras(true)).rejects.toMatchObject({
      code: "MATTER_1_5_CAMERAS_DEFERRED",
    });

    // Explicit Captain opt-in unlocks experimental RAM-only WebRTC signaling envelope
    expect(await controller.setExperimentalMatterCameras(true, { captainOptIn: true })).toBe(true);
    await controller.commissionDevice({
      nodeId: "porch-cam",
      name: "Porch Matter 1.5.1 Camera",
      host: "192.168.1.90",
      clusters: [
        MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.CameraAvStreamManagement,
        MATTER_1_5_DEFERRED_CAMERA_CLUSTERS.WebRTCTransportProvider,
      ],
    });

    // Unconfirmed WebRTC session still denied
    await expect(
      controller.signalExperimentalCameraWebRtc({ nodeId: "porch-cam", action: "solicitOffer" }),
    ).rejects.toMatchObject({ code: "MATTER_PERMISSION_DENIED" });

    // Confirmed signaling returns real @matter/main WebRtcTransportProvider metadata with RAM-only guarantee
    const env = await controller.signalExperimentalCameraWebRtc(
      { nodeId: "porch-cam", action: "solicitOffer", streamUsage: "liveView" },
      { confirm: () => true },
    );
    expect(env.ok).toBe(true);
    expect(env.experimental).toBe(true);
    expect(env.ramOnlyZeroDisk).toBe(true);
    expect(env.clusterId).toBe(0x0553);
    expect(env.p2pLeg).toBe("renderer-RTCPeerConnection");
    expect(controller.status().activeWebRtcSessions).toBe(1);

    // Turning experimental cameras back off clears active sessions immediately
    await controller.setExperimentalMatterCameras(false);
    expect(controller.status().activeWebRtcSessions).toBe(0);
  });

  it("refuses daemon RPC matter14.signalExperimentalCameraWebRtc and matter14.invokeCommand while vault is locked", async () => {
    // Build handlers directly with an explicitly locked vault predicate
    const { createRoomProtocolsHandlers } = await import(
      "../src/daemon/handlers/roomProtocolsHandlers.ts"
    );
    const lockedRpcs = createRoomProtocolsHandlers({
      config: { value: { handsOff: false } } as never,
      getEncryptedStore: () => null,
      isLocked: () => true,
      getResourceGovernor: () => null,
      getMcpHub: () => null,
      getSequenceGuard: () => ({}) as never,
      getExclusionPolicy: () => undefined,
    }).buildRpcHandlers();

    const rpcCtx = {
      clientId: "locked-test",
      emitEvent: () => undefined,
    } as unknown as Parameters<NonNullable<(typeof lockedRpcs)[string]>>[1];

    const signalFn = lockedRpcs["matter14.signalExperimentalCameraWebRtc"];
    const invokeFn = lockedRpcs["matter14.invokeCommand"];
    if (!signalFn || !invokeFn) {
      throw new Error("Expected Matter RPC handlers");
    }

    await expect(
      signalFn({ nodeId: "porch-cam", action: "solicitOffer", captainConfirmed: true }, rpcCtx),
    ).rejects.toThrow(/Vault is locked/);
    await expect(
      invokeFn(
        { nodeId: "desk-lamp", cluster: "OnOff", command: "Toggle", captainConfirmed: true },
        rpcCtx,
      ),
    ).rejects.toThrow(/Vault is locked/);
  });
});
