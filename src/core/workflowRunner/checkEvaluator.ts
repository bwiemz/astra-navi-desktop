import { access, readFile } from "node:fs/promises";
import { forgetListed } from "../operateRules.ts";
import { TOOLS, toolVerdict, type PolicyContext } from "../permissions.ts";
import {
  isPrivatePath,
  isSensitivePath,
  resolvePath,
  type ToolSequenceClassifyOptions,
  type ToolSequenceEvaluation,
  type ToolSequenceGuard,
} from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { SemanticResolver } from "../semanticBridge.ts";
import { normalizeMultiCueSelector, type WorkflowPreCheck } from "../workflowRecorder.ts";
import type { WorkflowCheckDeps, WorkflowWindowInfo } from "./types.ts";

export function normalizeCheckResult(
  res: boolean | { ok: boolean; reason?: string },
  fallbackReason: string,
): { ok: boolean; reason?: string } {
  if (typeof res === "boolean") {
    return res ? { ok: true } : { ok: false, reason: fallbackReason };
  }
  return res.ok ? { ok: true } : { ok: false, reason: res.reason ?? fallbackReason };
}

export async function resolveWindowList(
  deps: WorkflowCheckDeps,
): Promise<readonly WorkflowWindowInfo[] | null> {
  if (deps.getWindows) {
    return deps.getWindows();
  }
  if (deps.platformAdapter) {
    const layout = await deps.platformAdapter.windowManager.layout();
    return layout.windows;
  }
  return null;
}

/** Names that usually hold a secret (PASS also covers PASSWORD, PASSWD, PASSPHRASE). */
const SECRET_ENV_VAR_RE =
  /(KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL|CRED|PRIVATE|COOKIE|SESSION|SIGNATURE|WEBHOOK|DSN|CONNECTION_STRING|DATABASE_URL|(?:^|_)PAT(?:_|$))/i;

/**
 * True when an environment value looks like a secret whatever the variable is called: a
 * known token shape or credentials in a URL (as `withoutSecrets` hides them), or a long
 * run of token characters mixing letters and digits.
 */
export function looksLikeSecretValue(value: string): boolean {
  if (withoutSecrets(value) !== value) return true;
  const trimmed = value.trim();
  // Absolute and home paths share the character set of base64 but are not secrets.
  if (trimmed.startsWith("/") || trimmed.startsWith("~")) return false;
  return (
    trimmed.length >= 24 &&
    /^[A-Za-z0-9+/=_-]+$/.test(trimmed) &&
    /[A-Za-z]/.test(trimmed) &&
    /\d/.test(trimmed)
  );
}

export async function assertSafeCheckTarget(
  check: WorkflowPreCheck,
  policy: PolicyContext,
  label: "preCheck" | "postCheck",
): Promise<{ ok: true; resolvedPath?: string } | { ok: false; reason: string }> {
  if (check.kind === "file_exists" || check.kind === "file_contains") {
    const resolved = await resolvePath(check.path, policy);
    if (
      isSensitivePath(check.path) ||
      isSensitivePath(resolved) ||
      isPrivatePath(check.path, policy) ||
      isPrivatePath(resolved, policy)
    ) {
      return {
        ok: false,
        reason: `Permission gate blocked ${label}: "${check.path}" targets a sensitive or private path.`,
      };
    }
    if (check.kind === "file_contains") {
      // Matching a pattern against a file reads it: it passes only where read_file would
      // run without asking. A check cannot put a question to the user, so "ask" is a no.
      const readVerdict = await toolVerdict(TOOLS.readFile, { path: check.path }, policy);
      if (readVerdict.decision !== "allow") {
        return {
          ok: false,
          reason: `Permission gate blocked ${label}: reading "${check.path}" would need approval (${"reason" in readVerdict ? readVerdict.reason : "blocked"}).`,
        };
      }
    }
    return { ok: true, resolvedPath: resolved };
  }
  if (check.kind === "env_var") {
    if (SECRET_ENV_VAR_RE.test(check.name)) {
      return {
        ok: false,
        reason: `Permission gate blocked ${label}: env_var "${check.name}" targets a sensitive environment variable.`,
      };
    }
    const actual = process.env[check.name];
    if (actual !== undefined && looksLikeSecretValue(actual)) {
      return {
        ok: false,
        reason: `Permission gate blocked ${label}: env_var "${check.name}" holds a value shaped like a secret.`,
      };
    }
  }
  return { ok: true };
}

/**
 * Wraps a shared `ToolSequenceGuard` for unattended background workflow runs (`T-5b`):
 * preserves all shared state (`record`, `refresh`, `recentEvents`, `clear`) on the
 * underlying daemon guard while automatically enforcing `blockCritical: true` on `evaluate()`.
 */
export function enforceBlockCriticalSequenceGuard(guard: ToolSequenceGuard): ToolSequenceGuard {
  return new Proxy(guard, {
    get(target, prop, receiver) {
      if (prop === "evaluate") {
        return (
          toolName: string,
          input: unknown,
          options?: ToolSequenceClassifyOptions,
        ): ToolSequenceEvaluation => {
          const res = target.evaluate(toolName, input, options);
          if (res.toxic && res.severity === "critical" && !res.blocked) {
            return {
              ...res,
              blocked: true,
              reason: res.reason?.startsWith("Blocked ")
                ? res.reason
                : `Blocked toxic cross-tool sequence [MCP10] on unattended background run: ${res.reason ?? res.pair ?? toolName}`,
            };
          }
          return res;
        };
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export async function evaluateCheck(
  check: WorkflowPreCheck,
  deps: WorkflowCheckDeps,
  policy: PolicyContext,
  label: "preCheck" | "postCheck" = "preCheck",
): Promise<{ ok: boolean; reason?: string; usedVisualFallback?: boolean }> {
  const safeTarget = await assertSafeCheckTarget(check, policy, label);
  if (!safeTarget.ok) {
    return { ok: false, reason: safeTarget.reason };
  }
  switch (check.kind) {
    case "always_pass":
      return { ok: true };
    case "file_exists": {
      const targetPath = safeTarget.resolvedPath ?? check.path;
      let exists: boolean;
      try {
        await access(targetPath);
        exists = true;
      } catch {
        exists = false;
      }
      if (exists === check.expected) return { ok: true };
      return {
        ok: false,
        reason: `PreCheck file_exists failed for "${check.path}" (expected=${String(check.expected)}, actual=${String(exists)}).`,
      };
    }
    case "file_contains": {
      const targetPath = safeTarget.resolvedPath ?? check.path;
      const writtenSeq = policy.sequenceGuard?.record(
        TOOLS.readFile,
        { path: targetPath },
        { context: policy },
      );
      try {
        const content = await readFile(targetPath, "utf8");
        if (content.includes(check.pattern)) return { ok: true };
        return {
          ok: false,
          reason: `PreCheck file_contains failed: "${check.path}" does not contain "${check.pattern}".`,
        };
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck file_contains failed for "${check.path}": ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (writtenSeq) policy.sequenceGuard?.refresh(writtenSeq);
      }
    }
    case "env_var": {
      const actual = process.env[check.name];
      if (actual === undefined) {
        return { ok: false, reason: `PreCheck env_var "${check.name}" is unset.` };
      }
      if (check.expected !== undefined && actual !== check.expected) {
        return { ok: false, reason: `PreCheck env_var "${check.name}" value mismatch.` };
      }
      return { ok: true };
    }
    case "selector_present": {
      const selectorObj =
        typeof check.selector === "object" && check.selector !== null
          ? (check.selector as Record<string, unknown>)
          : null;
      const selectorStr =
        typeof check.selector === "string" ? check.selector : JSON.stringify(check.selector);
      const multiCue = normalizeMultiCueSelector(check.selector);
      const resolver = deps.semanticResolver ?? new SemanticResolver();
      let usedVisualFallback = false;
      let failureReason: string | undefined;

      const verifyWithHook = async (): Promise<{ ok: boolean } | null> => {
        if (!deps.checkSelector) return null;
        const norm = normalizeCheckResult(
          await deps.checkSelector(check, resolver),
          `PreCheck selector_present failed: "${selectorStr}" rejected on tier ${check.tier}.`,
        );
        if (!norm.ok) {
          failureReason = norm.reason;
          return null;
        }
        return { ok: true };
      };

      try {
        const res = await resolver.resolveTarget<{ ok: boolean }>({
          action: "inspect",
          target: selectorStr,
          allowedTiers: [check.tier],
          ...(check.tier === "os_api"
            ? {
                osApi: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  if (deps.pipeWire && /\b(audio|pipewire|sink|node|volume)\b/i.test(selectorStr)) {
                    const snap = await deps.pipeWire.snapshot();
                    const needle = (
                      typeof selectorObj?.["name"] === "string"
                        ? selectorObj["name"]
                        : typeof selectorObj?.["app"] === "string"
                          ? selectorObj["app"]
                          : selectorStr
                    ).toLowerCase();
                    const hit = snap.nodes.some(
                      (n) =>
                        n.name.toLowerCase().includes(needle) ||
                        n.app.toLowerCase().includes(needle) ||
                        String(n.id) === needle,
                    );
                    if (hit) return { ok: true };
                    failureReason = `PreCheck selector_present failed: PipeWire node "${selectorStr}" not found.`;
                    return null;
                  }
                  const windows = await resolveWindowList(deps);
                  if (windows) {
                    const winNeedle = (
                      typeof selectorObj?.["window"] === "string"
                        ? selectorObj["window"]
                        : typeof selectorObj?.["app"] === "string"
                          ? selectorObj["app"]
                          : typeof selectorObj?.["title"] === "string"
                            ? selectorObj["title"]
                            : ""
                    )
                      .trim()
                      .toLowerCase();
                    if (winNeedle) {
                      const hit = windows.some(
                        (w) =>
                          w.title.toLowerCase().includes(winNeedle) ||
                          (w.app ?? "").toLowerCase().includes(winNeedle),
                      );
                      if (hit) return { ok: true };
                      failureReason = `PreCheck selector_present failed: OS window "${winNeedle}" not found.`;
                      return null;
                    }
                  }
                  failureReason = `PreCheck selector_present failed: no os_api verifier or matching target for "${selectorStr}".`;
                  return null;
                },
              }
            : {}),
          ...(check.tier === "connector_mcp"
            ? {
                connectorMcp: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  const mcpTarget =
                    typeof selectorObj?.["tool"] === "string"
                      ? selectorObj["tool"]
                      : typeof selectorObj?.["app"] === "string"
                        ? selectorObj["app"]
                        : selectorStr;
                  if (deps.mcpBridge?.supports(mcpTarget)) {
                    return { ok: true };
                  }
                  if (deps.editorLsp?.supports(mcpTarget)) {
                    return { ok: true };
                  }
                  if (deps.browserDom && typeof selectorObj?.["url"] === "string") {
                    const page = await deps.browserDom.readPage(selectorObj["url"]).catch(() => null);
                    if (page) return { ok: true };
                  }
                  failureReason = `PreCheck selector_present failed: connector_mcp target "${selectorStr}" unavailable.`;
                  return null;
                },
              }
            : {}),
          ...(check.tier === "accessibility"
            ? {
                accessibility: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  const adapter = deps.platformAdapter;
                  const controlsFn =
                    deps.accessibilityControls ??
                    (adapter
                      ? (target: { pid?: number; title?: string }, words?: string) =>
                          adapter.accessibilityTree.controls(
                            { pid: target.pid ?? 0, title: target.title ?? "" },
                            words,
                          )
                      : null);
                  if (!controlsFn) {
                    failureReason = `PreCheck selector_present failed: no accessibility provider configured for "${selectorStr}".`;
                    return null;
                  }
                  const queryName = (
                    typeof selectorObj?.["name"] === "string"
                      ? selectorObj["name"]
                      : typeof selectorObj?.["text"] === "string"
                        ? selectorObj["text"]
                        : typeof check.selector === "string"
                          ? check.selector
                          : ""
                  ).trim();
                  const roleFilter = (
                    typeof selectorObj?.["role"] === "string"
                      ? selectorObj["role"]
                      : typeof selectorObj?.["kind"] === "string"
                        ? selectorObj["kind"]
                        : ""
                  )
                    .trim()
                    .toLowerCase();
                  const winFilter = (
                    typeof selectorObj?.["window"] === "string"
                      ? selectorObj["window"]
                      : typeof selectorObj?.["app"] === "string"
                        ? selectorObj["app"]
                        : ""
                  )
                    .trim()
                    .toLowerCase();

                  const windows = await resolveWindowList(deps);
                  let targetWin: { pid?: number; title?: string } = {};
                  if (windows) {
                    const chosen = winFilter
                      ? windows.find(
                          (w) =>
                            w.title.toLowerCase().includes(winFilter) ||
                            (w.app ?? "").toLowerCase().includes(winFilter),
                        )
                      : (windows.find((w) => w.active && !w.minimized) ??
                        windows.find((w) => !w.minimized) ??
                        windows[0]);
                    if (!chosen) {
                      failureReason = `PreCheck selector_present failed: target window "${winFilter || "active"}" not found.`;
                      return null;
                    }
                    targetWin = {
                      ...(chosen.pid !== undefined ? { pid: chosen.pid } : {}),
                      title: chosen.title,
                    };
                  } else if (winFilter) {
                    targetWin = { title: winFilter };
                  }

                  // RB56: the check's listing is never shown to her, and it renumbered the
                  // helper's list, whether it answered or failed part way.
                  const list = await controlsFn(targetWin, queryName).finally(forgetListed);
                  const cleanControlName = (raw: string | undefined): string =>
                    (raw ?? "").replace(/[_&]/g, "").trim().toLowerCase();
                  const cleanControlRole = (c: { kind?: string; role?: string }): string =>
                    (("role" in c && typeof c.role === "string" ? c.role : c.kind) ?? "")
                      .trim()
                      .toLowerCase();
                  const visibleControls = list.controls.filter((c) => !c.hidden);
                  const needle = queryName.replace(/[_&]/g, "").trim().toLowerCase();
                  const matchesPrimary = (c: { name?: string; kind?: string; role?: string }): boolean => {
                    const cName = cleanControlName(c.name);
                    const cKind = cleanControlRole(c);
                    const nameOk = !needle || cName === needle || cName.includes(needle);
                    const roleOk = !roleFilter || cKind === roleFilter;
                    return nameOk && roleOk;
                  };

                  // O-5 multi-cue resolution: (1) exact/contains role+name, (2) relativeAnchor disambiguation/recovery, (3) deterministic ocrFallback.
                  const anchor = multiCue?.relativeAnchor;
                  let matched = false;
                  if (anchor) {
                    const anchorNeedle = anchor.name.replace(/[_&]/g, "").trim().toLowerCase();
                    const anchorRole = (anchor.role ?? "").trim().toLowerCase();
                    const anchorIndices: number[] = [];
                    for (let i = 0; i < visibleControls.length; i += 1) {
                      const ctrl = visibleControls[i];
                      if (!ctrl) continue;
                      const cName = cleanControlName(ctrl.name);
                      const cKind = cleanControlRole(ctrl);
                      const aNameOk = cName === anchorNeedle || cName.includes(anchorNeedle);
                      const aRoleOk = !anchorRole || cKind === anchorRole;
                      if (aNameOk && aRoleOk) anchorIndices.push(i);
                    }
                    // Primary match anchored near the relative landmark
                    const primaryNearAnchor = visibleControls.some((ctrl, idx) => {
                      if (!matchesPrimary(ctrl)) return false;
                      if (anchorIndices.length === 0) return true;
                      return anchorIndices.some((aIdx) => {
                        const delta = idx - aIdx;
                        if (anchor.relation === "after" || anchor.relation === "below" || anchor.relation === "right_of") {
                          return delta > 0 && delta <= 3;
                        }
                        if (anchor.relation === "before" || anchor.relation === "above" || anchor.relation === "left_of") {
                          return delta < 0 && delta >= -3;
                        }
                        return Math.abs(delta) <= 3;
                      });
                    });
                    if (primaryNearAnchor) {
                      matched = true;
                    } else if (anchorIndices.length > 0 && roleFilter) {
                      // Resilient role + relativeAnchor recovery when button text drifted beside a stable landmark
                      matched = anchorIndices.some((aIdx) =>
                        visibleControls.some((ctrl, idx) => {
                          if (idx === aIdx || cleanControlRole(ctrl) !== roleFilter) return false;
                          const delta = idx - aIdx;
                          if (anchor.relation === "after" || anchor.relation === "below" || anchor.relation === "right_of") {
                            return delta > 0 && delta <= 2;
                          }
                          if (anchor.relation === "before" || anchor.relation === "above" || anchor.relation === "left_of") {
                            return delta < 0 && delta >= -2;
                          }
                          return Math.abs(delta) <= 2;
                        }),
                      );
                    }
                  } else {
                    matched = visibleControls.some(matchesPrimary);
                  }

                  if (matched) return { ok: true };

                  // O-5 deterministic OCR fallback cue (only when accessibility tree missed AND screenshotInspect is provided)
                  if (multiCue?.ocrFallback && deps.screenshotInspect) {
                    const ocrCheck: Extract<WorkflowPreCheck, { kind: "selector_present" }> = {
                      kind: "selector_present",
                      tier: "screenshot",
                      selector: {
                        ...(selectorObj ?? {}),
                        ocrFallback: multiCue.ocrFallback,
                        text: multiCue.ocrFallback.text,
                      },
                    };
                    const ocrNorm = normalizeCheckResult(
                      await deps.screenshotInspect(ocrCheck),
                      `PreCheck selector_present OCR fallback failed for "${multiCue.ocrFallback.text}".`,
                    );
                    if (ocrNorm.ok) {
                      usedVisualFallback = true;
                      return { ok: true };
                    }
                  }
                  failureReason = `PreCheck selector_present failed: accessibility control "${selectorStr}" not found.`;
                  return null;
                },
              }
            : {}),
          ...(check.tier === "screenshot"
            ? {
                screenshot: async () => {
                  if (deps.checkSelector) return verifyWithHook();
                  if (!deps.screenshotInspect) {
                    failureReason = `PreCheck selector_present failed: no screenshotInspect handler configured for "${selectorStr}".`;
                    return null;
                  }
                  const norm = normalizeCheckResult(
                    await deps.screenshotInspect(check),
                    `PreCheck selector_present failed: "${selectorStr}" not visible on screenshot tier.`,
                  );
                  if (!norm.ok) {
                    failureReason = norm.reason;
                    return null;
                  }
                  return { ok: true };
                },
              }
            : {}),
        });
        return res.ok
          ? { ok: true, ...(usedVisualFallback ? { usedVisualFallback: true } : {}) }
          : {
              ok: false,
              reason:
                failureReason ??
                res.reason ??
                `PreCheck selector_present failed: "${selectorStr}" missing on tier ${check.tier}.`,
            };
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck selector_present error for "${selectorStr}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    case "window_title": {
      try {
        const windows = await resolveWindowList(deps);
        if (windows === null) {
          return {
            ok: false,
            reason: `PreCheck window_title "${check.includes}" failed: no window manager or getWindows provider configured.`,
          };
        }
        const needle = check.includes.toLowerCase();
        const appNeedle = check.app?.trim().toLowerCase();
        const matched = windows.some(
          (w) =>
            w.title.toLowerCase().includes(needle) &&
            (!appNeedle || (w.app ?? "").toLowerCase().includes(appNeedle)),
        );
        if (matched) return { ok: true };
        return {
          ok: false,
          reason: `PreCheck window_title failed: no open window matching "${check.includes}"${check.app ? ` (${check.app})` : ""}.`,
        };
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck window_title error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    case "custom": {
      if (!deps.evaluateCustomCheck) {
        return {
          ok: false,
          reason: `PreCheck custom "${check.id}" failed: no evaluateCustomCheck handler configured.`,
        };
      }
      try {
        return normalizeCheckResult(
          await deps.evaluateCustomCheck(check),
          `PreCheck custom "${check.id}" returned false.`,
        );
      } catch (err) {
        return {
          ok: false,
          reason: `PreCheck custom "${check.id}" error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
}
