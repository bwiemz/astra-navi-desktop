import {
  DataRoutingPolicy,
  DataRoutingPolicyViolationError,
} from "../dataRoutingPolicy.ts";
import {
  collectOffMachinePrivacySignals,
  ExclusionPolicy,
  findExclusionPolicyViolation,
  type PrivacySignalBuckets,
} from "../exclusionPolicy.ts";
import { scrubTextForCloud } from "../hybridPipeline.ts";
import type { ProvenanceClass } from "../memory.ts";
import {
  noGateRefusal,
  serverCallTarget,
  type ModelCallGate,
  type ModelCallPermit,
} from "../modelCallGate.ts";
import { classifyInferenceEndpoint } from "../openaiBackend.ts";
import { TOOLS } from "../permissions.ts";
import { isLocalOnlyLocality } from "../providers/types.ts";
import { withoutSecrets } from "../secrets.ts";
import { sanitizeVisionOutput } from "../visionSidecar.ts";
import {
  compileSafeRegex,
  FORBIDDEN_PARAM_NAMES,
  OCR_FALLBACK_MATCH_MODES,
  OCR_FALLBACK_REGIONS,
  RELATIVE_ANCHOR_RELATIONS,
  WorkflowStepSchema,
  type OcrFallbackCue,
  type RelativeAnchor,
  type WorkflowSpec,
  type WorkflowStep,
} from "../workflowRecorder.ts";
import { assertBundleClean } from "./bundleSanitization.ts";
import { OPERATE_ACTION_SET } from "./stepPlanning.ts";
import type { RepairContext, RepairModelFn } from "./types.ts";

const REPAIR_SYSTEM_PROMPT =
  'You repair a failed deterministic workflow step by updating UI selector cues ONLY. Return ONLY a JSON object patching "selector" (or UI selector-cue keys in "args"). Never modify command, tool, action, non-selector args, preCheck, postCheck, host, origin, or capabilities.';

/** Top-level fields allowed in a workflow repair patch (`O-5`: UI selector cues only). */
const ALLOWED_REPAIR_PATCH_TOP_KEYS: ReadonlySet<string> = new Set(["selector", "args"]);

/** Pure UI element-identification cue keys allowed inside an object `patch.selector`. */
const ALLOWED_SELECTOR_CUE_KEYS: ReadonlySet<string> = new Set([
  "role",
  "kind",
  "name",
  "label",
  "ariaLabel",
  "aria_label",
  "ariaRole",
  "aria_role",
  "id",
  "targetId",
  "target_id",
  "testId",
  "test_id",
  "css",
  "cssSelector",
  "css_selector",
  "selector",
  "xpath",
  "which",
  "index",
  "placeholder",
  "description",
  "automationId",
  "automation_id",
  "className",
  "class_name",
  "tag",
  "tagName",
  "tag_name",
  "text",
  "relativeAnchor",
  "ocrFallback",
]);

const RELATIVE_ANCHOR_RELATION_SET: ReadonlySet<string> = new Set(RELATIVE_ANCHOR_RELATIONS);
const OCR_FALLBACK_MATCH_MODE_SET: ReadonlySet<string> = new Set(OCR_FALLBACK_MATCH_MODES);
const OCR_FALLBACK_REGION_SET: ReadonlySet<string> = new Set(OCR_FALLBACK_REGIONS);
const ALLOWED_RELATIVE_ANCHOR_KEYS: ReadonlySet<string> = new Set(["relation", "role", "name", "text"]);
const ALLOWED_OCR_FALLBACK_KEYS: ReadonlySet<string> = new Set(["text", "matchMode", "regionHint"]);

/** Target-binding / origin keys in an existing selector that a repair may never mutate or drop. */
const IMMUTABLE_SELECTOR_BINDING_KEYS: ReadonlySet<string> = new Set([
  "window",
  "app",
  "title",
  "host",
  "origin",
  "url",
  "uri",
  "href",
  "domain",
]);

/** Unambiguous UI selector-cue argument keys allowed in `patch.args`. */
const ALLOWED_REPAIR_ARG_SELECTOR_KEYS: ReadonlySet<string> = new Set([
  "selector",
  "targetId",
  "target_id",
  "control",
  "controlName",
  "control_name",
  "ariaLabel",
  "aria_label",
  "testId",
  "test_id",
  "cssSelector",
  "css_selector",
  "xpath",
  "role",
  "which",
  "label",
]);

const SELECTOR_URL_OR_SCHEME_RE =
  /[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'`(,=])(?:https?|wss?|ftp|file|javascript|data|ssh|mailto|win|mcp):/i;
const SELECTOR_HOST_ORIGIN_ASSIGN_RE =
  /(?:^|[;,&\s"'`({[])(?:host|origin|url|href|uri|domain|endpoint)\s*[:=]/i;

function isUiSelectorStep(step: WorkflowStep): boolean {
  if (step.tool === TOOLS.operate) return true;
  if (step.tool !== undefined) return false;
  return (
    step.tier === "accessibility" ||
    step.tier === "screenshot" ||
    (step.action !== undefined && OPERATE_ACTION_SET.has(step.action))
  );
}

function assertSafeSelectorCueString(value: string, label: string): void {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 400) {
    throw new Error(`Repair blocked: ${label} must be a non-empty UI selector string (<= 400 chars).`);
  }
  if (SELECTOR_URL_OR_SCHEME_RE.test(trimmed) || SELECTOR_HOST_ORIGIN_ASSIGN_RE.test(trimmed)) {
    throw new Error(
      `Repair blocked: ${label} may not introduce URLs, hosts, origins, or protocol targets.`,
    );
  }
}

function sanitizeRelativeAnchorCue(raw: unknown): RelativeAnchor {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error('Repair blocked: selector cue "relativeAnchor" must be a plain anchor object.');
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PARAM_NAMES.has(key) || !ALLOWED_RELATIVE_ANCHOR_KEYS.has(key)) {
      throw new Error(
        `Repair blocked: unsupported key "${key}" inside repairPatch.selector.relativeAnchor.`,
      );
    }
  }
  const rawName = rec["name"];
  if (typeof rawName !== "string") {
    throw new Error("Repair blocked: repairPatch.selector.relativeAnchor.name must be a string.");
  }
  assertSafeSelectorCueString(rawName, "repairPatch.selector.relativeAnchor.name");
  const relationRaw = rec["relation"] ?? "near";
  if (typeof relationRaw !== "string" || !RELATIVE_ANCHOR_RELATION_SET.has(relationRaw)) {
    throw new Error(
      `Repair blocked: invalid relation "${String(relationRaw)}" in repairPatch.selector.relativeAnchor.`,
    );
  }
  const out: RelativeAnchor = {
    relation: relationRaw as RelativeAnchor["relation"],
    name: rawName.trim().slice(0, 200),
  };
  if (rec["role"] !== undefined) {
    if (typeof rec["role"] !== "string") {
      throw new Error("Repair blocked: repairPatch.selector.relativeAnchor.role must be a string.");
    }
    assertSafeSelectorCueString(rec["role"], "repairPatch.selector.relativeAnchor.role");
    out.role = rec["role"].trim().slice(0, 80);
  }
  if (rec["text"] !== undefined) {
    if (typeof rec["text"] !== "string") {
      throw new Error("Repair blocked: repairPatch.selector.relativeAnchor.text must be a string.");
    }
    assertSafeSelectorCueString(rec["text"], "repairPatch.selector.relativeAnchor.text");
    out.text = rec["text"].trim().slice(0, 200);
  }
  return out;
}

function sanitizeOcrFallbackCue(raw: unknown): string | OcrFallbackCue {
  if (typeof raw === "string") {
    assertSafeSelectorCueString(raw, "repairPatch.selector.ocrFallback");
    return raw.trim().slice(0, 200);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      'Repair blocked: selector cue "ocrFallback" must be a string or { text, matchMode?, regionHint? }.',
    );
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PARAM_NAMES.has(key) || !ALLOWED_OCR_FALLBACK_KEYS.has(key)) {
      throw new Error(
        `Repair blocked: unsupported key "${key}" inside repairPatch.selector.ocrFallback.`,
      );
    }
  }
  const rawText = rec["text"];
  if (typeof rawText !== "string") {
    throw new Error("Repair blocked: repairPatch.selector.ocrFallback.text must be a string.");
  }
  assertSafeSelectorCueString(rawText, "repairPatch.selector.ocrFallback.text");
  const matchModeRaw = rec["matchMode"] ?? "case_insensitive";
  if (typeof matchModeRaw !== "string" || !OCR_FALLBACK_MATCH_MODE_SET.has(matchModeRaw)) {
    throw new Error(
      `Repair blocked: invalid matchMode "${String(matchModeRaw)}" in repairPatch.selector.ocrFallback.`,
    );
  }
  const out: OcrFallbackCue = {
    text: rawText.trim().slice(0, 200),
    matchMode: matchModeRaw as OcrFallbackCue["matchMode"],
  };
  if (rec["regionHint"] !== undefined) {
    if (typeof rec["regionHint"] !== "string" || !OCR_FALLBACK_REGION_SET.has(rec["regionHint"])) {
      throw new Error(
        `Repair blocked: invalid regionHint "${String(rec["regionHint"])}" in repairPatch.selector.ocrFallback.`,
      );
    }
    out.regionHint = rec["regionHint"] as OcrFallbackCue["regionHint"];
  }
  return out;
}

function extractSelectorArgsForPrompt(
  step: WorkflowStep,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  const allowName = isUiSelectorStep(step);
  for (const [k, v] of Object.entries(step.args)) {
    if (ALLOWED_REPAIR_ARG_SELECTOR_KEYS.has(k) || (allowName && k === "name")) {
      out[k] = v;
    }
  }
  return out;
}

export function formatStepRepairDiff(originalStep: WorkflowStep, patchedStep: WorkflowStep): string {
  const lines: string[] = [`step "${originalStep.id}" UI selector repair:`];
  const origSel = JSON.stringify(originalStep.selector ?? null);
  const nextSel = JSON.stringify(patchedStep.selector ?? null);
  if (origSel !== nextSel) {
    lines.push(`- selector: ${origSel}`);
    lines.push(`+ selector: ${nextSel}`);
  }
  const argKeys = new Set([...Object.keys(originalStep.args), ...Object.keys(patchedStep.args)]);
  for (const key of [...argKeys].sort((a, b) => a.localeCompare(b))) {
    const before = originalStep.args[key];
    const after = patchedStep.args[key];
    if (before !== after) {
      lines.push(`- args.${key}: ${JSON.stringify(before ?? null)}`);
      lines.push(`+ args.${key}: ${JSON.stringify(after ?? null)}`);
    }
  }
  return lines.join("\n");
}

export interface RepairInvocationConfig {
  readonly repairModel?: RepairModelFn;
  readonly endpointUrl?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly modelCallGate?: ModelCallGate;
  readonly dataRoutingPolicy?: DataRoutingPolicy;
  readonly exclusionPolicy?: ExclusionPolicy;
  readonly isSessionLocalOnly?: () => boolean;
  readonly home: string;
  readonly userName?: string;
  readonly workspaceDir: string;
  readonly fetchImpl: typeof fetch;
}

export async function invokeRepairModel(
  config: RepairInvocationConfig,
  ctx: RepairContext,
  options: {
    overrideRepairModel?: RepairModelFn;
    signal?: AbortSignal;
    sessionReadLocalOnly?: boolean;
    outsideText?: boolean;
    visualTaint?: boolean;
  } = {},
): Promise<Record<string, unknown>> {
  const fn = options.overrideRepairModel ?? config.repairModel;
  let rawResponse: unknown;
  if (fn) {
    rawResponse = await fn(ctx);
  } else if (config.endpointUrl) {
    const checked = classifyInferenceEndpoint(config.endpointUrl);
    if (!checked.ok) {
      throw new Error(`Repair endpoint refused: ${checked.reason}`);
    }
    const target = serverCallTarget({
      provider: "openai-compatible",
      preset: "custom",
      baseUrl: config.endpointUrl,
      model: config.model,
      apiKey: config.apiKey ?? "",
    });
    const leavesMachine = checked.leavesMachine || !isLocalOnlyLocality(target.locality);
    const taskId = `workflow_repair:${ctx.workflow.id}:${ctx.step.id}`;
    const carried = config.modelCallGate?.routingContext({
      taskId,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const effectiveExclusion =
      config.exclusionPolicy ??
      new ExclusionPolicy({ home: config.home, workspace: config.workspaceDir });
    const buckets: PrivacySignalBuckets = {
      paths: new Set<string>(carried?.paths ?? []),
      urls: new Set<string>(carried?.urls ?? []),
      apps: new Set<string>(carried?.apps ?? []),
      titles: new Set<string>(carried?.titles ?? []),
      dataKinds: new Set<string>(["workflow_repair", ...(carried?.dataKinds ?? [])]),
    };
    const sessionLocalOnly =
      config.isSessionLocalOnly?.() === true ||
      options.sessionReadLocalOnly === true ||
      buckets.dataKinds.has("local-only");
    if (sessionLocalOnly) {
      buckets.dataKinds.add("local-only");
    }
    collectOffMachinePrivacySignals(
      [ctx.workflow.name, ctx.workflow.description, ctx.step, ctx.failureReason],
      buckets,
      effectiveExclusion,
    );

    const provenance: ProvenanceClass[] = [ctx.workflow.provenanceClass];
    if (
      options.outsideText ||
      options.visualTaint ||
      ctx.workflow.imported === true ||
      ctx.workflow.provenanceClass === "imported"
    ) {
      provenance.push("outside_tainted");
    }

    if (leavesMachine) {
      if (sessionLocalOnly) {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason:
              "Session has read local-only data; workflow repair cannot leave this machine.",
            matchedRuleId: "session-local-only",
          },
          target.locality,
          target.provider,
        );
      }
      const effectiveRouting =
        config.dataRoutingPolicy ??
        new DataRoutingPolicy({ home: config.home, workspace: config.workspaceDir });
      await effectiveRouting.assertAllowedAsync({
        paths: [...buckets.paths],
        apps: [...buckets.apps],
        urls: [...buckets.urls],
        titles: [...buckets.titles],
        provenance,
        dataKinds: [...buckets.dataKinds],
        targetProvider: target.provider,
        targetLocality: target.locality,
      });
      const exclViolation = findExclusionPolicyViolation(buckets, effectiveExclusion);
      if (exclViolation) {
        throw new DataRoutingPolicyViolationError(
          {
            allowed: false,
            mode: "local-only",
            reason: exclViolation.reason,
            matchedRuleId: "exclusion-policy",
          },
          target.locality,
          target.provider,
        );
      }
      if (!config.modelCallGate) {
        throw noGateRefusal(target);
      }
    }

    let permit: ModelCallPermit | null = null;
    if (config.modelCallGate) {
      permit = await config.modelCallGate.open({
        taskId,
        purpose: "side-question",
        target,
        dataKinds: [...buckets.dataKinds],
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }

    const rawUserPayload = JSON.stringify({
      workflowName: ctx.workflow.name,
      stepIndex: ctx.stepIndex,
      step: {
        id: ctx.step.id,
        tier: ctx.step.tier,
        ...(ctx.step.tool !== undefined ? { tool: ctx.step.tool } : {}),
        ...(ctx.step.action !== undefined ? { action: ctx.step.action } : {}),
        ...(ctx.step.selector !== undefined ? { selector: ctx.step.selector } : {}),
        args: extractSelectorArgsForPrompt(ctx.step),
      },
      failureReason: ctx.failureReason,
    });
    const systemContent = leavesMachine
      ? scrubTextForCloud(REPAIR_SYSTEM_PROMPT, new Map(), config.home, config.userName)
      : REPAIR_SYSTEM_PROMPT;
    const userContent = leavesMachine
      ? scrubTextForCloud(rawUserPayload, new Map(), config.home, config.userName)
      : withoutSecrets(rawUserPayload);

    const url = `${checked.apiBaseUrl}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (config.apiKey) headers["Authorization"] = `Bearer ${config.apiKey}`;
    const baseBody = {
      model: config.model,
      messages: [
        {
          role: "system",
          content: systemContent,
        },
        {
          role: "user",
          content: userContent,
        },
      ],
      temperature: 0,
      max_tokens: 512,
      stream: false,
    };
    const reqSignal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
      : AbortSignal.timeout(15_000);
    try {
      let res = await config.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...baseBody,
          chat_template_kwargs: { enable_thinking: false },
        }),
        signal: reqSignal,
      });
      if (!res.ok && (res.status === 400 || res.status === 422)) {
        const errBody = await res.text().catch(() => "");
        if (
          /chat_template_kwargs|enable_thinking|extra_body|unknown[\s_-]*field|unrecognized|additional[\s_-]*propert|extra_forbidden|unexpected[\s_-]*field/i.test(
            errBody,
          )
        ) {
          res = await config.fetchImpl(url, {
            method: "POST",
            headers,
            body: JSON.stringify(baseBody),
            signal: reqSignal,
          });
        }
      }
      if (!res.ok) {
        throw new Error(`Repair endpoint returned HTTP ${res.status}.`);
      }
      const data = (await res.json()) as {
        choices?: { message?: { content?: unknown } }[];
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      rawResponse = data?.choices?.[0]?.message?.content ?? "";
      permit?.settle({
        ok: true,
        inputTokens:
          typeof data?.usage?.prompt_tokens === "number" ? data.usage.prompt_tokens : undefined,
        outputTokens:
          typeof data?.usage?.completion_tokens === "number"
            ? data.usage.completion_tokens
            : undefined,
        estimated: data?.usage?.prompt_tokens === undefined,
      });
    } catch (error) {
      permit?.settle({ ok: false, error, stopped: options.signal?.aborted === true });
      throw error;
    }
  } else {
    throw new Error("No repair model or endpoint configured.");
  }

  if (typeof rawResponse === "object" && rawResponse !== null && !Array.isArray(rawResponse)) {
    return rawResponse as Record<string, unknown>;
  }
  const cleaned = sanitizeVisionOutput(String(rawResponse ?? ""));
  const jsonBlock = cleaned.match(/\{[\s\S]*\}/)?.[0] ?? cleaned;
  const parsed: unknown = JSON.parse(jsonBlock);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Repair response was not a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function applyValidatedRepairPatch(
  workflow: WorkflowSpec,
  step: WorkflowStep,
  patch: Record<string, unknown>,
): WorkflowStep {
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_PARAM_NAMES.has(key)) {
      throw new Error(`Repair blocked: forbidden key "${key}".`);
    }
  }
  // Preserve F17e ReDoS rejection before the selector-only key allowlist rejects `expectedOutputPattern`.
  if (typeof patch["expectedOutputPattern"] === "string") {
    compileSafeRegex(patch["expectedOutputPattern"], "repairPatch.expectedOutputPattern");
  }
  if (typeof patch["capability"] === "string") {
    if (!workflow.requiredCapabilities.includes(patch["capability"])) {
      throw new Error(
        `Repair blocked: capability "${patch["capability"]}" exceeds workflow ceiling [${workflow.requiredCapabilities.join(", ")}].`,
      );
    }
  }

  assertBundleClean(patch, "repairPatch");

  for (const key of Object.keys(patch)) {
    if (!ALLOWED_REPAIR_PATCH_TOP_KEYS.has(key)) {
      throw new Error(
        `Repair blocked: only UI selector cues may be patched ("${key}" mutation is forbidden).`,
      );
    }
  }

  let nextSelector: WorkflowStep["selector"] = step.selector;
  let selectorUpdated = false;
  if (Object.hasOwn(patch, "selector") && patch["selector"] !== undefined) {
    const rawSelector = patch["selector"];
    const origSelStr = typeof step.selector === "string" ? step.selector.trim() : "";
    const origSelObj =
      typeof step.selector === "object" && step.selector !== null && !Array.isArray(step.selector)
        ? (step.selector as Record<string, unknown>)
        : null;

    if (typeof rawSelector === "string") {
      if (/^(?:win|mcp):/i.test(origSelStr)) {
        throw new Error(
          "Repair blocked: cannot replace a target window or MCP selector binding.",
        );
      }
      if (origSelObj) {
        for (const origKey of Object.keys(origSelObj)) {
          if (IMMUTABLE_SELECTOR_BINDING_KEYS.has(origKey.toLowerCase())) {
            throw new Error(
              `Repair blocked: cannot drop immutable target/origin selector field "${origKey}".`,
            );
          }
        }
      }
      assertSafeSelectorCueString(rawSelector, "repairPatch.selector");
      nextSelector = rawSelector.trim();
      selectorUpdated = true;
    } else if (
      typeof rawSelector === "object" &&
      rawSelector !== null &&
      !Array.isArray(rawSelector)
    ) {
      const sanitizedSel: Record<string, unknown> = {};
      let cueCount = 0;
      for (const [k, v] of Object.entries(rawSelector as Record<string, unknown>)) {
        if (FORBIDDEN_PARAM_NAMES.has(k)) {
          throw new Error(`Repair blocked: forbidden selector key "${k}".`);
        }
        const lowerK = k.toLowerCase();
        if (IMMUTABLE_SELECTOR_BINDING_KEYS.has(lowerK)) {
          if (origSelObj && Object.hasOwn(origSelObj, k) && origSelObj[k] === v) {
            if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
              sanitizedSel[k] = v;
            }
            continue;
          }
          throw new Error(
            `Repair blocked: immutable target/origin selector field "${k}" cannot be mutated.`,
          );
        }
        if (!ALLOWED_SELECTOR_CUE_KEYS.has(k)) {
          throw new Error(
            `Repair blocked: non-selector key "${k}" is forbidden in repairPatch.selector.`,
          );
        }
        if (k === "relativeAnchor") {
          sanitizedSel[k] = sanitizeRelativeAnchorCue(v);
          cueCount += 1;
          continue;
        }
        if (k === "ocrFallback") {
          sanitizedSel[k] = sanitizeOcrFallbackCue(v);
          cueCount += 1;
          continue;
        }
        if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
          throw new Error(
            `Repair blocked: selector cue "${k}" must be a primitive string, number, or boolean.`,
          );
        }
        if (typeof v === "string") {
          assertSafeSelectorCueString(v, `repairPatch.selector.${k}`);
          sanitizedSel[k] = v.trim();
        } else {
          sanitizedSel[k] = v;
        }
        cueCount += 1;
      }
      if (cueCount === 0) {
        throw new Error("Repair blocked: selector object must include at least one UI selector cue.");
      }
      // Preserve immutable target-binding fields from the original step selector so repair
      // cannot unbind a step from its original window, app, host, or origin.
      if (origSelObj) {
        for (const [origKey, origVal] of Object.entries(origSelObj)) {
          if (
            IMMUTABLE_SELECTOR_BINDING_KEYS.has(origKey.toLowerCase()) &&
            !Object.hasOwn(sanitizedSel, origKey) &&
            (typeof origVal === "string" ||
              typeof origVal === "number" ||
              typeof origVal === "boolean")
          ) {
            sanitizedSel[origKey] = origVal;
          }
        }
      }
      nextSelector = sanitizedSel;
      selectorUpdated = true;
    } else {
      throw new Error("Repair blocked: selector must be a string or UI selector cue object.");
    }
  }

  let mergedArgs = step.args;
  let argsUpdated = false;
  if (Object.hasOwn(patch, "args") && patch["args"] !== undefined) {
    if (typeof patch["args"] !== "object" || patch["args"] === null || Array.isArray(patch["args"])) {
      throw new Error("Repair blocked: args patch must be a plain object.");
    }
    const allowNameArg = isUiSelectorStep(step);
    const nextArgs: Record<string, string | number | boolean> = { ...step.args };
    let patchedArgCount = 0;
    for (const [k, v] of Object.entries(patch["args"] as Record<string, unknown>)) {
      if (FORBIDDEN_PARAM_NAMES.has(k)) {
        throw new Error(`Repair blocked: forbidden argument key "${k}".`);
      }
      const allowedKey =
        ALLOWED_REPAIR_ARG_SELECTOR_KEYS.has(k) || (allowNameArg && k === "name");
      if (!allowedKey) {
        throw new Error(
          `Repair blocked: non-selector argument "${k}" cannot be mutated by workflow repair.`,
        );
      }
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        throw new Error(
          `Repair blocked: selector argument "${k}" must be a string, number, or boolean.`,
        );
      }
      if (typeof v === "string") {
        assertSafeSelectorCueString(v, `repairPatch.args.${k}`);
        nextArgs[k] = v.trim();
      } else {
        nextArgs[k] = v;
      }
      patchedArgCount += 1;
    }
    if (patchedArgCount > 0) {
      mergedArgs = nextArgs;
      argsUpdated = true;
    }
  }

  if (!selectorUpdated && !argsUpdated) {
    throw new Error("Repair blocked: patch contained no UI selector cue changes.");
  }

  const merged = {
    ...step,
    ...(selectorUpdated ? { selector: nextSelector } : {}),
    ...(argsUpdated ? { args: mergedArgs } : {}),
  };
  return WorkflowStepSchema.parse(merged);
}
