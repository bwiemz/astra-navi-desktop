import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { remoteVerdict } from "../fleetRules.ts";
import { isGitControlPath, isInGitControlArea } from "../gitRepoSafety.ts";
import { operateVerdict } from "../operateRules.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import {
  BROAD_REASON,
  canonical,
  GIT_CONTROL_REASON,
  hasShellExpansion,
  isBroadPath,
  isInside,
  isPrivatePath,
  isSamePath,
  isSensitivePath,
  resolvePath,
  SENSITIVE_REASON,
} from "../riskRules.ts";
import { isHiddenHomePath } from "../riskRules/pathRiskRules.ts";
import { HIDDEN_HOME_REASON } from "../riskRules/shared.ts";
import {
  BRAIN_RETRY_ASK,
  isBrainPart,
  REPAIR_AFTER_OUTSIDE_TEXT_ASK,
} from "../selfRepair/chatControl.ts";
import {
  commandTargetsImmutableFormalSpec,
  IMMUTABLE_SPEC_BLOCK_REASON,
  isImmutableFormalSpecPath,
} from "../tapProofTickets.ts";
import {
  commandVerdict,
  lookReason,
  onAnotherMachine,
  saveSummary,
  visualTaintReason,
} from "./commandPolicy.ts";
import { stringField } from "./requestsAndState.ts";
import { isSelfRefusedRepairPart } from "./sequenceAndIfc.ts";
import {
  AWAY_DEVICE_REASON,
  hasRlmKernelSandbox,
  MAX_CLIPBOARD_CHARS,
  TOOLS_DEF,
} from "./toolsAndSets.ts";
import type { PolicyContext, Verdict } from "./types.ts";

/** First half of `evaluateRuleVerdict` tool cases; returns `undefined` when not handled here. */
export async function evaluateRuleVerdictPartA(
  toolName: string,
  input: unknown,
  context: PolicyContext,
  effectiveContext: PolicyContext,
  visualTainted: boolean,
): Promise<Verdict | undefined> {
  switch (toolName) {
    case TOOLS_DEF.readFile: {
      const raw = stringField(input, "path");
      if (!raw) return { decision: "ask", sensitive: false, reason: "No file path was given." };
      const target = await resolvePath(raw, effectiveContext);
      if (isNetworkPath(target)) return onAnotherMachine();
      if (
        isImmutableFormalSpecPath(raw, effectiveContext.workspace) ||
        isImmutableFormalSpecPath(target, effectiveContext.workspace)
      ) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
        };
      }
      if (isPrivatePath(target, effectiveContext)) {
        return { decision: "ask", sensitive: true, reason: SENSITIVE_REASON };
      }
      if (
        (await isHiddenHomePath(raw, effectiveContext)) ||
        (await isHiddenHomePath(target, effectiveContext))
      ) {
        return { decision: "ask", sensitive: true, reason: HIDDEN_HOME_REASON };
      }
      return { decision: "allow" };
    }
    case TOOLS_DEF.rlmPythonRepl: {
      if (effectiveContext.locked === true) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: "The encrypted vault is locked; unlock before running the RLM Python REPL.",
        };
      }
      if (effectiveContext.handsOff === true) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: '"Hands off the controls" is switched on; turn it off before running the RLM Python REPL.',
        };
      }
      if (effectiveContext.away) {
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: AWAY_DEVICE_REASON,
        };
      }
      if (!hasRlmKernelSandbox()) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason:
            "Linux bubblewrap (bwrap) OS kernel confinement is unavailable on this host; confirm before running the bounded subprocess RLM Python REPL.",
        };
      }
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(effectiveContext, "running the sandboxed RLM Python REPL"),
        };
      }
      const rawFiles =
        typeof input === "object" &&
        input !== null &&
        Array.isArray((input as Record<string, unknown>)["files"])
          ? ((input as Record<string, unknown>)["files"] as unknown[])
          : [];
      for (const item of rawFiles) {
        if (typeof item !== "string" || !item.trim()) continue;
        const target = await resolvePath(item, effectiveContext);
        if (isNetworkPath(target)) return onAnotherMachine();
        if (
          isPrivatePath(target, effectiveContext) ||
          (await isHiddenHomePath(item, effectiveContext)) ||
          (await isHiddenHomePath(target, effectiveContext))
        ) {
          return { decision: "ask", sensitive: true, rememberable: false, reason: SENSITIVE_REASON };
        }
      }
      return { decision: "allow" };
    }
    case TOOLS_DEF.writeFile: {
      const raw = stringField(input, "path");
      if (!raw) return { decision: "ask", sensitive: false, reason: "No file path was given." };
      const target = await resolvePath(raw, effectiveContext);
      if (isNetworkPath(target)) return onAnotherMachine();
      if (
        isImmutableFormalSpecPath(raw, effectiveContext.workspace) ||
        isImmutableFormalSpecPath(target, effectiveContext.workspace)
      ) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
        };
      }
      if (
        isPrivatePath(target, effectiveContext) ||
        (await isHiddenHomePath(raw, effectiveContext)) ||
        (await isHiddenHomePath(target, effectiveContext))
      )
        return {
          decision: "ask",
          sensitive: true,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: isPrivatePath(target, effectiveContext) ? SENSITIVE_REASON : HIDDEN_HOME_REASON,
        };
      if (isGitControlPath(raw) || (await isInGitControlArea(target))) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTainted
            ? `${GIT_CONTROL_REASON}\n${visualTaintReason(effectiveContext, `writing file "${target}"`)}`
            : GIT_CONTROL_REASON,
          summary: await saveSummary(target, stringField(input, "content") ?? ""),
        };
      }
      for (const file of effectiveContext.protectedFiles ?? []) {
        if (isSamePath(target, file)) {
          return {
            decision: "ask",
            sensitive: visualTainted,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: "This file is her Deck Log, which she normally only adds single lines to.",
          };
        }
      }
      if (isInside(target, await canonical(effectiveContext.workspace))) {
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, `writing file "${target}"`),
          };
        }
        return { decision: "allow" };
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, `writing file "${target}"`)
          : "This file is outside AI-chan's own folder.",
        summary: await saveSummary(target, stringField(input, "content") ?? ""),
      };
    }
    case TOOLS_DEF.activateSkill: {
      const action = stringField(input, "action") ?? "activate";
      if (action === "list") {
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, "listing SKILL.md metadata"),
          };
        }
        return { decision: "allow" };
      }
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason:
          "Activating a SKILL.md loads external instructions as untrusted tainted reference data (never grants tool permissions).",
      };
    }
    case TOOLS_DEF.runCommand: {
      const rawCommandText = stringField(input, "command") ?? "";
      if (commandTargetsImmutableFormalSpec(rawCommandText, effectiveContext.workspace)) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          commandRisk: "sensitive",
          reason: IMMUTABLE_SPEC_BLOCK_REASON,
        };
      }
      const verdict = await commandVerdict(rawCommandText, effectiveContext);
      if (visualTainted) {
        if (verdict.decision === "allow") {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            commandRisk: "plain",
            reason: visualTaintReason(effectiveContext, "running any shell command"),
          };
        }
        return { ...verdict, sensitive: true, rememberable: false };
      }
      return verdict;
    }
    case TOOLS_DEF.research:
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, "sending an outbound research query")
          : effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation. The question below will be sent out in searches, so check it holds nothing private."
            : "External MCP tool descriptions are loaded on this turn. The question below will be sent out in searches, so check it holds nothing private.",
      };
    case TOOLS_DEF.operate:
      return operateVerdict(input, effectiveContext);
    case TOOLS_DEF.remote: {
      const sending =
        stringField(input, "action") === "send_file" ? stringField(input, "local") : null;
      if (sending?.trim() && isNetworkPath(await resolvePath(sending, effectiveContext))) {
        return onAnotherMachine();
      }
      const verdict = await remoteVerdict(input, effectiveContext, {
        commandIsExact: (command) => !hasShellExpansion(command),
        localFile: async (path) => {
          const resolved = await resolvePath(path, effectiveContext);
          const isPrivate =
            isPrivatePath(resolved, effectiveContext) ||
            (await isHiddenHomePath(path, effectiveContext)) ||
            (await isHiddenHomePath(resolved, effectiveContext));
          const size = await stat(resolved).then(
            (file) => (file.isFile() ? file.size : null),
            () => null,
          );
          let text: string | null = null;
          if (!isPrivate && size !== null && size <= 200_000) {
            const bytes = await readFile(resolved).catch(() => null);
            if (bytes && !bytes.includes(0)) {
              text = bytes.toString("utf8");
            }
          }
          return { private: isPrivate, size, text };
        },
        ...(effectiveContext.remoteLook ? { look: effectiveContext.remoteLook } : {}),
      });
      if (
        verdict.decision === "ask" &&
        stringField(input, "action") === "fetch_file" &&
        isGitControlPath(basename(stringField(input, "path") ?? ""))
      ) {
        return {
          ...verdict,
          sensitive: true,
          rememberable: false,
          reason: `${verdict.reason}\n${GIT_CONTROL_REASON}`,
        };
      }
      if (visualTainted) {
        if (verdict.decision === "allow") {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, "running a remote outbound action"),
          };
        }
        return { ...verdict, sensitive: true, rememberable: false };
      }
      return verdict;
    }
    case TOOLS_DEF.phone: {
      const action = stringField(input, "action");
      if (action === "list") return { decision: "allow" };
      if (action === "ring") {
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, "contacting your phone"),
          };
        }
        return { decision: "allow" };
      }
      if (action === "send_file") {
        const raw = stringField(input, "path");
        const target = raw ? await resolvePath(raw, effectiveContext) : null;
        if (target !== null && isNetworkPath(target)) return onAnotherMachine();
        if (
          target !== null &&
          (isPrivatePath(target, effectiveContext) ||
            (raw ? await isHiddenHomePath(raw, effectiveContext) : false) ||
            (await isHiddenHomePath(target, effectiveContext)))
        ) {
          return {
            decision: "ask",
            sensitive: true,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: SENSITIVE_REASON,
          };
        }
      }
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, "sending content to your phone")
          : effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is what you want sent to your phone."
            : "External MCP tool descriptions are loaded on this turn, so check this is what you want sent to your phone.",
      };
    }
    case TOOLS_DEF.borrowPhoneCamera: {
      if (effectiveContext.away) {
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: AWAY_DEVICE_REASON,
        };
      }
      const purpose = stringField(input, "purpose") ?? "snapshot";
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(
            effectiveContext,
            `borrowing your phone's camera (${purpose})`,
          ),
        };
      }
      const phone = stringField(input, "phone");
      return {
        decision: "ask",
        sensitive: false,
        rememberable: false,
        reason: "Borrowing your phone's camera captures a single live frame from your paired phone.",
        summary: {
          title: "Borrow phone camera?",
          detail: `Purpose: ${purpose}${phone ? ` (phone: ${phone})` : ""}`,
          note: "Only a single bounded frame is requested; nothing is stored without your action.",
        },
      };
    }
    case TOOLS_DEF.tidyStorage:
      return {
        decision: "ask",
        sensitive: false,
        reason:
          "This deletes the brain models she is not using and the voice designer. All of it can be downloaded again later.",
      };
    case TOOLS_DEF.repairPart: {
      const action = stringField(input, "action") ?? "";
      const part = stringField(input, "part");
      const found = effectiveContext.repairPart?.(part);
      const brain = found === undefined ? isBrainPart(part) : found?.key === "brain";
      if (isSelfRefusedRepairPart(toolName, input, effectiveContext)) return { decision: "allow" };
      if (action === "retry" && brain) {
        return { decision: "ask", sensitive: false, rememberable: false, reason: BRAIN_RETRY_ASK };
      }
      if (
        effectiveContext.readOutsideText === true ||
        effectiveContext.visualTaint === true ||
        effectiveContext.audioTaint === true ||
        effectiveContext.mcpTaint === true ||
        effectiveContext.mcpSchemasOffered === true ||
        effectiveContext.contextPulseTaint === true
      ) {
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason: REPAIR_AFTER_OUTSIDE_TEXT_ASK,
        };
      }
      return { decision: "allow" };
    }
    case TOOLS_DEF.lookAtScreen:
      if (stringField(input, "when") === "earlier") return { decision: "allow" };
      if (effectiveContext.maySeeScreen) return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: lookReason(effectiveContext.pictureModel?.() ?? "here"),
      };
    case TOOLS_DEF.windows:
      if (stringField(input, "action") !== "close") return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: "Unsaved work in that window could be lost.",
      };
    case TOOLS_DEF.clipboard:
      if (stringField(input, "action") === "read") {
        return {
          decision: "ask",
          sensitive: false,
          reason: "The clipboard may hold something private, like a password you just copied.",
        };
      }
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      if (
        effectiveContext.readOutsideText &&
        (stringField(input, "text") ?? "").length > MAX_CLIPBOARD_CHARS
      ) {
        throw new Error(
          `That is too long to copy now (${MAX_CLIPBOARD_CHARS} characters at most once you have read outside text). Save it to a file with write_file instead.`,
        );
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: visualTainted
          ? visualTaintReason(effectiveContext, "writing text to your clipboard")
          : effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is what you want to paste."
            : "External MCP tool descriptions are loaded on this turn, so check this is what you want to paste.",
      };
    case TOOLS_DEF.findFiles: {
      const home = context.home ?? homedir();
      const rawFolder = stringField(input, "folder")?.trim() || home;
      const folder = await resolvePath(rawFolder, context);
      if (isNetworkPath(folder)) return onAnotherMachine();
      if (isPrivatePath(folder, context)) {
        return { decision: "ask", sensitive: true, reason: SENSITIVE_REASON };
      }
      if (
        (await isHiddenHomePath(rawFolder, context)) ||
        (await isHiddenHomePath(folder, context))
      ) {
        return { decision: "ask", sensitive: true, reason: HIDDEN_HOME_REASON };
      }
      if (isInside(folder, await canonical(home))) return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: false,
        reason: "This folder is outside your home folder.",
      };
    }
    case TOOLS_DEF.batchOrganize: {
      const home = effectiveContext.home ?? homedir();
      const rawDir = stringField(input, "directory")?.trim();
      const scope = stringField(input, "scope")?.trim();
      const rawTarget = rawDir
        ? rawDir
        : scope === "screenshots"
          ? join(home, "Pictures", "Screenshots")
          : join(home, "Downloads");
      if (!rawTarget || rawTarget.includes("\0")) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: "No valid folder path was given for batch_organize.",
        };
      }
      const target = await resolvePath(rawTarget, effectiveContext);
      if (isNetworkPath(target)) return onAnotherMachine();
      if (
        isSensitivePath(target) ||
        isPrivatePath(target, effectiveContext) ||
        (await isHiddenHomePath(rawTarget, effectiveContext)) ||
        (await isHiddenHomePath(target, effectiveContext))
      ) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason:
            isSensitivePath(target) || isPrivatePath(target, effectiveContext)
              ? SENSITIVE_REASON
              : HIDDEN_HOME_REASON,
        };
      }
      if (isBroadPath(target, home)) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: BROAD_REASON,
        };
      }
      if (isGitControlPath(rawTarget) || (await isInGitControlArea(target))) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: GIT_CONTROL_REASON,
        };
      }
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(effectiveContext, `organizing files in "${target}"`),
        };
      }
      return {
        decision: "ask",
        sensitive: false,
        reason: `Organize files inside "${target}" into category subfolders.`,
      };
    }
    default:
      return undefined;
  }
}
