import type {
  CoachAccessibilityElement,
  CoachBounds,
  CoachWindowTarget,
  GuidedCoachBlockReason,
} from "../guidedCoachCore.ts";
import { forgetListed } from "../operateRules.ts";
import type { SemanticResolver } from "../semanticBridge.ts";
import type { SpatialContext, SpatialElementInfo } from "../spatialBinding.ts";
import {
  isPasswordOrSecureCoachElement,
  practiceNameMatches,
  scoreAccessibilityElement,
  tokenizeQuery,
  validateCoachBounds,
  verifyCoachTargetRect,
} from "./geometry.ts";
import type {
  AccessibilityGroundingResult,
  GroundingOptions,
  WindowResolutionResult,
} from "./types.ts";

/**
 * Read-only window resolution using explicit `resolveWindow` first, then `spatialBinder`,
 * then read-only `platformAdapter.windowManager.layout()`.
 */
export async function resolveTargetWindow(
  options: GroundingOptions,
  task: string,
  resolveWindowFn: ((task: string) => Promise<CoachWindowTarget | null>) | undefined,
  hint: { windowTitle?: string; windowId?: string } = {},
  practice = false,
): Promise<WindowResolutionResult> {
  let spatialContext: SpatialContext | null = null;

  if (resolveWindowFn) {
    try {
      const win = await resolveWindowFn(task);
      if (!win) {
        return { win: null, windowMissing: true, spatialContext: null };
      }
      return { win, windowMissing: false, spatialContext: null };
    } catch {
      return { win: null, windowMissing: true, spatialContext: null };
    }
  }

  // A practice anchors only to the window its own resolver names: no pointer probe, no layout guess.
  if (practice) return { win: null, windowMissing: false, spatialContext: null };

  if (options.spatialBinder) {
    try {
      const ctx = await options.spatialBinder.capture({ utterance: task });
      spatialContext = ctx;
      if (ctx.excluded) {
        const reason: GuidedCoachBlockReason =
          ctx.blockedReason === "password_field" ? "password-field" : "excluded-window";
        return {
          win: null,
          windowMissing: false,
          spatialContext: ctx,
          blocked: {
            reason,
            message:
              ctx.summary ||
              (reason === "password-field"
                ? "Guided Coach blocked on password or secure input field."
                : "Guided Coach blocked on excluded or private window."),
          },
        };
      }
      if (ctx.window?.bounds && validateCoachBounds(ctx.window.bounds)) {
        const b = ctx.window.bounds;
        return {
          win: {
            id: ctx.window.id,
            app: ctx.window.app,
            title: ctx.window.title,
            ...(ctx.window.pid !== undefined ? { pid: ctx.window.pid } : {}),
            x: b.x,
            y: b.y,
            width: b.width,
            height: b.height,
          },
          windowMissing: false,
          spatialContext: ctx,
        };
      }
    } catch {
      // Degrade cleanly to read-only layout or ungrounded step.
    }
  }

  const layoutFn = options.platformAdapter?.windowManager?.layout;
  if (layoutFn) {
    try {
      const layout = await layoutFn();
      const windows = layout.windows ?? [];
      const queryTokens = tokenizeQuery(`${hint.windowTitle ?? ""} ${task}`);
      const hintTitleLower = hint.windowTitle?.toLowerCase();
      let chosen =
        (hint.windowId ? windows.find((w) => w.id === hint.windowId) : undefined) ??
        (hintTitleLower
          ? windows.find((w) => w.title.toLowerCase().includes(hintTitleLower))
          : undefined);
      if (!chosen && queryTokens.length > 0) {
        let bestScore = 0;
        for (const w of windows) {
          const hay = `${w.app} ${w.title}`.toLowerCase();
          let s = w.active ? 2 : 0;
          for (const tok of queryTokens) {
            if (hay.includes(tok)) s += 10;
          }
          if (s > bestScore) {
            bestScore = s;
            chosen = w;
          }
        }
      }
      chosen ??= windows.find((w) => w.active) ?? windows[0];
      if (chosen && validateCoachBounds(chosen)) {
        return {
          win: {
            id: chosen.id,
            app: chosen.app,
            title: chosen.title,
            pid: chosen.pid,
            x: chosen.x,
            y: chosen.y,
            width: chosen.width,
            height: chosen.height,
          },
          windowMissing: false,
          spatialContext,
        };
      }
    } catch {
      // Degrade cleanly if compositor layout is unavailable.
    }
  }

  return { win: null, windowMissing: false, spatialContext };
}

/**
 * Resolves a real accessibility element bounding box via `SemanticResolver` prioritizing
 * AT-SPI2 / Windows UIA / macOS AXUIElement (`accessibility` tier) strictly read-only.
 */
export async function groundTargetViaAccessibility(
  semanticResolver: SemanticResolver,
  options: GroundingOptions,
  input: {
    win: CoachWindowTarget | null;
    spatialContext: SpatialContext | null;
    query: string;
    selectorHint?: string;
    /** Practice only: a name match is required and the cursor fallback is skipped. */
    practice?: { control?: string; titleTokens: readonly string[] };
  },
): Promise<AccessibilityGroundingResult> {
  const { win, spatialContext, query, selectorHint, practice } = input;
  const queryTokens = tokenizeQuery(query);

  interface A11yHit {
    bounds: CoachBounds;
    label?: string;
    selector?: string;
    source: "accessibility" | "spatial-binder";
    passwordBlocked?: boolean;
  }

  const res = await semanticResolver.resolveTarget<A11yHit>({
    action: "controls",
    target: query,
    ...(win
      ? {
          window: {
            ...(win.id ? { id: win.id } : {}),
            ...(win.app ? { app: win.app } : {}),
            ...(win.title ? { title: win.title } : {}),
            ...(win.pid !== undefined ? { pid: win.pid } : {}),
          },
        }
      : {}),
    allowedTiers: ["accessibility"],
    accessibility: async () => {
      // 1. Custom injected a11y resolver (AT-SPI2 / UIA / AXUIElement)
      if (win && options.resolveAccessibilityControls) {
        const elements = await options.resolveAccessibilityControls({ window: win, query });
        if (elements && elements.length > 0) {
          const ranked = [...elements]
            .filter(
              (el) => !practice || practiceNameMatches(el, practice.control, practice.titleTokens),
            )
            .map((el) => ({ el, score: scoreAccessibilityElement(el, queryTokens, selectorHint) }))
            .sort((a, b) => b.score - a.score);
          const top = ranked[0]?.el;
          if (top && isPasswordOrSecureCoachElement(top)) {
            return {
              bounds: { x: 0, y: 0, width: 0, height: 0 },
              source: "accessibility",
              passwordBlocked: true,
            };
          }
          for (const item of ranked) {
            if (isPasswordOrSecureCoachElement(item.el)) continue;
            const valid = validateCoachBounds(item.el.bounds);
            if (valid && verifyCoachTargetRect(valid, win)) {
              return {
                bounds: valid,
                ...(item.el.name ? { label: item.el.name } : {}),
                ...(item.el.selector ? { selector: item.el.selector } : {}),
                source: "accessibility",
              };
            }
          }
        }
      }

      // 2. Read-only PlatformAdapter accessibilityTree.controls (AT-SPI2 / Windows UIA / macOS AXUIElement)
      const controlsFn = options.platformAdapter?.accessibilityTree?.controls;
      if (win && controlsFn) {
        const list = await controlsFn(
          {
            pid: win.pid ?? 0,
            title: win.title ?? "",
            ...(win.app ? { app: win.app } : {}),
          },
          query,
          // RB56: the coach's reading is never shown to her as a numbered list, and it
          // renumbered the helper's list, whether it answered or failed part way.
        ).finally(forgetListed);
        const mapped: CoachAccessibilityElement[] = (list.controls ?? [])
          .filter((c) => !c.hidden)
          .map((c) => ({
            name: c.name,
            role: c.kind,
            bounds: c.rect ?? null,
            selector: `${c.kind}:${c.n}`,
          }));
        if (mapped.length > 0) {
          const ranked = mapped
            .filter(
              (el) => !practice || practiceNameMatches(el, practice.control, practice.titleTokens),
            )
            .map((el) => ({ el, score: scoreAccessibilityElement(el, queryTokens, selectorHint) }))
            .sort((a, b) => b.score - a.score);
          const top = ranked[0]?.el;
          if (top && isPasswordOrSecureCoachElement(top)) {
            return {
              bounds: { x: 0, y: 0, width: 0, height: 0 },
              source: "accessibility",
              passwordBlocked: true,
            };
          }
          for (const item of ranked) {
            if (isPasswordOrSecureCoachElement(item.el)) continue;
            const valid = validateCoachBounds(item.el.bounds);
            if (valid && verifyCoachTargetRect(valid, win)) {
              return {
                bounds: valid,
                ...(item.el.name ? { label: item.el.name } : {}),
                ...(item.el.selector ? { selector: item.el.selector } : {}),
                source: "accessibility",
              };
            }
          }
        }
      }

      // 3. SpatialContextBinder probed a11y element (when available & non-password)
      const spatialEl: SpatialElementInfo | null = practice
        ? null
        : (spatialContext?.element ?? null);
      if (spatialEl) {
        if (isPasswordOrSecureCoachElement(spatialEl)) {
          return {
            bounds: { x: 0, y: 0, width: 0, height: 0 },
            source: "spatial-binder",
            passwordBlocked: true,
          };
        }
        const valid = validateCoachBounds(spatialEl.bounds);
        if (valid && verifyCoachTargetRect(valid, win)) {
          return {
            bounds: valid,
            ...(spatialEl.name ? { label: spatialEl.name } : {}),
            selector: `${spatialEl.role}:${spatialEl.name || "element"}`,
            source: "spatial-binder",
          };
        }
      }

      return null;
    },
  });

  if (res.ok && res.target) {
    if (res.target.passwordBlocked) {
      return { rect: null, source: "none", tier: null, blockedPassword: true };
    }
    return {
      rect: res.target.bounds,
      label: res.target.label,
      selector: res.target.selector,
      source: res.target.source,
      tier: res.tier,
    };
  }
  return { rect: null, source: "none", tier: null };
}
