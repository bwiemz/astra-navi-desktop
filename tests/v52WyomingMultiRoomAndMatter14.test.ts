import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/wyoming.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import {
  isMatter15CameraCluster,
  MATTER_1_4_CLUSTERS,
  MATTER_1_5_DEFERRED_CAMERA_CLUSTERS,
  Matter14LocalController,
  Matter14PolicyError,
  resolveMatter14Cluster,
  startLocalMatter14DeviceServer,
  validateMatterLanHost,
} from "../src/core/matter14Local.ts";
import { Tier1SentinelPlane } from "../src/core/sentinelPlane.ts";
import {
  WyomingMultiRoomBridgeServer,
  WyomingMultiRoomRouter,
} from "../src/core/wyomingMultiRoom.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const closers: (() => Promise<void>)[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase v5.2 Multi-Room Home Assistant Voice PE & Electrical Hardware Mute", () => {
  it("enforces anti-ping-pong room handoff hysteresis, cooldown, and failover on electrical mute", () => {
    let now = 50_000;
    const sentinel = new Tier1SentinelPlane();
    const router = new WyomingMultiRoomRouter({
      sentinelPlane: sentinel,
      handoffCooldownMs: 4_000,
      handoffHysteresisMargin: 6,
      nowMs: () => now,
    });

    router.registerSatellite({
      satelliteId: "voice-pe-office",
      roomId: "office",
      deviceModel: "Home Assistant Voice PE",
      rssiDbm: -55,
      doaDegrees: 30,
      hardwareMuteState: "unmuted",
    });
    router.registerSatellite({
      satelliteId: "voice-pe-bedroom",
      roomId: "bedroom",
      deviceModel: "Home Assistant Voice PE",
      rssiDbm: -60,
      doaDegrees: 195,
      hardwareMuteState: "unmuted",
    });
    expect(router.getActiveRoom()).toEqual({
      roomId: "office",
      satelliteId: "voice-pe-office",
    });

    // Inside 4s cooldown -> blocked even with much stronger RSSI
    now += 1_500;
    const cooled = router.requestRoomHandoff("voice-pe-bedroom", { rssiDbm: -38 });
    expect(cooled.switched).toBe(false);
    expect(cooled.reason).toBe("cooldown_active");
    expect(router.getActiveRoom().roomId).toBe("office");

    // Past cooldown, but delta (+3 dB) < 6 dB hysteresis -> held in office
    now += 3_500;
    const held = router.requestRoomHandoff("voice-pe-bedroom", { rssiDbm: -52 });
    expect(held.switched).toBe(false);
    expect(held.reason).toBe("hysteresis_hold");
    expect(router.getActiveRoom().roomId).toBe("office");

    // Past cooldown AND delta >= 6 dB -> promoted cleanly to bedroom
    const promoted = router.requestRoomHandoff("voice-pe-bedroom", {
      rssiDbm: -45,
      speechEnergyDb: 4,
    });
    expect(promoted.switched).toBe(true);
    expect(promoted.reason).toBe("handoff_promoted");
    expect(router.getActiveRoom()).toEqual({
      roomId: "bedroom",
      satelliteId: "voice-pe-bedroom",
    });

    // Electrical hardware mute on active bedroom satellite -> immediate scrub + failover to office
    const chunkOk = router.ingestAudioChunk("voice-pe-bedroom", Buffer.alloc(2048, 0x33));
    expect(chunkOk.accepted).toBe(true);
    const muteEv = router.reportHardwareMute("voice-pe-bedroom", "muted");
    expect(muteEv.scrubbed).toBe(true);
    expect(muteEv.scrubReceipt?.verifiedZeroResidual).toBe(true);
    expect(muteEv.scrubReceipt?.residualNonZeroBytes).toBe(0);
    expect(muteEv.failoverRoomId).toBe("office");
    expect(router.getActiveRoom().roomId).toBe("office");

    // Muted satellite drops audio and refuses wake/ASR even if state becomes "unknown"
    const dropped = router.ingestAudioChunk("voice-pe-bedroom", Buffer.alloc(512, 0x44));
    expect(dropped.accepted).toBe(false);
    expect(dropped.reason).toBe("hardware_mute_active");
    expect(router.canDispatchWakeOrAsr("voice-pe-bedroom")).toMatchObject({
      allowed: false,
      reason: "hardware_mute_active",
    });

    router.reportHardwareMute("voice-pe-bedroom", "unknown");
    expect(router.canDispatchWakeOrAsr("voice-pe-bedroom")).toMatchObject({
      allowed: false,
      reason: "hardware_mute_unconfirmed",
    });

    // Explicit electrical unmute unlocks bedroom satellite
    router.reportHardwareMute("voice-pe-bedroom", "unmuted");
    expect(router.canDispatchWakeOrAsr("voice-pe-bedroom")).toMatchObject({
      allowed: true,
      roomId: "bedroom",
    });
  });

  it("handles 3 real TCP Voice PE clients with mid-stream electrical mute scrub and room-isolated TTS", async () => {
    const token = generateListenerToken();
    const sentinel = new Tier1SentinelPlane();
    let virtualNow = 100_000;
    let transcribeCalls = 0;

    const srv = new WyomingMultiRoomBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: token,
      sentinelPlane: sentinel,
      handoffCooldownMs: 3_000,
      handoffHysteresisMargin: 6,
      nowMs: () => virtualNow,
      onTranscribe: async (pcm) => {
        transcribeCalls += 1;
        return { text: `pcm:${pcm.length}` };
      },
      onSynthesize: async (text) => ({
        audioPcm: Buffer.from(`spoken:${text}`, "utf8"),
        format: { rate: 24_000, width: 2, channels: 1 },
      }),
    });
    closers.push(() => srv.stop());
    const addr = await srv.start();

    const office = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    const lounge = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    const kitchen = new WyomingTcpClient("127.0.0.1", addr.port, { authToken: token });
    closers.push(() => office.close(), () => lounge.close(), () => kitchen.close());
    await Promise.all([office.connect(), lounge.connect(), kitchen.connect()]);

    for (const [client, satId, roomId, rssi] of [
      [office, "sat-office", "office", -55],
      [lounge, "sat-lounge", "lounge", -62],
      [kitchen, "sat-kitchen", "kitchen", -68],
    ] as const) {
      client.send({
        type: "satellite-register",
        data: {
          satelliteId: satId,
          roomId,
          deviceModel: "Home Assistant Voice PE",
          rssiDbm: rssi,
          doaDegrees: 90,
          hardwareMuteState: "unmuted",
        },
      });
      const ack = await client.nextEvent();
      expect(ack.type).toBe("satellite-registered");
    }

    // Room handoff to lounge after cooldown + strong signal
    virtualNow += 4_000;
    lounge.send({
      type: "detect",
      data: { satelliteId: "sat-lounge", name: "astra", rssiDbm: -42 },
    });
    const det = await lounge.nextEvent();
    expect(det.type).toBe("detection");
    expect(det.data?.["activeRoomId"]).toBe("lounge");

    // Targeted TTS reaches lounge only
    const receipt = await srv.dispatchRoomTts({ text: "Lounge check", targetRoomId: "lounge" });
    expect(receipt.delivered).toBe(true);
    expect(receipt.targetRoomId).toBe("lounge");
    expect((await lounge.nextEvent()).type).toBe("audio-start");
    expect((await lounge.nextEvent()).type).toBe("audio-chunk");
    expect((await lounge.nextEvent()).type).toBe("audio-stop");
    await expect(office.nextEvent(60)).rejects.toThrow(/Timed out/);

    // Mid-stream electrical hardware mute on kitchen scrubs buffered PCM and blocks ASR
    kitchen.send({ type: "transcribe" });
    kitchen.send({ type: "audio-start", data: { rate: 16_000, width: 2, channels: 1 } });
    kitchen.send({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: Buffer.alloc(2048, 0x7f),
    });
    kitchen.send({
      type: "hardware-mute",
      data: { satelliteId: "sat-kitchen", hardwareMuteState: "muted" },
    });
    const muteAck = await kitchen.nextEvent();
    expect(muteAck.type).toBe("hardware-mute-ack");
    expect(muteAck.data?.["scrubbed"]).toBe(true);
    expect(muteAck.data?.["residualNonZeroBytes"]).toBe(0);
    expect(Number(muteAck.data?.["totalBytesZeroized"] ?? 0)).toBeGreaterThanOrEqual(2048);

    kitchen.send({
      type: "audio-chunk",
      data: { rate: 16_000, width: 2, channels: 1 },
      payload: Buffer.alloc(512, 0x55),
    });
    const dropEv = await kitchen.nextEvent();
    expect(dropEv.type).toBe("error");
    expect(dropEv.data?.["accepted"]).toBe(false);
    expect(dropEv.data?.["reason"]).toBe("hardware_mute_active");

    kitchen.send({ type: "audio-stop" });
    const stopEv = await kitchen.nextEvent();
    expect(stopEv.type).toBe("error");
    expect(stopEv.data?.["reason"]).toBe("hardware_mute_active");
    expect(transcribeCalls).toBe(0);

    // Blocker 3 regression: re-registering muted satellite via satellite-info WITHOUT hardwareMuteState
    // MUST preserve muted state (never silently unmute!), AND empty hardware-mute frame fails closed to "unknown".
    kitchen.send({
      type: "satellite-info",
      data: { satelliteId: "sat-kitchen", roomId: "kitchen-updated" },
    });
    const reRegEv = await kitchen.nextEvent();
    expect(reRegEv.type).toBe("satellite-registered");
    expect(reRegEv.data?.["hardwareMuteState"]).toBe("muted");

    office.send({
      type: "hardware-mute",
      data: { satelliteId: "sat-office" },
    });
    const emptyMuteAck = await office.nextEvent();
    expect(emptyMuteAck.type).toBe("hardware-mute-ack");
    expect(emptyMuteAck.data?.["hardwareMuteState"]).toBe("unknown");
    expect(emptyMuteAck.data?.["unmuteConfirmed"]).toBe(false);
    expect(emptyMuteAck.data?.["scrubbed"]).toBe(true);

    // Cross-socket spoofing attempt: lounge tries to unmute kitchen -> rejected with satellite_mismatch!
    lounge.send({
      type: "hardware-mute",
      data: { satelliteId: "sat-kitchen", hardwareMuteState: "unmuted" },
    });
    const spoofErr = await lounge.nextEvent();
    expect(spoofErr.type).toBe("error");
    expect(spoofErr.data?.["code"]).toBe("satellite_mismatch");
    expect(srv.router.getSatellite("sat-kitchen")?.hardwareMuteState).toBe("muted");
  });
});

describe("Phase v5.2 Mature Matter 1.4 Local-LAN Controller & Matter 1.5 Camera Hard-Block", () => {
  it("enforces strict LAN-only host boundaries and rejects WAN/SSRF/IPv4-mapped bypasses", () => {
    for (const good of [
      "10.0.0.12",
      "172.16.4.20",
      "172.31.255.1",
      "192.168.1.50",
      "127.0.0.1",
      "::1",
      "[::1]",
      "fe80::1",
      "fe80::1%eth0",
      "fd12:3456:789a::1",
      "fc00::5",
      "::ffff:192.168.1.50",
      "desk-lamp.local",
      "office-sensor.local.",
    ]) {
      expect(validateMatterLanHost(good).ok, `expected LAN allow for ${good}`).toBe(true);
    }

    for (const bad of [
      "8.8.8.8",
      "1.1.1.1",
      "169.254.169.254",
      "169.254.1.2",
      "0.0.0.0",
      "::",
      "100.64.0.1",
      "172.15.0.1",
      "172.32.0.1",
      "224.0.0.251",
      "ff02::1",
      "::ffff:8.8.8.8",
      "::ffff:0808:0808",
      "::ffff:169.254.169.254",
      "::8.8.8.8",
      "2002:0808:0808::1",
      "64:ff9b::8.8.8.8",
      "2606:4700:4700::1111",
      "2130706433",
      "0x7f000001",
      "010.0.0.1",
      "user:pass@192.168.1.10",
      "matter.example.com",
      "evil.local.attacker.com",
      "fe80::1%eth0;rm -rf /",
    ]) {
      const res = validateMatterLanHost(bad);
      expect(res.ok, `expected LAN reject for ${bad}`).toBe(false);
      if (!res.ok) expect(res.code).toBe("MATTER_NON_LAN_HOST_BLOCKED");
    }
  });

  it("hard-blocks all Matter 1.5/1.5.1 camera & WebRTC clusters with MATTER_1_5_CAMERAS_DEFERRED", async () => {
    for (const cid of Object.values(MATTER_1_5_DEFERRED_CAMERA_CLUSTERS)) {
      expect(() => resolveMatter14Cluster(cid)).toThrow(/MATTER_1_5_CAMERAS_DEFERRED/);
    }
    for (const cname of [
      "CameraAvStreamManagement",
      "WebRTCTransportProvider",
      "WebRTCTransportRequestor",
      "0x0551",
      "0x0556",
      "1361",
      "1366",
    ]) {
      expect(isMatter15CameraCluster(cname)).toBe(true);
      expect(() => resolveMatter14Cluster(cname)).toThrow(/MATTER_1_5_CAMERAS_DEFERRED/);
    }

    const controller = new Matter14LocalController();
    closers.push(() => controller.close());
    await expect(
      controller.commissionDevice({
        nodeId: "doorbell-1",
        name: "Front Doorbell Camera",
        host: "192.168.1.88",
        clusters: [0x0551],
      }),
    ).rejects.toMatchObject({ code: "MATTER_1_5_CAMERAS_DEFERRED" });

    await expect(
      controller.commissionDevice({
        nodeId: "cam-2",
        name: "Garage Camera",
        host: "192.168.1.89",
        deviceType: 0x0142,
        clusters: [MATTER_1_4_CLUSTERS.OnOff],
      }),
    ).rejects.toMatchObject({ code: "MATTER_1_5_CAMERAS_DEFERRED" });
  });

  it("performs live loopback Matter 1.4 sensor/energy reads, gated actuator writes, and daemon RPC wiring", async () => {
    const sim = await startLocalMatter14DeviceServer({
      "studio-light": { onOff: false, currentLevel: 20, colorTemperatureMireds: 370 },
      "studio-meter": {
        measuredValue: 2240,
        occupancy: true,
        activePowerMw: 142_000,
        cumulativeEnergyImportedWh: 1_920,
      },
    });
    closers.push(() => sim.stop());

    const controller = new Matter14LocalController();
    closers.push(() => controller.close());
    await controller.commissionDevice({
      nodeId: "studio-light",
      name: "Studio Key Light",
      host: sim.host,
      port: sim.port,
      clusters: [
        MATTER_1_4_CLUSTERS.OnOff,
        MATTER_1_4_CLUSTERS.LevelControl,
        MATTER_1_4_CLUSTERS.ColorControl,
      ],
    });
    await controller.commissionDevice({
      nodeId: "studio-meter",
      name: "Studio Meter",
      host: sim.host,
      port: sim.port,
      clusters: [
        MATTER_1_4_CLUSTERS.TemperatureMeasurement,
        MATTER_1_4_CLUSTERS.OccupancySensing,
        MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement,
        MATTER_1_4_CLUSTERS.ElectricalEnergyMeasurement,
      ],
    });

    const temp = await controller.readCluster("studio-meter", MATTER_1_4_CLUSTERS.TemperatureMeasurement);
    expect(temp.attributes["celsius"]).toBe(22.4);
    const power = await controller.readCluster("studio-meter", MATTER_1_4_CLUSTERS.ElectricalPowerMeasurement);
    expect(power.attributes["activePowerMw"]).toBe(142_000);

    // Read-only sensor cluster rejects writes
    await expect(
      controller.invokeCommand("studio-meter", 0x0402, "on", {}, { confirm: () => true }),
    ).rejects.toThrow(Matter14PolicyError);

    // Unconfirmed actuator write rejected; Captain-approved write updates live loopback device
    await expect(controller.invokeCommand("studio-light", "OnOff", "on")).rejects.toMatchObject({
      code: "MATTER_PERMISSION_DENIED",
    });
    expect(sim.getNodeState("studio-light")?.onOff).toBe(false);

    const onRes = await controller.invokeCommand(
      "studio-light",
      "OnOff",
      "on",
      {},
      { confirm: () => true },
    );
    expect(onRes.state["onOff"]).toBe(true);
    expect(sim.getNodeState("studio-light")?.onOff).toBe(true);
    expect(controller.getAuditLog().some((e) => e.operation === "invoke" && e.allowed)).toBe(true);

    // Adversarial fail-closed regression: non-finite router options & bogus hardwareMuteState
    const hardenedRouter = new WyomingMultiRoomRouter({
      handoffCooldownMs: Number.NaN,
      handoffHysteresisMargin: Number.POSITIVE_INFINITY,
      ringCapacityBytes: Number.NaN,
    });
    expect(Number.isFinite(hardenedRouter.handoffCooldownMs)).toBe(true);
    expect(Number.isFinite(hardenedRouter.handoffHysteresisMargin)).toBe(true);
    const bogusMuteSat = hardenedRouter.registerSatellite({
      satelliteId: "sat-bogus",
      roomId: "hallway",
      hardwareMuteState: "not-a-state" as unknown as "muted",
    });
    expect(bogusMuteSat.hardwareMuteState).toBe("unknown");
    expect(hardenedRouter.ingestAudioChunk("sat-bogus", Buffer.alloc(64, 0xaa)).accepted).toBe(false);

    // Direct router regression: re-registering muted satellite omitting hardwareMuteState preserves muted!
    hardenedRouter.registerSatellite({
      satelliteId: "sat-living-room",
      roomId: "living-room",
      hardwareMuteState: "muted",
    });
    const reRegRouterSat = hardenedRouter.registerSatellite({
      satelliteId: "sat-living-room",
      roomId: "living-room",
    });
    expect(reRegRouterSat.hardwareMuteState).toBe("muted");
    expect(reRegRouterSat.unmuteConfirmed).toBe(false);
    expect(hardenedRouter.ingestAudioChunk("sat-living-room", Buffer.alloc(64, 0xbb)).accepted).toBe(false);

    // Adversarial fail-closed regression: non-integer / NaN Matter port, endpointId, transitionTimeDs
    await expect(
      controller.commissionDevice({
        nodeId: "bad-endpoint",
        name: "Bad Endpoint",
        host: "127.0.0.1",
        port: sim.port,
        endpointId: Number.NaN,
        clusters: [MATTER_1_4_CLUSTERS.OnOff],
      }),
    ).rejects.toMatchObject({ code: "MATTER_INVALID_COMMAND" });
    await expect(
      controller.invokeCommand(
        "studio-light",
        "LevelControl",
        "moveToLevel",
        { level: 120, transitionTimeDs: Number.POSITIVE_INFINITY },
        { confirm: () => true },
      ),
    ).rejects.toMatchObject({ code: "MATTER_INVALID_COMMAND" });

    // Verify daemon cold-boot wiring stays zero-socket and exposes shared room protocol router cleanly
    const dir = await mkdtemp(join(tmpdir(), "astra-v52-room-daemon-"));
    tempDirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      expect(daemon.getListenersStatus().wyoming.running).toBe(false);
      expect(daemon.getRoomProtocols().getWyomingRouter().snapshot().satelliteCount).toBe(0);
    } finally {
      await daemon.stop();
    }
  });
});
