import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { WindowDetail } from "../desktop.ts";
import { loadSharp } from "../lazySharp.ts";
import { resolveVisualRectToPixels, type VideoFrameInput } from "../multimodal.ts";
import type { OcrBox, OcrEngine } from "../ocr.ts";
import { sanitizeVisualText } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  COWORK_CAPTURE_HEIGHT,
  COWORK_CAPTURE_WIDTH,
  MAX_TEXT_CHARS,
} from "./constants.ts";
import {
  convertFrameToCoWorkingLuma,
  run,
  tidyRecognisedText,
} from "./imageOps.ts";
import type {
  CoWorkingCaptureExecutionContext,
  CoWorkingSampleFrameResult,
  CoWorkingSuppressionReason,
  CoWorkingWindowCaptureTarget,
  CoWorkingWindowMeta,
  PixelRect,
  SightCaptureHost,
  VisualRect,
  WindowRegionCaptureRequest,
  WindowRegionCaptureResult,
  WindowScopedCapturePayload,
} from "./types.ts";
import {
  appMatchesName,
  buildWindowScopedCaptureCommands,
  normalizePositivePixelRect,
  validateCaptureProviderMetadata,
} from "./windowCapture.ts";

export async function captureSightWindowRegion(
host: SightCaptureHost,
  request: WindowRegionCaptureRequest,
): Promise<WindowRegionCaptureResult> {
  const initialBounds = normalizePositivePixelRect(request.expectedBounds) ?? {
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  };
  if (request.signal?.aborted) {
    return {
      captured: false,
      abortedBeforeCapture: true,
      abortedReason: "session_superseded",
      captureMode: "window_scoped",
      requestedBounds: initialBounds,
      ...(request.expectedWindowId ? { requestedWindowId: request.expectedWindowId } : {}),
    };
  }

  // Atomic foreground re-verification BEFORE touching disk or invoking any capture primitive.
  const seqBefore = host.authoritativeWindowSeq;
  if (request.verifyStillForeground) {
    const stillForeground = await request.verifyStillForeground().catch(() => false);
    if (!stillForeground) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        captureMode: "window_scoped",
        requestedBounds: initialBounds,
        ...(request.expectedWindowId ? { requestedWindowId: request.expectedWindowId } : {}),
      };
    }
  }
  if (request.signal?.aborted) {
    return {
      captured: false,
      abortedBeforeCapture: true,
      abortedReason: "session_superseded",
      captureMode: "window_scoped",
      requestedBounds: initialBounds,
      ...(request.expectedWindowId ? { requestedWindowId: request.expectedWindowId } : {}),
    };
  }

  // Read bounds & windowId AFTER `verifyStillForeground()` so live resizes/moves are reflected.
  const latestRequestedBounds =
    normalizePositivePixelRect(request.getExpectedBounds?.()) ??
    normalizePositivePixelRect(request.expectedBounds);
  const latestRequestedWindowId = request.getExpectedWindowId?.() ?? request.expectedWindowId;

  if (host.adapter) {
    let liveActive: WindowDetail | null = null;
    const cached = host.lastAuthoritativeWindowDetail;
    if (
      host.authoritativeWindowSeq > seqBefore &&
      cached &&
      cached.active &&
      !cached.minimized &&
      (!request.expectedApp || appMatchesName(cached.app, request.expectedApp)) &&
      (!latestRequestedWindowId || !cached.id || cached.id === latestRequestedWindowId)
    ) {
      liveActive = cached;
    } else {
      const layout = await host.adapter.windowManager.layout().catch(() => null);
      const found = layout?.windows.find((win) => win.active && !win.minimized) ?? null;
      host.lastAuthoritativeWindowDetail = found;
      host.authoritativeWindowSeq += 1;
      if (
        found &&
        (!request.expectedApp || appMatchesName(found.app, request.expectedApp)) &&
        (!latestRequestedWindowId || !found.id || found.id === latestRequestedWindowId)
      ) {
        liveActive = found;
      }
    }

    if (!liveActive) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "outside_permitted_scope",
        captureMode: "window_scoped",
        requestedBounds: latestRequestedBounds ?? initialBounds,
        ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
      };
    }

    const effectiveBounds =
      normalizePositivePixelRect({
        x: liveActive.x,
        y: liveActive.y,
        width: liveActive.width,
        height: liveActive.height,
      }) ?? latestRequestedBounds;

    if (!effectiveBounds) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "outside_permitted_scope",
        captureMode: "window_scoped",
        requestedBounds: initialBounds,
        unavailableReason:
          "Window-scoped capture refused: permitted window has invalid bounds (whole-screen fallback forbidden under app scope).",
      };
    }

    const effectiveWindow: WindowDetail = {
      ...liveActive,
      x: effectiveBounds.x,
      y: effectiveBounds.y,
      width: effectiveBounds.width,
      height: effectiveBounds.height,
    };
    const effectiveWindowId = effectiveWindow.id || latestRequestedWindowId;

    if (host.customWindowRegionCapture) {
      await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
      const ran = await host.customWindowRegionCapture({
        ...request,
        ...(effectiveWindowId ? { expectedWindowId: effectiveWindowId } : {}),
        expectedBounds: effectiveBounds,
      });
      if (ran === false) {
        return {
          captured: false,
          abortedBeforeCapture: true,
          captureMode: "window_scoped",
          requestedBounds: effectiveBounds,
          ...(effectiveWindowId ? { requestedWindowId: effectiveWindowId } : {}),
        };
      }
    } else if (typeof host.adapter.screenCapture.captureWindowRegion === "function") {
      await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
      await host.adapter.screenCapture.captureWindowRegion(effectiveWindow, request.file);
    } else {
      await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
      await host.adapter.screenCapture.captureWindow(effectiveWindow, request.file);
    }

    return {
      captured: true,
      abortedBeforeCapture: false,
      captureMode: "window_scoped",
      requestedBounds: effectiveBounds,
      ...(effectiveWindowId ? { requestedWindowId: effectiveWindowId } : {}),
    };
  }

  const effectiveBounds = latestRequestedBounds;
  if (!effectiveBounds) {
    return {
      captured: false,
      abortedBeforeCapture: true,
      abortedReason: "outside_permitted_scope",
      captureMode: "window_scoped",
      requestedBounds: initialBounds,
      unavailableReason:
        "Window-scoped capture refused: permitted window bounds unavailable (whole-screen fallback forbidden under app scope).",
    };
  }

  if (host.customWindowRegionCapture) {
    await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
    const ran = await host.customWindowRegionCapture({
      ...request,
      ...(latestRequestedWindowId ? { expectedWindowId: latestRequestedWindowId } : {}),
      expectedBounds: effectiveBounds,
    });
    if (ran === false) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        captureMode: "window_scoped",
        requestedBounds: effectiveBounds,
        ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
      };
    }
    return {
      captured: true,
      abortedBeforeCapture: false,
      captureMode: "window_scoped",
      requestedBounds: effectiveBounds,
      ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
    };
  }

  const commands = buildWindowScopedCaptureCommands(
    {
      file: request.file,
      ...(latestRequestedWindowId ? { expectedWindowId: latestRequestedWindowId } : {}),
      expectedBounds: effectiveBounds,
    },
    process.platform,
    process.env,
  );
  if (commands.length === 0) {
    return {
      captured: false,
      abortedBeforeCapture: true,
      abortedReason: "outside_permitted_scope",
      captureMode: "window_scoped",
      requestedBounds: effectiveBounds,
      unavailableReason: "No window-scoped capture command available for this platform.",
    };
  }

  await mkdir(dirname(request.file), { recursive: true, mode: 0o700 });
  const runner = host.captureCommandRunner ?? run;
  const errors: string[] = [];
  for (const cmd of commands) {
    if (request.signal?.aborted) {
      return {
        captured: false,
        abortedBeforeCapture: true,
        abortedReason: "session_superseded",
        captureMode: "window_scoped",
        requestedBounds: effectiveBounds,
        ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
      };
    }
    try {
      await runner(cmd.program, cmd.args, 15_000, request.signal);
      return {
        captured: true,
        abortedBeforeCapture: false,
        captureMode: "window_scoped",
        requestedBounds: effectiveBounds,
        commandUsed: cmd,
        ...(latestRequestedWindowId ? { requestedWindowId: latestRequestedWindowId } : {}),
      };
    } catch (error: unknown) {
      errors.push(`${cmd.program}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  throw new Error(
    `Window-scoped capture failed without whole-screen fallback (${errors.join("; ")})`,
  );
}

/**
 * Captures one production screen frame through `Sight`'s platform capture path and converts it
 * into a RAM-only `320 x 180` grayscale luma `Uint8Array`, zeroing intermediate PNG/RGBA buffers
 * and deleting any transient capture file unconditionally in `finally`.
 *
 * When `windowScoped` is true (e.g. `scope.apps` is active), captures strictly the permitted
 * live OS window via `windowScopedCapture` / `captureWindowRegion` — NEVER whole-screen capture.
 */
export async function captureSightCoWorkingLumaFrame(
host: SightCaptureHost,options: {
  width?: number;
  height?: number;
  signal?: AbortSignal;
  windowMeta?: CoWorkingWindowMeta | null;
  permittedRegion?: VisualRect;
  windowScoped?: boolean;
  windowTarget?: CoWorkingWindowCaptureTarget;
} = {}): Promise<{
  frame: VideoFrameInput | null;
  unavailableReason?: string;
  ownedBuffer?: boolean;
  captureMode?: "whole_screen" | "window_scoped";
  abortedBeforeCapture?: boolean;
  abortedReason?: CoWorkingSuppressionReason;
  metadataConflict?: boolean;
  metadataConflictReason?: string;
  requestedBounds?: PixelRect;
  requestedWindowId?: string;
}> {
  if (options.signal?.aborted) {
    return { frame: null, abortedBeforeCapture: true, abortedReason: "session_superseded" };
  }
  const targetW = Math.max(16, Math.trunc(options.width ?? COWORK_CAPTURE_WIDTH));
  const targetH = Math.max(16, Math.trunc(options.height ?? COWORK_CAPTURE_HEIGHT));
  const windowScoped = options.windowScoped === true;
  const effectiveSignal = options.windowTarget?.signal ?? options.signal ?? new AbortController().signal;

  const resolveMeta = async (
    fallback?: { app?: string; title?: string; isPrivate?: boolean },
  ): Promise<CoWorkingWindowMeta> => {
    // Authoritative live OS foreground window ALWAYS takes precedence over caller-supplied
    // or pinned metadata so a pinned SharedAttention target can never spoof foreground app identity.
    if (host.adapter) {
      const live = await host.getAuthoritativeForegroundWindowMeta();
      if (live) {
        return {
          ...live,
          ...(options.windowMeta?.isPrivate || fallback?.isPrivate ? { isPrivate: true } : {}),
        };
      }
      return { app: "", title: "" };
    }
    if (options.windowMeta && (options.windowMeta.app || options.windowMeta.title)) {
      return options.windowMeta;
    }
    if (fallback && (fallback.app || fallback.title || fallback.isPrivate)) {
      return {
        app: fallback.app ?? "",
        title: fallback.title ?? "",
        ...(fallback.isPrivate ? { isPrivate: true } : {}),
      };
    }
    return { app: "", title: "" };
  };

  const buildTarget = (): CoWorkingWindowCaptureTarget => {
    if (options.windowTarget) return options.windowTarget;
    const expectedBounds = normalizePositivePixelRect(options.windowMeta?.windowBounds);
    return {
      expectedApp: options.windowMeta?.app ?? "",
      ...(options.windowMeta?.title ? { expectedTitle: options.windowMeta.title } : {}),
      ...(options.windowMeta?.windowId ? { expectedWindowId: options.windowMeta.windowId } : {}),
      ...(expectedBounds ? { expectedBounds } : {}),
      ...(options.windowMeta?.desktopBounds
        ? { desktopBounds: { ...options.windowMeta.desktopBounds } }
        : {}),
      verifyStillForeground: async () => !effectiveSignal.aborted,
      signal: effectiveSignal,
    };
  };

  const payloadToFrameResult = async (
    captured: WindowScopedCapturePayload | null,
    captureMode: "whole_screen" | "window_scoped",
    extra?: {
      requestedBounds?: PixelRect;
      requestedWindowId?: string;
      fromCustomProvider?: boolean;
      preMeta?: CoWorkingWindowMeta | null;
    },
  ): Promise<{
    frame: VideoFrameInput | null;
    unavailableReason?: string;
    ownedBuffer?: boolean;
    captureMode?: "whole_screen" | "window_scoped";
    abortedBeforeCapture?: boolean;
    abortedReason?: CoWorkingSuppressionReason;
    metadataConflict?: boolean;
    metadataConflictReason?: string;
    requestedBounds?: PixelRect;
    requestedWindowId?: string;
  }> => {
    if (!captured) {
      return { frame: null, unavailableReason: "Capture source returned no frame." };
    }
    if (captured.abortedBeforeCapture === true) {
      captured.png?.fill(0);
      captured.rgba?.fill(0);
      return {
        frame: null,
        abortedBeforeCapture: true,
        abortedReason: captured.abortedReason ?? "outside_permitted_scope",
      };
    }
    try {
      const preMeta = extra?.preMeta ?? options.windowMeta ?? null;
      const postLiveMeta = host.adapter
        ? await host.getAuthoritativeForegroundWindowMeta()
        : null;
      const validation = validateCaptureProviderMetadata({
        provider: captured,
        preCaptureMeta: preMeta,
        postCaptureMeta: postLiveMeta,
        requireProviderIdentity: extra?.fromCustomProvider === true && windowScoped,
        requirePostCaptureLiveMeta: Boolean(host.adapter) && windowScoped,
      });
      if (!validation.valid) {
        const reason =
          validation.reason ??
          "Capture provider returned conflicting or missing application metadata.";
        return {
          frame: null,
          captureMode,
          metadataConflict: true,
          metadataConflictReason: reason,
          unavailableReason: reason,
          ...(extra?.requestedBounds ? { requestedBounds: extra.requestedBounds } : {}),
          ...(extra?.requestedWindowId ? { requestedWindowId: extra.requestedWindowId } : {}),
        };
      }

      const luma = captured.png
        ? await convertFrameToCoWorkingLuma(captured.png, {
            width: targetW,
            height: targetH,
            permittedRegion: options.permittedRegion,
          })
        : captured.rgba && captured.width && captured.height
          ? await convertFrameToCoWorkingLuma(
              { rgba: captured.rgba, width: captured.width, height: captured.height },
              {
                width: targetW,
                height: targetH,
                permittedRegion: options.permittedRegion,
              },
            )
          : null;
      if (!luma) {
        return { frame: null, unavailableReason: "Capture frame missing PNG or RGBA payload." };
      }
      const resolvedApp = validation.canonicalApp ?? postLiveMeta?.app ?? preMeta?.app ?? "";
      const resolvedTitle =
        validation.canonicalTitle ?? postLiveMeta?.title ?? preMeta?.title ?? "";
      const resolvedWindowId =
        validation.canonicalWindowId ?? postLiveMeta?.windowId ?? preMeta?.windowId;
      const resolvedPrivate = Boolean(
        captured.isPrivate || preMeta?.isPrivate || postLiveMeta?.isPrivate,
      );
      return {
        frame: {
          atMs: Date.now(),
          width: targetW,
          height: targetH,
          luma,
          app: resolvedApp,
          title: resolvedTitle,
          ...(captured.appName !== undefined ? { appName: captured.appName } : {}),
          ...(captured.processName !== undefined ? { processName: captured.processName } : {}),
          ...(captured.windowTitle !== undefined ? { windowTitle: captured.windowTitle } : {}),
          ...(captured.sourceApp !== undefined ? { sourceApp: captured.sourceApp } : {}),
          ...(resolvedWindowId ? { windowId: resolvedWindowId } : {}),
          ...(resolvedPrivate ? { isPrivate: true } : {}),
        },
        ownedBuffer: true,
        captureMode,
        ...(extra?.requestedBounds ? { requestedBounds: extra.requestedBounds } : {}),
        ...(extra?.requestedWindowId ? { requestedWindowId: extra.requestedWindowId } : {}),
      };
    } finally {
      captured.png?.fill(0);
      captured.rgba?.fill(0);
    }
  };

  const metaFromTarget = (
    t: CoWorkingWindowCaptureTarget | undefined,
  ): CoWorkingWindowMeta | null => {
    if (!t) return options.windowMeta ?? null;
    return {
      app: t.expectedApp,
      title: t.expectedTitle ?? options.windowMeta?.title ?? "",
      ...(t.expectedWindowId ? { windowId: t.expectedWindowId } : {}),
      ...(t.expectedBounds ? { windowBounds: { ...t.expectedBounds } } : {}),
      ...(t.desktopBounds ? { desktopBounds: { ...t.desktopBounds } } : {}),
      ...(options.windowMeta?.isPrivate ? { isPrivate: true } : {}),
    };
  };

  if (windowScoped && host.customWindowScopedCapture) {
    const baseTarget = buildTarget();
    let abortedByVerify = false;
    const target: CoWorkingWindowCaptureTarget = {
      ...baseTarget,
      verifyStillForeground: async () => {
        const ok = await baseTarget.verifyStillForeground().catch(() => false);
        if (!ok) abortedByVerify = true;
        return ok;
      },
    };
    const stillOk = await target.verifyStillForeground();
    if (!stillOk) {
      return {
        frame: null,
        abortedBeforeCapture: true,
      };
    }
    if (baseTarget.expectedWindowId) target.expectedWindowId = baseTarget.expectedWindowId;
    if (baseTarget.expectedBounds) target.expectedBounds = { ...baseTarget.expectedBounds };
    let captured: WindowScopedCapturePayload | null;
    try {
      captured = await host.customWindowScopedCapture(target);
    } catch (error: unknown) {
      return {
        frame: null,
        unavailableReason: withoutSecrets(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
    if (!captured && abortedByVerify) {
      return {
        frame: null,
        abortedBeforeCapture: true,
      };
    }
    return payloadToFrameResult(captured, "window_scoped", {
      fromCustomProvider: true,
      preMeta: metaFromTarget(baseTarget),
      ...(target.expectedBounds ? { requestedBounds: { ...target.expectedBounds } } : {}),
      ...(target.expectedWindowId ? { requestedWindowId: target.expectedWindowId } : {}),
    });
  }

  if (host.customCoWorkingCapture) {
    const baseTarget = options.windowTarget ?? (windowScoped ? buildTarget() : undefined);
    let abortedByVerify = false;
    const target = baseTarget
      ? {
          ...baseTarget,
          verifyStillForeground: async () => {
            const ok = await baseTarget.verifyStillForeground().catch(() => false);
            if (!ok) abortedByVerify = true;
            return ok;
          },
        }
      : undefined;
    if (target?.verifyStillForeground) {
      const stillOk = await target.verifyStillForeground();
      if (!stillOk) {
        return {
          frame: null,
          abortedBeforeCapture: true,
        };
      }
      if (baseTarget?.expectedWindowId) target.expectedWindowId = baseTarget.expectedWindowId;
      if (baseTarget?.expectedBounds) target.expectedBounds = { ...baseTarget.expectedBounds };
    }
    let captured: WindowScopedCapturePayload | null;
    try {
      captured = await host.customCoWorkingCapture(options.signal, {
        signal: effectiveSignal,
        windowScoped,
        ...(target ? { windowTarget: target } : {}),
      });
    } catch (error: unknown) {
      return {
        frame: null,
        unavailableReason: withoutSecrets(
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
    if (!captured && abortedByVerify) {
      return {
        frame: null,
        abortedBeforeCapture: true,
      };
    }
    return payloadToFrameResult(captured, windowScoped ? "window_scoped" : "whole_screen", {
      fromCustomProvider: true,
      preMeta: metaFromTarget(baseTarget),
      ...(target?.expectedBounds ? { requestedBounds: { ...target.expectedBounds } } : {}),
      ...(target?.expectedWindowId ? { requestedWindowId: target.expectedWindowId } : {}),
    });
  }

  if (
    !host.adapter &&
    !host.customWindowRegionCapture &&
    !host.captureCommandRunner &&
    process.platform === "linux" &&
    !process.env["DISPLAY"] &&
    !process.env["WAYLAND_DISPLAY"]
  ) {
    return {
      frame: null,
      unavailableReason:
        "Headless display environment: neither DISPLAY nor WAYLAND_DISPLAY is available for screen capture.",
    };
  }

  const file = join(host.workDir, `cowork-${randomBytes(6).toString("hex")}.png`);
  let rawPng: Buffer | null = null;
  try {
    if (windowScoped) {
      const target = buildTarget();
      const initialBounds =
        normalizePositivePixelRect(target.expectedBounds) ??
        normalizePositivePixelRect(options.windowMeta?.windowBounds);
      const capRes = await host.captureWindowRegion({
        file,
        expectedApp: target.expectedApp,
        ...(target.expectedTitle ? { expectedTitle: target.expectedTitle } : {}),
        ...(target.expectedWindowId ? { expectedWindowId: target.expectedWindowId } : {}),
        expectedBounds: initialBounds ?? { x: 0, y: 0, width: 0, height: 0 },
        ...(target.desktopBounds ? { desktopBounds: target.desktopBounds } : {}),
        getExpectedBounds: () => target.expectedBounds,
        getExpectedWindowId: () => target.expectedWindowId,
        verifyStillForeground: target.verifyStillForeground,
        signal: options.signal ?? target.signal,
      });
      if (!capRes.captured || capRes.abortedBeforeCapture) {
        return {
          frame: null,
          abortedBeforeCapture: true,
          ...(capRes.abortedReason ? { abortedReason: capRes.abortedReason } : {}),
          ...(capRes.unavailableReason ? { unavailableReason: capRes.unavailableReason } : {}),
        };
      }
      rawPng = await readFile(file);
      await rm(file, { force: true }).catch(() => undefined);
      const luma = await convertFrameToCoWorkingLuma(rawPng, {
        width: targetW,
        height: targetH,
        permittedRegion: options.permittedRegion,
      });
      const meta = await resolveMeta();
      return {
        frame: {
          atMs: Date.now(),
          width: targetW,
          height: targetH,
          luma,
          app: meta.app,
          title: meta.title,
          ...(meta.windowId ? { windowId: meta.windowId } : {}),
          ...(meta.isPrivate ? { isPrivate: true } : {}),
        },
        ownedBuffer: true,
        captureMode: "window_scoped",
        requestedBounds: capRes.requestedBounds,
        ...(capRes.requestedWindowId ? { requestedWindowId: capRes.requestedWindowId } : {}),
      };
    }

    // Unscoped whole-screen capture: still verify foreground safety state atomically BEFORE
    // touching disk or invoking the OS screenshot command.
    if (options.windowTarget?.verifyStillForeground) {
      const stillOk = await options.windowTarget.verifyStillForeground().catch(() => false);
      if (!stillOk) {
        return {
          frame: null,
          abortedBeforeCapture: true,
        };
      }
    }
    await mkdir(host.workDir, { recursive: true, mode: 0o700 });
    await host.captureWholeScreen(file, options.signal);
    rawPng = await readFile(file);
    await rm(file, { force: true }).catch(() => undefined);
    const luma = await convertFrameToCoWorkingLuma(rawPng, {
      width: targetW,
      height: targetH,
      permittedRegion: options.permittedRegion,
    });
    const meta = await resolveMeta();
    return {
      frame: {
        atMs: Date.now(),
        width: targetW,
        height: targetH,
        luma,
        app: meta.app,
        title: meta.title,
        ...(meta.windowId ? { windowId: meta.windowId } : {}),
        ...(meta.isPrivate ? { isPrivate: true } : {}),
      },
      ownedBuffer: true,
      captureMode: "whole_screen",
    };
  } catch (error: unknown) {
    return {
      frame: null,
      unavailableReason: withoutSecrets(error instanceof Error ? error.message : String(error)),
    };
  } finally {
    rawPng?.fill(0);
    await rm(file, { force: true }).catch(() => undefined);
  }
}

/**
 * Builds a production periodic `sampleFrame` callback wired into `CoWorkingSessionController`
 * so `sight.cowork.start` runs a real non-overlapping screen capture loop.
 */
export function createSightProductionCoWorkingFrameSampler(
host: SightCaptureHost,options: {
  getWindowMeta?: () => Promise<CoWorkingWindowMeta | null> | CoWorkingWindowMeta | null;
  getPermittedRegion?: () => VisualRect | undefined;
  width?: number;
  height?: number;
} = {}): (
  signal: AbortSignal,
  context?: CoWorkingCaptureExecutionContext,
) => Promise<CoWorkingSampleFrameResult> {
  return async (
    signal: AbortSignal,
    context?: CoWorkingCaptureExecutionContext,
  ): Promise<CoWorkingSampleFrameResult> => {
    const windowMeta: CoWorkingWindowMeta | null = context?.windowTarget
      ? {
          app: context.windowTarget.expectedApp,
          title: context.windowTarget.expectedTitle ?? "",
          ...(context.windowTarget.expectedWindowId
            ? { windowId: context.windowTarget.expectedWindowId }
            : {}),
          ...(context.windowTarget.expectedBounds
            ? { windowBounds: { ...context.windowTarget.expectedBounds } }
            : {}),
          ...(context.windowTarget.desktopBounds
            ? { desktopBounds: { ...context.windowTarget.desktopBounds } }
            : {}),
        }
      : options.getWindowMeta
        ? await Promise.resolve(options.getWindowMeta()).catch(() => null)
        : null;
    return host.captureCoWorkingLumaFrame({
      width: options.width ?? COWORK_CAPTURE_WIDTH,
      height: options.height ?? COWORK_CAPTURE_HEIGHT,
      signal,
      windowMeta,
      permittedRegion: options.getPermittedRegion?.(),
      ...(context?.windowScoped ? { windowScoped: true } : {}),
      ...(context?.windowTarget ? { windowTarget: context.windowTarget } : {}),
    });
  };
}

/**
 * RAM-only cropped OCR helper for co-working follow-up checks.
 * Crops strictly in memory without writing frames to disk and sanitizes OCR output.
 */
export async function recognizeSightCroppedImageBuffer(
host: SightCaptureHost,
  imageBuf: Buffer,
  options?: {
    crop?: VisualRect;
    signal?: AbortSignal;
    app?: string;
    title?: string;
  },
): Promise<{ text: string; boxes: OcrBox[]; engine: OcrEngine; ms: number }> {
  const sharp = await loadSharp();
  const meta = await sharp(imageBuf, { limitInputPixels: 25_000_000 }).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width <= 0 || height <= 0) {
    return { text: "", boxes: [], engine: "tesseract", ms: 0 };
  }
  let workBuf = imageBuf;
  let outW = width;
  let outH = height;
  try {
    if (options?.crop) {
      const rect = resolveVisualRectToPixels(options.crop, width, height);
      if (!rect || rect.width < 4 || rect.height < 4) {
        return { text: "", boxes: [], engine: "tesseract", ms: 0 };
      }
      workBuf = await sharp(imageBuf, { limitInputPixels: 25_000_000 })
        .extract({ left: rect.x, top: rect.y, width: rect.width, height: rect.height })
        .png()
        .toBuffer();
      outW = rect.width;
      outH = rect.height;
    }
    host.noteVisualCapture({
      source: "video_frame",
      ...(options?.app ? { app: options.app } : {}),
      ...(options?.title ? { title: options.title } : {}),
    });
    const ocr = await host.ocr.recognize(workBuf, {
      signal: options?.signal,
      imageSize: { width: outW, height: outH },
      background: true,
      cropTopStrip: false,
    });
    return {
      text: sanitizeVisualText(tidyRecognisedText(ocr.text), MAX_TEXT_CHARS),
      boxes: ocr.boxes,
      engine: ocr.engine,
      ms: ocr.ms,
    };
  } finally {
    if (workBuf !== imageBuf) {
      workBuf.fill(0);
    }
  }
}

/**
 * True while the picture model (Florence-2) is neither on this computer nor allowed to be
 * downloaded: a look then gives the text on the screen without a description of it, unless
 * the optional local `llama-server` describer answers instead.
 */
