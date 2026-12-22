import { type VideoFrameInput } from "../multimodal.ts";
import { ESTIMATED_OCR_RAM_BYTES } from "../ocr.ts";
import { sanitizeVisualText } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { MAX_TEXT_CHARS } from "./constants.ts";
import {
  appMatchesName,
  collectProviderAppFields,
  validateCaptureProviderMetadata,
} from "./windowCapture.ts";
import type {
  Control,
  CoWorkingCaptureExecutionContext,
  CoWorkingEvalHost,
  CoWorkingObservation,
  CoWorkingObservationKind,
  CoWorkingSampleOutcome,
  CoWorkingSuppressionReason,
  CoWorkingWindowCaptureTarget,
  CoWorkingWindowMeta,
} from "./types.ts";

export async function checkCoworkGate(
host: CoWorkingEvalHost,
  frameMeta: CoWorkingWindowMeta | null,
  isPostAsync = false,
  requireAuthoritativeScopeMeta = false,
): Promise<
  | { allowed: true; liveMeta: CoWorkingWindowMeta | null }
  | { allowed: false; reason: CoWorkingSuppressionReason; liveMeta?: CoWorkingWindowMeta | null }
> {
  if (host.isHandsOff()) {
    host.clearRamBuffers();
    host.capturesSuppressedByPrivacy += 1;
    if (isPostAsync) host.lateResultsDiscarded += 1;
    return { allowed: false, reason: "hands_off" };
  }
  if (host.isLocked()) {
    host.clearRamBuffers();
    host.capturesSuppressedByPrivacy += 1;
    if (isPostAsync) host.lateResultsDiscarded += 1;
    return { allowed: false, reason: "vault_locked" };
  }
  const frameAppNames = frameMeta ? collectProviderAppFields(frameMeta).map((e) => e.value) : undefined;
  if (host.isProtectedGame(frameMeta?.app, frameAppNames)) {
    host.surfaceCaptureSuspendedForGame = true;
    host.clearRamBuffers();
    host.capturesSuppressedByGameMode += 1;
    if (isPostAsync) host.lateResultsDiscarded += 1;
    return { allowed: false, reason: "protected_game_mode" };
  }
  host.surfaceCaptureSuspendedForGame = false;

  if (frameMeta && host.isWindowPrivate(frameMeta)) {
    host.clearRamBuffers();
    host.capturesSuppressedByPrivacy += 1;
    if (isPostAsync) host.lateResultsDiscarded += 1;
    return { allowed: false, reason: "private_window" };
  }

  const explicitScope = host.hasExplicitWindowScope();
  const liveMeta = host.getActiveWindowMetaCb
    ? await Promise.resolve(host.getActiveWindowMetaCb()).catch(() => null)
    : null;

  if (liveMeta) {
    if (host.isProtectedGame(liveMeta.app)) {
      host.surfaceCaptureSuspendedForGame = true;
      host.clearRamBuffers();
      host.capturesSuppressedByGameMode += 1;
      if (isPostAsync) host.lateResultsDiscarded += 1;
      return { allowed: false, reason: "protected_game_mode", liveMeta };
    }
    if (host.isWindowPrivate(liveMeta)) {
      host.clearRamBuffers();
      host.capturesSuppressedByPrivacy += 1;
      if (isPostAsync) host.lateResultsDiscarded += 1;
      return { allowed: false, reason: "private_window", liveMeta };
    }
    if (host.isOwnApp(liveMeta.app) && ((!isPostAsync && !frameMeta) || requireAuthoritativeScopeMeta)) {
      host.excludedOverlayHits += 1;
      if (isPostAsync) {
        host.clearRamBuffers();
        host.lateResultsDiscarded += 1;
      }
      return { allowed: false, reason: "excluded_overlay", liveMeta };
    }
    if (
      explicitScope &&
      (!host.hasKnownWindowIdentityForScope(liveMeta) || !host.isWindowInPermittedScope(liveMeta))
    ) {
      if (isPostAsync || (frameMeta !== null && requireAuthoritativeScopeMeta)) {
        host.clearRamBuffers();
        host.lateResultsDiscarded += 1;
      }
      host.capturesSuppressedByScope += 1;
      return { allowed: false, reason: "outside_permitted_scope", liveMeta };
    }
  } else if (explicitScope && (!frameMeta || requireAuthoritativeScopeMeta)) {
    // Fail closed when app/title capture scope is restricted and live foreground app identity
    // is unknown — zero frames captured, zero buffers allocated!
    if (isPostAsync || frameMeta !== null) {
      host.clearRamBuffers();
      host.lateResultsDiscarded += 1;
    }
    host.capturesSuppressedByScope += 1;
    return { allowed: false, reason: "outside_permitted_scope", liveMeta: null };
  }

  return { allowed: true, liveMeta };
}

export async function runCoworkSampleOnce(
host: CoWorkingEvalHost,): Promise<CoWorkingSampleOutcome> {
  if (!host.active || !host.videoBuffer) {
    return {
      captured: false,
      changed: false,
      suppressed: true,
      suppressionReason: "session_inactive",
      emitted: false,
    };
  }
  if (host.inFlight) {
    return { captured: false, changed: false, suppressed: false, emitted: false };
  }
  host.inFlight = true;
  const gen = host.sessionGeneration;
  const abort = new AbortController();
  host.activeAborts.add(abort);
  try {
    // GATE 1a (Pre-Capture): enforce Hands-Off, lock, Game Mode, privacy, and strict
    // application-scoped foreground identity BEFORE sampling (fail closed on unknown app!).
    const preGate = await checkCoworkGate(host, null, false, true);
    if (!host.isGenerationLive(gen, abort.signal)) {
      host.clearRamBuffers();
      host.lateResultsDiscarded += 1;
      return {
        captured: false,
        changed: false,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
      };
    }
    if (!preGate.allowed) {
      return {
        captured: false,
        changed: false,
        suppressed: true,
        suppressionReason: preGate.reason,
        emitted: false,
      };
    }
    if (!host.sampleFrameFn) {
      return { captured: false, changed: false, suppressed: false, emitted: false };
    }

    const explicitScope = host.hasExplicitWindowScope();
    let preCaptureAbortReason: CoWorkingSuppressionReason | null = null;
    const expectedApp = preGate.liveMeta?.app ?? "";
    const expectedWindowId = preGate.liveMeta?.windowId;
    const windowTarget: CoWorkingWindowCaptureTarget = {
      expectedApp,
      ...(preGate.liveMeta?.title ? { expectedTitle: preGate.liveMeta.title } : {}),
      ...(expectedWindowId ? { expectedWindowId } : {}),
      ...(preGate.liveMeta?.windowBounds
        ? { expectedBounds: { ...preGate.liveMeta.windowBounds } }
        : {}),
      ...(preGate.liveMeta?.desktopBounds
        ? { desktopBounds: { ...preGate.liveMeta.desktopBounds } }
        : {}),
      verifyStillForeground: () => verifyStillForeground(),
      signal: abort.signal,
    };
    const verifyStillForeground = async (): Promise<boolean> => {
      if (!host.isGenerationLive(gen, abort.signal)) {
        preCaptureAbortReason = "session_superseded";
        return false;
      }
      if (host.isHandsOff()) {
        host.clearRamBuffers();
        preCaptureAbortReason = "hands_off";
        return false;
      }
      if (host.isLocked()) {
        host.clearRamBuffers();
        preCaptureAbortReason = "vault_locked";
        return false;
      }
      if (host.isProtectedGame()) {
        host.surfaceCaptureSuspendedForGame = true;
        host.clearRamBuffers();
        preCaptureAbortReason = "protected_game_mode";
        return false;
      }
      const freshMeta = host.getActiveWindowMetaCb
        ? await Promise.resolve(host.getActiveWindowMetaCb()).catch(() => null)
        : null;
      if (!host.isGenerationLive(gen, abort.signal)) {
        preCaptureAbortReason = "session_superseded";
        return false;
      }
      if (freshMeta) {
        if (host.isProtectedGame(freshMeta.app)) {
          host.surfaceCaptureSuspendedForGame = true;
          host.clearRamBuffers();
          preCaptureAbortReason = "protected_game_mode";
          return false;
        }
        if (host.isWindowPrivate(freshMeta)) {
          host.clearRamBuffers();
          preCaptureAbortReason = "private_window";
          return false;
        }
        if (host.isOwnApp(freshMeta.app)) {
          preCaptureAbortReason = "excluded_overlay";
          return false;
        }
        if (
          explicitScope &&
          (!host.hasKnownWindowIdentityForScope(freshMeta) || !host.isWindowInPermittedScope(freshMeta))
        ) {
          preCaptureAbortReason = "outside_permitted_scope";
          return false;
        }
        if (explicitScope && expectedApp && !appMatchesName(freshMeta.app, expectedApp)) {
          preCaptureAbortReason = "outside_permitted_scope";
          return false;
        }
        if (
          explicitScope &&
          expectedWindowId &&
          freshMeta.windowId &&
          freshMeta.windowId !== expectedWindowId
        ) {
          preCaptureAbortReason = "outside_permitted_scope";
          return false;
        }
        if (freshMeta.windowBounds) {
          windowTarget.expectedBounds = { ...freshMeta.windowBounds };
        }
        if (freshMeta.desktopBounds) {
          windowTarget.desktopBounds = { ...freshMeta.desktopBounds };
        }
        if (freshMeta.windowId) {
          windowTarget.expectedWindowId = freshMeta.windowId;
        }
        return true;
      }
      if (explicitScope) {
        preCaptureAbortReason = "outside_permitted_scope";
        return false;
      }
      return true;
    };
    const captureContext: CoWorkingCaptureExecutionContext = {
      signal: abort.signal,
      windowScoped: explicitScope,
      windowTarget,
    };

    const sampled = await host.sampleFrameFn(abort.signal, captureContext);
    let frame: VideoFrameInput | null = null;
    let ownedBuffer = false;
    if (sampled && "frame" in sampled) {
      if (sampled.metadataConflict === true) {
        sampled.frame?.luma.fill(0);
        if (sampled.captureMode === "window_scoped") {
          host.windowScopedRequests += 1;
        } else if (sampled.captureMode === "whole_screen") {
          host.wholeScreenRequests += 1;
        }
        if (sampled.metadataConflictReason || sampled.unavailableReason) {
          host.captureUnavailableReason = withoutSecrets(
            sampled.metadataConflictReason ?? sampled.unavailableReason ?? "",
          ).slice(0, 240);
        }
        host.rejectedMetadataConflict += 1;
        host.capturesSuppressedByScope += 1;
        host.discardedOutOfScopeCaptures += 1;
        return {
          captured: false,
          changed: false,
          suppressed: true,
          suppressionReason: "metadata_conflict",
          discardedMidFlight: true,
          emitted: false,
        };
      }
      if (sampled.abortedBeforeCapture === true) {
        const reason = sampled.abortedReason ?? preCaptureAbortReason ?? "outside_permitted_scope";
        if (sampled.unavailableReason) {
          host.captureUnavailableReason = withoutSecrets(sampled.unavailableReason).slice(0, 240);
        }
        if (reason === "outside_permitted_scope") {
          host.capturesSuppressedByScope += 1;
        } else if (reason === "metadata_conflict") {
          host.rejectedMetadataConflict += 1;
          host.capturesSuppressedByScope += 1;
        } else if (reason === "protected_game_mode") {
          host.capturesSuppressedByGameMode += 1;
        } else if (reason === "excluded_overlay") {
          host.excludedOverlayHits += 1;
        } else if (
          reason === "private_window" ||
          reason === "hands_off" ||
          reason === "vault_locked"
        ) {
          host.capturesSuppressedByPrivacy += 1;
        }
        return {
          captured: false,
          changed: false,
          suppressed: true,
          suppressionReason: reason,
          emitted: false,
        };
      }
      frame = sampled.frame;
      ownedBuffer = sampled.ownedBuffer === true;
      if (sampled.captureMode === "window_scoped") {
        host.windowScopedRequests += 1;
      } else if (sampled.captureMode === "whole_screen") {
        host.wholeScreenRequests += 1;
      } else if (frame) {
        if (explicitScope) host.windowScopedRequests += 1;
        else host.wholeScreenRequests += 1;
      }
      if (!frame && sampled.unavailableReason) {
        host.captureUnavailableReason = withoutSecrets(sampled.unavailableReason).slice(0, 240);
      }
    } else {
      frame = sampled;
      if (frame) {
        if (explicitScope) host.windowScopedRequests += 1;
        else host.wholeScreenRequests += 1;
      }
    }
    if (!frame) {
      return { captured: false, changed: false, suppressed: false, emitted: false };
    }
    host.captureUnavailableReason = null;
    try {
      if (!host.isGenerationLive(gen, abort.signal)) {
        host.clearRamBuffers();
        host.lateResultsDiscarded += 1;
        return {
          captured: true,
          changed: false,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
        };
      }
      return await evaluateCoworkFrameInternal(host, frame, gen, abort.signal, true, preGate.liveMeta);
    } finally {
      if (ownedBuffer) {
        frame.luma.fill(0);
      }
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.trim()) {
      host.captureUnavailableReason = withoutSecrets(msg).slice(0, 240);
    }
    return { captured: false, changed: false, suppressed: false, emitted: false };
  } finally {
    host.activeAborts.delete(abort);
    host.inFlight = false;
  }
}

export async function evaluateCoworkFrameInternal(
host: CoWorkingEvalHost,
  frame: VideoFrameInput,
  gen: number,
  signal: AbortSignal,
  fromSampler = false,
  preCaptureMeta: CoWorkingWindowMeta | null = null,
): Promise<CoWorkingSampleOutcome> {
  if (!host.active || !host.videoBuffer || !host.sessionId || gen !== host.sessionGeneration) {
    return {
      captured: true,
      changed: false,
      suppressed: true,
      suppressionReason: "session_superseded",
      emitted: false,
    };
  }

  const startedMs = host.nowMs();
  const frameMeta: CoWorkingWindowMeta = {
    app: frame.app,
    title: frame.title,
    ...(frame.appName !== undefined ? { appName: frame.appName } : {}),
    ...(frame.processName !== undefined ? { processName: frame.processName } : {}),
    ...(frame.windowTitle !== undefined ? { windowTitle: frame.windowTitle } : {}),
    ...(frame.sourceApp !== undefined ? { sourceApp: frame.sourceApp } : {}),
    ...(frame.windowId !== undefined ? { windowId: frame.windowId } : {}),
    ...(frame.isPrivate !== undefined ? { isPrivate: frame.isPrivate } : {}),
  };

  // GATE 1b (At-Capture Frame Metadata): reject private windows, Hands-Off, lock, protected games,
  // and mid-capture foreground app switches outside permitted scope BEFORE buffering!
  const atCaptureGate = await checkCoworkGate(host, frameMeta, false, fromSampler);
  if (!host.isGenerationLive(gen, signal)) {
    host.clearRamBuffers();
    host.lateResultsDiscarded += 1;
    return {
      captured: true,
      changed: false,
      suppressed: true,
      suppressionReason: "session_superseded",
      discardedMidFlight: true,
      emitted: false,
    };
  }
  if (!atCaptureGate.allowed) {
    if (
      fromSampler ||
      atCaptureGate.reason === "private_window" ||
      atCaptureGate.reason === "protected_game_mode"
    ) {
      frame.luma.fill(0);
    }
    if (atCaptureGate.reason === "outside_permitted_scope") {
      // Distinguish an honest OS mid-capture switch (where frame metadata matches the post-capture
      // live window) from a conflicting provider frame whose metadata contradicts live foreground!
      const postConflict = validateCaptureProviderMetadata({
        provider: frame,
        postCaptureMeta: atCaptureGate.liveMeta ?? null,
      });
      if (!postConflict.valid && postConflict.conflict) {
        frame.luma.fill(0);
        host.rejectedMetadataConflict += 1;
        if (fromSampler) {
          host.discardedOutOfScopeCaptures += 1;
        }
        if (postConflict.reason) {
          host.captureUnavailableReason = withoutSecrets(postConflict.reason).slice(0, 240);
        }
        return {
          captured: false,
          changed: false,
          suppressed: true,
          suppressionReason: "metadata_conflict",
          ...(fromSampler ? { discardedMidFlight: true } : {}),
          emitted: false,
        };
      }
      if (fromSampler) {
        host.discardedOutOfScopeCaptures += 1;
      }
    }
    return {
      captured: !fromSampler,
      changed: false,
      suppressed: true,
      suppressionReason: atCaptureGate.reason,
      ...(fromSampler && atCaptureGate.reason === "outside_permitted_scope"
        ? { discardedMidFlight: true }
        : {}),
      emitted: false,
    };
  }

  // GATE 1c (Fail-Closed Capture Provider Metadata Validation): verify EVERY application-identity
  // field (`app`, `appName`, `processName`, `sourceApp`, `title`, `windowTitle`, `windowId`) for
  // internal consistency, restricted-scope compliance, and pre/post foreground agreement BEFORE
  // any frame can enter the observation buffer!
  const metaValidation = validateCaptureProviderMetadata({
    provider: frame,
    scope: host.scope,
    preCaptureMeta,
    postCaptureMeta: atCaptureGate.liveMeta,
    requireProviderIdentity: host.hasExplicitWindowScope(),
  });
  if (!metaValidation.valid) {
    frame.luma.fill(0);
    host.capturesSuppressedByScope += 1;
    if (fromSampler) {
      host.discardedOutOfScopeCaptures += 1;
    }
    if (metaValidation.conflict) {
      host.rejectedMetadataConflict += 1;
      if (metaValidation.reason) {
        host.captureUnavailableReason = withoutSecrets(metaValidation.reason).slice(0, 240);
      }
      return {
        captured: false,
        changed: false,
        suppressed: true,
        suppressionReason: "metadata_conflict",
        ...(fromSampler ? { discardedMidFlight: true } : {}),
        emitted: false,
      };
    }
    return {
      captured: !fromSampler,
      changed: false,
      suppressed: true,
      suppressionReason: "outside_permitted_scope",
      emitted: false,
    };
  }

  // Never let Astra's own overlay window trigger self-alerts (check all app-identity fields).
  if (collectProviderAppFields(frame).some((e) => host.isOwnApp(e.value))) {
    host.excludedOverlayHits += 1;
    return {
      captured: !fromSampler,
      changed: false,
      suppressed: true,
      suppressionReason: "excluded_overlay",
      emitted: false,
    };
  }

  // Ignore frames outside the explicitly permitted app/title scope.
  if (!host.isWindowInPermittedScope(frameMeta)) {
    host.capturesSuppressedByScope += 1;
    if (fromSampler) {
      host.discardedOutOfScopeCaptures += 1;
    }
    return {
      captured: !fromSampler,
      changed: false,
      suppressed: true,
      suppressionReason: "outside_permitted_scope",
      emitted: false,
    };
  }

  const buffer = host.videoBuffer;
  if (!buffer) {
    return {
      captured: true,
      changed: false,
      suppressed: true,
      suppressionReason: "session_superseded",
      discardedMidFlight: true,
      emitted: false,
    };
  }
  host.framesEvaluated += 1;
  if (fromSampler) {
    host.framesCaptured += 1;
  }
  const pushed = buffer.pushFrame(frame);
  if (pushed.droppedPrivate) {
    host.capturesSuppressedByPrivacy += 1;
    return {
      captured: true,
      changed: false,
      suppressed: true,
      suppressionReason: "private_window",
      emitted: false,
    };
  }
  if (pushed.tiled?.excludedOverlaySuppressed) {
    host.excludedOverlayHits += 1;
  }
  if (!pushed.changed) {
    return {
      captured: true,
      changed: false,
      suppressed: false,
      emitted: false,
      ...(pushed.tiled ? { tiled: pushed.tiled } : {}),
    };
  }

  host.visualChangesFlagged += 1;
  const tiled = pushed.tiled ?? null;
  const changedRegion = tiled?.changedRegion ?? null;
  const changedRegionNormalized = tiled?.changedRegionNormalized ?? null;

  // Event-first follow-up: prefer OS/accessibility read first, then ResourceGovernor-gated cropped OCR.
  let followUpKind: CoWorkingObservationKind = "tiled_signal";
  let extractedText = "";
  let extractedControls: readonly Control[] | undefined;

  if (host.readAccessibilityFn) {
    const a11yGate = host.resourceGovernor
      ? host.resourceGovernor.evaluateCoWorkingVisionGate({
          requestedKind: "accessibility_read",
          sessionActive: host.active,
          gameActive: host.isProtectedGame(frame.app),
          handsOffOrLocked: host.isHandsOff() || host.isLocked(),
          privateWindow: false,
          idleDesktop: false,
        })
      : { allowed: true, effectiveKind: "accessibility_read" as const, device: "cpu" as const };

    if (!a11yGate.allowed) {
      host.governorDenials += 1;
    } else {
      const a11yResult = await host.readAccessibilityFn({
        frame,
        changedRegion,
        changedRegionNormalized,
        tiled,
        signal,
      });

      // GATE 2 (On Async Result Return): re-verify session, privacy, Hands-Off, lock, and Game Mode!
      if (!host.isGenerationLive(gen, signal)) {
        host.clearRamBuffers();
        host.lateResultsDiscarded += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
      const postA11yGate = await checkCoworkGate(host, frameMeta, true, fromSampler);
      if (!host.isGenerationLive(gen, signal)) {
        host.clearRamBuffers();
        host.lateResultsDiscarded += 1;
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: "session_superseded",
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }
      if (!postA11yGate.allowed) {
        if (fromSampler && postA11yGate.reason === "outside_permitted_scope") {
          host.discardedOutOfScopeCaptures += 1;
        }
        return {
          captured: true,
          changed: true,
          suppressed: true,
          suppressionReason: postA11yGate.reason,
          discardedMidFlight: true,
          emitted: false,
          ...(tiled ? { tiled } : {}),
        };
      }

      const candidateText = (a11yResult?.summary ?? a11yResult?.text ?? "").trim();
      const hasControls = (a11yResult?.controls?.length ?? 0) > 0;
      if (candidateText.length > 0 || hasControls) {
        host.a11yFollowUps += 1;
        followUpKind = "accessibility_read";
        extractedText = candidateText;
        extractedControls = a11yResult?.controls;
      }
    }
  }

  // Only fall back to cropped OCR when a11y was not configured or returned empty content.
  if (followUpKind === "tiled_signal" && host.readCroppedOcrFn) {
    const ocrGate = host.resourceGovernor
      ? host.resourceGovernor.evaluateCoWorkingVisionGate({
          requestedKind: "cropped_ocr",
          sessionActive: host.active,
          gameActive: host.isProtectedGame(frame.app),
          handsOffOrLocked: host.isHandsOff() || host.isLocked(),
          privateWindow: false,
          idleDesktop: false,
          estimatedRamBytes: ESTIMATED_OCR_RAM_BYTES,
        })
      : { allowed: true, effectiveKind: "cropped_ocr" as const, device: "cpu" as const };

    if (!ocrGate.allowed) {
      host.governorDenials += 1;
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: "governor_denied",
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }

    const ocrResult = await host.readCroppedOcrFn({
      frame,
      crop: changedRegion,
      cropNormalized: changedRegionNormalized,
      tiled,
      signal,
    });

    // GATE 2 (On Async OCR Return): re-verify session, privacy, Hands-Off, lock, and Game Mode!
    if (!host.isGenerationLive(gen, signal)) {
      host.clearRamBuffers();
      host.lateResultsDiscarded += 1;
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }
    const postOcrGate = await checkCoworkGate(host, frameMeta, true, fromSampler);
    if (!host.isGenerationLive(gen, signal)) {
      host.clearRamBuffers();
      host.lateResultsDiscarded += 1;
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }
    if (!postOcrGate.allowed) {
      if (fromSampler && postOcrGate.reason === "outside_permitted_scope") {
        host.discardedOutOfScopeCaptures += 1;
      }
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: postOcrGate.reason,
        discardedMidFlight: true,
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }

    host.ocrFollowUps += 1;
    followUpKind = "cropped_ocr";
    extractedText = ocrResult?.text ?? "";
  } else if (followUpKind === "tiled_signal") {
    // Final pre-emission check even when no async follow-up was invoked.
    const finalGate = await checkCoworkGate(host, frameMeta, true, fromSampler);
    if (!host.isGenerationLive(gen, signal)) {
      host.clearRamBuffers();
      host.lateResultsDiscarded += 1;
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: "session_superseded",
        discardedMidFlight: true,
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }
    if (!finalGate.allowed) {
      if (fromSampler && finalGate.reason === "outside_permitted_scope") {
        host.discardedOutOfScopeCaptures += 1;
      }
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: finalGate.reason,
        discardedMidFlight: true,
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }
  }

  const activeSessionId = host.sessionId;
  if (!host.isGenerationLive(gen, signal) || !activeSessionId) {
    host.clearRamBuffers();
    host.lateResultsDiscarded += 1;
    return {
      captured: true,
      changed: true,
      suppressed: true,
      suppressionReason: "session_superseded",
      discardedMidFlight: true,
      emitted: false,
      ...(tiled ? { tiled } : {}),
    };
  }

  // Contextual irrelevant-motion filter: suppress repetitive high-frequency motion in the
  // exact same tile region across consecutive ticks when A11y/OCR confirms no new
  // notification/status text or control change appeared.
  const normalizedExtracted = extractedText.replace(/\s+/g, " ").trim().toLowerCase();
  const controlsSig = extractedControls
    ? extractedControls
        .map((ctrl) => `${ctrl.kind}:${ctrl.name}:${ctrl.value ?? ""}`)
        .join("|")
        .toLowerCase()
    : "";
  if (tiled?.periodicAnimationSuspected === true) {
    const hasNewText =
      normalizedExtracted.length > 0 && normalizedExtracted !== host.lastEmittedTextNormalized;
    const hasNewControls = controlsSig.length > 0 && controlsSig !== host.lastEmittedControlsSig;
    if (!hasNewText && !hasNewControls) {
      host.periodicMotionSuppressed += 1;
      return {
        captured: true,
        changed: true,
        suppressed: true,
        suppressionReason: "irrelevant_periodic_animation",
        emitted: false,
        ...(tiled ? { tiled } : {}),
      };
    }
  }
  if (normalizedExtracted.length > 0) {
    host.lastEmittedTextNormalized = normalizedExtracted;
  }
  if (controlsSig.length > 0) {
    host.lastEmittedControlsSig = controlsSig;
  }

  const latch = host.onVisualCaptureCb
    ? host.onVisualCaptureCb({ source: "video_frame", app: frame.app, title: frame.title })
    : { tainted: true };
  const latencyMs = Math.max(0, Number((host.nowMs() - startedMs).toFixed(3)));
  host.recordReactionLatency(latencyMs);

  const observation: CoWorkingObservation = {
    sessionId: activeSessionId,
    atMs: frame.atMs,
    followUpKind,
    app: frame.app,
    title: frame.title,
    text: sanitizeVisualText(extractedText, MAX_TEXT_CHARS),
    ...(extractedControls ? { controls: extractedControls } : {}),
    changedRegion,
    changedRegionNormalized,
    changeScore: pushed.changeScore,
    reactionLatencyMs: latencyMs,
    outsideText: true,
    visualTaintTripped: latch.tainted,
  };
  host.observationsEmitted += 1;
  host.emitObservation(observation);
  return {
    captured: true,
    changed: true,
    suppressed: false,
    emitted: true,
    observation,
    ...(tiled ? { tiled } : {}),
  };
}

