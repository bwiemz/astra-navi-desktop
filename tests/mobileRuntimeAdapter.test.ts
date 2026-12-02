import { describe, expect, it } from "vitest";
import {
  BridgeMobileRuntimeAdapter,
  createMobileRuntimeAdapter,
  isPrivateLanStationUrl,
  isValidApprovalId,
  isValidSha256Fingerprint,
} from "../src/core/platform/mobile.ts";

describe("MobileRuntimeAdapter parity contract (Android & iOS)", () => {
  it("validates private LAN station URLs, SHA-256 certificate pins, and approval IDs", () => {
    expect(isPrivateLanStationUrl("https://192.168.1.50:47821")).toBe(true);
    expect(isPrivateLanStationUrl("https://10.0.0.5:47821")).toBe(true);
    expect(isPrivateLanStationUrl("https://172.16.5.4:47821")).toBe(true);
    expect(isPrivateLanStationUrl("https://100.64.10.2:47821")).toBe(true);
    expect(isPrivateLanStationUrl("http://127.0.0.1:47821")).toBe(true);
    expect(isPrivateLanStationUrl("http://127.0.1.1:47821")).toBe(true);
    expect(isPrivateLanStationUrl("http://localhost:47821")).toBe(true);
    expect(isPrivateLanStationUrl("http://[::1]:47821")).toBe(true);
    expect(isPrivateLanStationUrl("https://station.local:47821")).toBe(true);
    expect(isPrivateLanStationUrl("http://192.168.1.50:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://8.8.8.8:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://evil.example/station")).toBe(false);

    // Block cloud metadata / link-local / unspecified / IETF protocol / multicast / IPv6 equivalents
    expect(isPrivateLanStationUrl("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isPrivateLanStationUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isPrivateLanStationUrl("https://0.0.0.0:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://192.0.0.1:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://224.0.0.1:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://239.255.255.250:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://[fe80::1]:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://[ff02::1]:47821")).toBe(false);
    expect(isPrivateLanStationUrl("https://[::ffff:169.254.169.254]:47821")).toBe(false);

    const fp = "a".repeat(64);
    expect(isValidSha256Fingerprint(fp)).toBe(true);
    expect(isValidSha256Fingerprint("not-hex")).toBe(false);

    expect(isValidApprovalId("approval_A15_test_12345")).toBe(true);
    expect(isValidApprovalId("short")).toBe(false);
  });

  it("supports biometrics, camera borrow, 16 kHz PTT, capped outbox LAN flush, and background polling", async () => {
    const sent: string[] = [];
    let sealed: string | null = null;
    const android = createMobileRuntimeAdapter({
      platform: "android",
      pairedStationId: "station-home-1",
      bridge: {
        discoverStations: async () => [
          { id: "s1", name: "Home PC", baseUrl: "https://192.168.1.10:47821" },
          { id: "bad", name: "Public", baseUrl: "https://evil.example:47821" },
          { id: "meta", name: "Metadata", baseUrl: "https://169.254.169.254/latest" },
        ],
        biometricsAvailable: async () => true,
        sealKey: async (k) => {
          sealed = k;
        },
        hasSealedKey: async () => sealed !== null,
        unlock: async () =>
          sealed ? { ok: true, key: sealed } : { ok: false, error: "no key" },
        signApprovalChallenge: async (digestHex) => ({
          ok: true,
          signatureBase64: `sig:${digestHex.slice(0, 8)}`,
          attestationType: "biometric",
        }),
        cameraAvailable: async () => true,
        borrowCameraFrame: async () => ({
          ok: true,
          mimeType: "image/jpeg",
          dataBase64: "AQID",
          width: 1280,
          height: 720,
          capturedAt: new Date().toISOString(),
        }),
        voiceAvailable: async () => true,
        startVoice: async () => undefined,
        stopVoice: async () => ({
          pcm16Base64: "AAAA",
          sampleRateHz: 16_000,
          channels: 1,
          durationMs: 1200,
        }),
        scheduleBackgroundPolling: async () => ({
          scheduled: true,
          mechanism: "job_scheduler",
        }),
        sendOutboxItem: async (_target, entry) => {
          sent.push(entry.text);
          return true;
        },
      },
    });

    expect(android).toBeInstanceOf(BridgeMobileRuntimeAdapter);
    const stations = await android.stationLink.discoverStations();
    expect(stations).toHaveLength(1);
    expect(stations[0]?.id).toBe("s1");

    expect(android.stationLink.verifyPinnedCert("A".repeat(64), "a".repeat(64))).toBe(true);
    expect(android.stationLink.verifyPinnedCert("A".repeat(64), "b".repeat(64))).toBe(false);

    await android.biometrics.sealKey("session-secret-xyz");
    expect(await android.biometrics.unlock("Approve")).toEqual({
      ok: true,
      key: "session-secret-xyz",
    });
    const signed = await android.biometrics.signApprovalChallenge?.("deadbeef".repeat(8), "Approve");
    expect(signed?.ok).toBe(true);

    const frame = await android.camera.borrowFrame({ purpose: "document_scan" });
    expect(frame.ok).toBe(true);

    await android.voice.startPushToTalk({ sampleRateHz: 16_000 });
    const clip = await android.voice.stopPushToTalk();
    expect(clip?.sampleRateHz).toBe(16_000);

    // Outbox caps at 25 items and blocks flush to non-LAN URLs.
    for (let i = 0; i < 30; i += 1) {
      await android.outbox.enqueue({ text: `msg-${i}` });
    }
    expect((await android.outbox.list()).length).toBe(25);
    await expect(
      android.outbox.flush({ baseUrl: "https://public.example/api", bearerToken: "t" }),
    ).rejects.toThrow(/Refused mobile outbox flush/i);
    await expect(
      android.outbox.flush({ baseUrl: "https://169.254.169.254/latest", bearerToken: "t" }),
    ).rejects.toThrow(/Refused mobile outbox flush/i);

    const flushed = await android.outbox.flush({
      baseUrl: "https://192.168.1.10:47821",
      bearerToken: "tok",
    });
    expect(flushed).toEqual({ sent: 25, remaining: 0 });
    expect(sent).toHaveLength(25);

    const bg = await android.lifecycle.scheduleBackgroundPolling(15);
    expect(bg).toEqual({ scheduled: true, mechanism: "job_scheduler" });
  });

  it("handles optional iOS camera unavailability cleanly without throwing", async () => {
    const ios = createMobileRuntimeAdapter({ platform: "ios" });
    const res = await ios.camera.borrowFrame({ purpose: "two_factor_qr" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.unsupported).toBe(true);
    }
    const bg = await ios.lifecycle.scheduleBackgroundPolling();
    expect(bg.mechanism).toBe("bg_app_refresh");
  });
});
