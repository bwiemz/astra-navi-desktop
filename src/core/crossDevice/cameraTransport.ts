import { loadSharp } from "../lazySharp.ts";
import {
  notifyKdeConnectCameraRequest,
  type CameraBorrowPurpose,
  type PhoneCameraBorrowResult,
  type PhoneCameraTransport,
} from "../phone.ts";
import { sanitizeVisualText } from "../riskRules.ts";
import type { StationCameraTransportDeps } from "./types.ts";

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return true;
  }
}

function pickKdeConnectStationUrl(
  addresses: readonly string[],
  allowLoopbackForTest: boolean,
  fallbackPort?: number,
): string | null {
  for (const addr of addresses) {
    if (!isLoopbackUrl(addr)) return addr;
  }
  if (!allowLoopbackForTest) return null;
  if (addresses[0]) return addresses[0];
  return fallbackPort && fallbackPort > 0 ? `https://127.0.0.1:${fallbackPort}` : null;
}

function purposeVisionQuestion(purpose: CameraBorrowPurpose): string {
  if (purpose === "document_scan") {
    return "Read and summarize the document shown in this photo, including headings and key text.";
  }
  if (purpose === "two_factor_qr") {
    return "Describe what code or QR prompt is shown in this photo without inventing characters.";
  }
  return "Briefly describe what is shown in this phone camera photo.";
}

/**
 * Primary phone camera-borrow transport over Station TLS, with optional best-effort
 * KDE Connect URL handoff on Linux and strictly RAM-only visual/OCR inspection via `Sight`.
 */
export function createStationCameraTransportImpl(
  deps: StationCameraTransportDeps,
): PhoneCameraTransport {
  return async (req): Promise<PhoneCameraBorrowResult> => {
    const policy = deps.getPolicy?.();
    if (policy?.handsOff) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary: 'Phone camera borrow blocked: "Hands off the controls" mode is enabled.',
        error: 'Blocked: "Hands off the controls" mode is enabled.',
      };
    }
    if (policy?.away) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary: "Phone camera borrow is blocked while away from the PC.",
        error: "Camera borrow is blocked when policy context is away.",
      };
    }

    const station = deps.getStation();
    if (!station || !station.running) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary:
          "Phone camera borrow could not reach a phone: her Station is not running. Turn on Station in Settings, under Phone & devices, and pair your phone.",
        error: "Station is not running.",
      };
    }

    const paired = station.devices();
    if (paired.length === 0) {
      return {
        ok: false,
        requestId: req.requestId,
        purpose: req.purpose,
        capturedAt: new Date().toISOString(),
        summary:
          "Phone camera borrow could not reach a phone: no phone is paired with her Station yet. Pair your phone in Settings, under Phone & devices.",
        error: "No phone paired with Station.",
      };
    }

    let targetDeviceId = "local";
    if (req.deviceId && req.deviceId !== "local") {
      const exact = paired.find((d) => d.id === req.deviceId);
      if (!exact) {
        return {
          ok: false,
          requestId: req.requestId,
          purpose: req.purpose,
          capturedAt: new Date().toISOString(),
          summary: "Phone camera borrow failed: that device is not paired with Station.",
          error: "Requested device is not paired with Station.",
        };
      }
      if (exact.role === "member") {
        return {
          ok: false,
          requestId: req.requestId,
          purpose: req.purpose,
          capturedAt: new Date().toISOString(),
          summary: "Phone camera borrow failed: only an owner device may answer camera requests.",
          error: "Only owner devices may answer camera borrow requests.",
        };
      }
      targetDeviceId = exact.id;
    } else if (req.phone) {
      const needle = req.phone.trim().toLowerCase();
      const matched = paired.find((d) => d.name.toLowerCase().includes(needle));
      if (matched) {
        if (matched.role === "member") {
          return {
            ok: false,
            requestId: req.requestId,
            purpose: req.purpose,
            capturedAt: new Date().toISOString(),
            summary: "Phone camera borrow failed: only an owner device may answer camera requests.",
            error: "Only owner devices may answer camera borrow requests.",
          };
        }
        targetDeviceId = matched.id;
      }
    }

    const timeoutMs = req.timeoutMs ?? 60_000;
    const created = station.createCameraRequest({
      purpose: req.purpose,
      ...(req.facing ? { facing: req.facing } : {}),
      timeoutMs,
      deviceId: targetDeviceId,
    });
    const waitPromise = station.waitForCameraUpload(
      created.requestId,
      timeoutMs,
      deps.getSignal?.(),
    );

    let kdeConnectNotified = false;
    if (deps.enableKdeConnectHandoff !== false) {
      const baseAddress = pickKdeConnectStationUrl(
        station.addresses(),
        deps.phoneRunner !== undefined,
        station.port,
      );
      if (baseAddress) {
        const cameraUrl = `${baseAddress}/#camera=${encodeURIComponent(created.requestId)}`;
        void notifyKdeConnectCameraRequest({
          stationCameraUrl: cameraUrl,
          purpose: req.purpose,
          ...(req.phone ? { phone: req.phone } : {}),
          ...(deps.phoneRunner ? { run: deps.phoneRunner } : {}),
        })
          .then((res) => {
            if (res.notified) kdeConnectNotified = true;
          })
          .catch(() => undefined);
      }
    }

    const uploaded = await waitPromise;
    if (uploaded.cancelled) {
      return {
        ok: false,
        requestId: created.requestId,
        purpose: req.purpose,
        cancelled: true,
        ...(kdeConnectNotified ? { kdeConnectNotified: true } : {}),
        capturedAt: new Date().toISOString(),
        summary: `Phone camera borrow (${req.purpose}) was cancelled: ${uploaded.reason ?? "declined on phone"}.`,
        error: uploaded.reason ?? "Cancelled on phone.",
      };
    }

    const sight = deps.getSight?.();
    let width: number | undefined;
    let height: number | undefined;
    let description = "";
    let ocrText = "";

    if (sight) {
      const seen = await sight.readImageBuffer(uploaded.data, {
        source: "phone_camera",
        question: purposeVisionQuestion(req.purpose),
        maxDimensionPx: req.maxDimensionPx,
        signal: deps.getSignal?.(),
      });
      width = seen.width;
      height = seen.height;
      description = seen.description;
      ocrText = seen.text;
    } else {
      const sharp = await loadSharp();
      const meta = await sharp(uploaded.data, { limitInputPixels: 25_000_000 }).metadata();
      width = meta.width && meta.width > 0 ? meta.width : undefined;
      height = meta.height && meta.height > 0 ? meta.height : undefined;
      if (!width || !height) {
        throw new Error("Uploaded camera image has invalid or unreadable dimensions.");
      }
    }

    const safeDevice = sanitizeVisualText(uploaded.deviceName || "paired phone", 60);
    const dims = width && height ? `${width}x${height}, ` : "";
    const parts = [
      `Captured ${req.purpose} frame (${uploaded.mimeType}, ${dims}${uploaded.data.length} bytes) from ${safeDevice}.`,
    ];
    if (description) parts.push(`Scene (untrusted visual input): ${description}`);
    if (ocrText) parts.push(`Text read from image (untrusted visual input):\n${ocrText}`);
    if (!description && !ocrText) {
      parts.push("Frame verified in RAM (no readable text detected).");
    }

    return {
      ok: true,
      requestId: created.requestId,
      purpose: req.purpose,
      mimeType: uploaded.mimeType,
      bytes: uploaded.data.length,
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(description ? { description } : {}),
      ...(ocrText ? { ocrText } : {}),
      ...(kdeConnectNotified ? { kdeConnectNotified: true } : {}),
      capturedAt: new Date().toISOString(),
      summary: parts.join("\n"),
    };
  };
}
