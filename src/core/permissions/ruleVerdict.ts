import {
  extractPolicyRequestPaths,
  RequestPathDepthError,
} from "../capabilityGrants.ts";
import { replaceInternalCaptain } from "../characterLayer.ts";
import { isGitControlPath, isInGitControlArea } from "../gitRepoSafety.ts";
import { isCodeRunTestsToolName } from "../ideBridge.ts";
import { planMission } from "../missionPlan.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import {
  buildActionPreview,
  GIT_CONTROL_REASON,
  isAllowedWeatherPlace,
  isPlainWebAddress,
  isPrivatePath,
  isSensitivePath,
  resolvePath,
  SENSITIVE_REASON,
  WEB_REASON,
} from "../riskRules.ts";
import { isHiddenHomePath } from "../riskRules/pathRiskRules.ts";
import { HIDDEN_HOME_REASON } from "../riskRules/shared.ts";
import { describeCheck, describeCondition, makeOrder } from "../standingOrders.ts";
import { parseWatchUntil } from "../watchDeadline.ts";
import { commandVerdict, onAnotherMachine, runsWithoutAskingImpl, visualTaintReason } from "./commandPolicy.ts";
import {
  changesSomething,
  describePlan,
  missionNote,
  missionRequest,
  missionToPin,
  missionToResume,
  missionWantsUnpin,
  orderRequest,
  settledMissions,
  settledOrders,
  settledWatches,
  stringField,
} from "./requestsAndState.ts";
import { evaluateRuleVerdictPartA } from "./ruleVerdictPartA.ts";
import {
  ALWAYS_ALLOWED,
  AWAY_DEVICE_REASON,
  TOOLS_DEF,
  UNKNOWN_ADDRESS_REASON,
} from "./toolsAndSets.ts";
import type { PolicyContext, Verdict } from "./types.ts";

/** What the rules say about a call by itself, whatever came before it. */
export async function evaluateRuleVerdict(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<Verdict> {
  if (context.locked === true && changesSomething(toolName, input)) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: "The encrypted vault is locked; unlock before running actions that change state.",
    };
  }
  if (
    context.away &&
    (toolName === TOOLS_DEF.listenToPc ||
      toolName === TOOLS_DEF.lookAtScreen ||
      toolName === TOOLS_DEF.notifications ||
      toolName === TOOLS_DEF.ideContext ||
      toolName === TOOLS_DEF.browserTab)
  ) {
    return {
      decision: "ask",
      sensitive: false,
      reason: AWAY_DEVICE_REASON,
    };
  }

  const visualTainted =
    context.visualTaint === true || context.sight?.isVisuallyTainted() === true;
  const effectiveContext: PolicyContext =
    visualTainted && (!context.readOutsideText || !context.visualTaint)
      ? { ...context, readOutsideText: true, visualTaint: true }
      : context;

  if (visualTainted && toolName === TOOLS_DEF.webSearch) {
    return {
      decision: "ask",
      sensitive: true,
      rememberable: false,
      reason: visualTaintReason(effectiveContext, "sending an outbound web search"),
    };
  }
  if (visualTainted && toolName === TOOLS_DEF.weather) {
    const place = stringField(input, "place") ?? "";
    if (!isAllowedWeatherPlace(place, effectiveContext.weatherAllowedPlaces)) {
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: visualTaintReason(
          effectiveContext,
          `sending an outbound weather geocoder lookup for "${place}"`,
        ),
      };
    }
  }

  if (ALWAYS_ALLOWED.has(toolName)) return { decision: "allow" };

  const partA = await evaluateRuleVerdictPartA(
    toolName,
    input,
    context,
    effectiveContext,
    visualTainted,
  );
  if (partA !== undefined) return partA;

  switch (toolName) {
    case TOOLS_DEF.reminders:
    case TOOLS_DEF.missions: {
      if (toolName === TOOLS_DEF.missions && missionToResume(input) !== null) {
        if (context.away) {
          throw new Error(
            replaceInternalCaptain(
              "A stopped mission is taken up again at the PC only. Tell Captain to ask for it there.",
              context.userAddress,
            ),
          );
        }
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason:
            "It stopped at a step that failed, was refused or was cut off. Taking it up runs or asks about that step again.",
        };
      }
      if (toolName === TOOLS_DEF.missions && missionToPin(input) !== null) {
        if (context.away) {
          throw new Error(
            replaceInternalCaptain(
              "Pinning a mission for devices can only be done at the PC. Tell Captain to do it there.",
              context.userAddress,
            ),
          );
        }
        return {
          decision: "ask",
          sensitive: false,
          rememberable: false,
          reason:
            "Sharing this mission lets your signed-in devices see only this mission's thread, step status, sanitized outputs, and approval cards (never your desktop chat or screen).",
          summary: {
            title: "Share this mission with your devices?",
            detail: missionToPin(input) ?? "",
            note: "Only one mission can be pinned at a time. You can unpin it anytime at the PC.",
          },
        };
      }
      if (toolName === TOOLS_DEF.missions && missionWantsUnpin(input)) {
        if (context.away) {
          throw new Error(
            replaceInternalCaptain(
              "Unpinning a mission from devices can only be done at the PC. Tell Captain to do it there.",
              context.userAddress,
            ),
          );
        }
        if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
          return { decision: "allow" };
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want."
            : "External MCP tool descriptions are loaded on this turn, so check this is something you want.",
        };
      }
      if (toolName === TOOLS_DEF.missions && missionNote(input) !== null) {
        if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
          return { decision: "allow" };
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: effectiveContext.readOutsideText
            ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want."
            : "External MCP tool descriptions are loaded on this turn, so check this is something you want.",
        };
      }
      const undo =
        stringField(input, "cancel") ||
        stringField(input, "stop") ||
        (stringField(input, "move") ?? "").trim() ||
        null;
      if (!undo || (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)) {
        return { decision: "allow" };
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: effectiveContext.readOutsideText
          ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want."
          : "External MCP tool descriptions are loaded on this turn, so check this is something you want.",
      };
    }
    case TOOLS_DEF.keepWatch: {
      const made = makeOrder(orderRequest(input), context.machines?.() ?? [], new Date());
      if ("problem" in made) return { decision: "allow" };
      const { order } = made;
      if (
        order.check.kind === "command" &&
        order.check.where === "here" &&
        // One that is not known yet is put to the user: it is judged again before every look.
        (await runsWithoutAskingImpl(order.check.command, context)) === false
      ) {
        return { decision: "allow" };
      }
      if (typeof input === "object" && input !== null) settledOrders.set(input, order);
      const summary = {
        title: "Let her keep watch on this?",
        detail: `${order.everyMinutes === 1 ? "Every minute" : `Every ${order.everyMinutes} minutes`} she will ${describeCheck(order.check)},\nand tell you when ${describeCondition(order)}${order.repeat ? ", each time it does" : ""}.`,
        note: `For: "${order.title}"`,
      };
      const ends = order.repeat
        ? "It stops by itself after a week."
        : "It stops by itself once it has told you, or after a week.";
      if (order.check.kind === "address") {
        const { address } = order.check;
        const unknown = context.isKnownAddress ? !context.isKnownAddress(address) : false;
        return {
          decision: "ask",
          sensitive: effectiveContext.readOutsideText === true || unknown,
          rememberable: false,
          reason: [
            `Each time, the whole address is sent to that server, so check that nothing in it is private. She learns only whether it answered. ${ends}`,
            isPlainWebAddress(address) ? null : "This address is on your own computer or network.",
            unknown ? UNKNOWN_ADDRESS_REASON : null,
            effectiveContext.readOutsideText
              ? "She has read a web page, a file or a program's output in this conversation, so check this is something you asked for."
              : null,
          ]
            .filter(Boolean)
            .join("\n"),
          summary,
        };
      }
      return {
        decision: "ask",
        sensitive: false,
        rememberable: false,
        reason: `It only looks. ${ends} You can ask her to list or cancel it.`,
        summary,
      };
    }
    case TOOLS_DEF.watchBuild: {
      if (typeof input === "object" && input !== null) settledWatches.delete(input);
      const until =
        typeof input === "object" && input !== null ? (input as { until?: unknown }).until : "";
      if (typeof until === "string" && until.trim() !== "") {
        if (!parseWatchUntil(until.trim(), new Date()).ok) return { decision: "allow" };
      }
      const preview = await context.buildWatchPreview?.(input);
      if (preview?.kind !== "ready" || (!preview.needsApproval && !preview.needsUbtApproval)) {
        return { decision: "allow" };
      }
      if (typeof input === "object" && input !== null) settledWatches.set(input, preview);
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason:
          "Watching reads this project's build logs, its git branch name and UnrealBuildTool's log, and nothing else.",
        summary: {
          title: "Let her watch this project's builds?",
          detail: `Read-only: ${preview.projectName}'s build logs, its git branch name, and UnrealBuildTool's log.`,
          note: preview.projectDir,
        },
      };
    }
    case TOOLS_DEF.planMission: {
      const made = planMission(
        missionRequest(input),
        context.machines?.() ?? [],
        new Date(),
        context.userAddress,
      );
      if ("problem" in made) return { decision: "allow" };
      if (context.away && made.mission.pinnedToDevices) {
        throw new Error(
          replaceInternalCaptain(
            "Only a mission planned at the PC can be pinned to devices. Tell Captain to pin it at the PC.",
            context.userAddress,
          ),
        );
      }
      if (typeof input === "object" && input !== null) settledMissions.set(input, made.mission);
      return {
        decision: "ask",
        sensitive: false,
        rememberable: false,
        reason:
          "She will carry this out step by step, also while you are away or she has been restarted. A step that changes something is put to you again, with its command, when she reaches it.",
        summary: {
          title: "Let her take on this mission?",
          detail: describePlan(made.mission),
          note: null,
        },
      };
    }
    case TOOLS_DEF.startMission: {
      const verdict = await commandVerdict(stringField(input, "command") ?? "", effectiveContext);
      if (visualTainted) {
        if (verdict.decision === "allow") {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            commandRisk: "plain",
            reason: visualTaintReason(effectiveContext, "starting a background shell command"),
          };
        }
        return { ...verdict, sensitive: true, rememberable: false };
      }
      return verdict;
    }
    case TOOLS_DEF.spawnScout: {
      if (effectiveContext.locked) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: "Vault is locked; read-only scouts cannot run until unlocked.",
        };
      }
      return { decision: "allow" };
    }
    case TOOLS_DEF.spawnIsolatedWorker: {
      const cmd = stringField(input, "command") ?? "";
      const title = stringField(input, "title") ?? "Isolated worktree worker";
      if (effectiveContext.away) {
        throw new Error(
          replaceInternalCaptain(
            "Isolated write workers can only be started at the PC. Tell Captain to ask for it there.",
            effectiveContext.userAddress,
          ),
        );
      }
      const actionPreview = buildActionPreview(TOOLS_DEF.runCommand, { command: cmd });
      return {
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason:
          "Runs a mutating command inside an isolated git worktree (and bubblewrap sandbox on Linux when available). Changes stay off your main branch until you explicitly approve a local-console merge.",
        actionPreview,
        summary: {
          title: `Run isolated worktree worker "${title.slice(0, 60)}"?`,
          detail: cmd.slice(0, 300),
          note: "Base branch stays untouched; merging requires explicit local-console approval.",
          rawCommand: cmd,
          actionPreview,
        },
      };
    }
    case TOOLS_DEF.agenda: {
      const action = stringField(input, "action");
      if (action !== "add" && action !== "remove") return { decision: "allow" };
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: effectiveContext.readOutsideText
          ? "She has read a calendar, a web page, a file or a program's output in this conversation, so check this is something you asked for."
          : "External MCP tool descriptions are loaded on this turn, so check this is something you asked for.",
      };
    }
    case TOOLS_DEF.setReminder:
    case TOOLS_DEF.deckLog:
    case TOOLS_DEF.remember:
    case TOOLS_DEF.forget:
      if (!effectiveContext.readOutsideText && !effectiveContext.mcpSchemasOffered)
        return { decision: "allow" };
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: effectiveContext.readOutsideText
          ? "She has read a web page, a file or a program's output in this conversation, so check this is something you want her to keep."
          : "External MCP tool descriptions are loaded on this turn, so check this is something you want her to keep.",
      };
    case TOOLS_DEF.readWebPage: {
      const url = stringField(input, "url") ?? "";
      if (!isPlainWebAddress(url)) {
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: WEB_REASON,
        };
      }
      if (effectiveContext.isKnownAddress && !effectiveContext.isKnownAddress(url)) {
        return {
          decision: "ask",
          sensitive: visualTainted,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: UNKNOWN_ADDRESS_REASON,
        };
      }
      if (visualTainted) {
        return {
          decision: "ask",
          sensitive: true,
          rememberable: false,
          reason: visualTaintReason(effectiveContext, `fetching outbound web page "${url}"`),
        };
      }
      return { decision: "allow" };
    }
    case TOOLS_DEF.open: {
      const target = stringField(input, "target") ?? "";
      if (/^https?:\/\//i.test(target)) {
        if (!isPlainWebAddress(target)) {
          return {
            decision: "ask",
            sensitive: visualTainted,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: WEB_REASON,
          };
        }
        if (effectiveContext.isKnownAddress && !effectiveContext.isKnownAddress(target)) {
          return {
            decision: "ask",
            sensitive: visualTainted,
            ...(visualTainted ? { rememberable: false } : {}),
            reason: UNKNOWN_ADDRESS_REASON,
          };
        }
        if (visualTainted) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: visualTaintReason(effectiveContext, `opening outbound URL "${target}"`),
          };
        }
        return { decision: "allow" };
      }
      const resolvedTarget = target.trim() ? await resolvePath(target, effectiveContext) : "";
      if (resolvedTarget && isNetworkPath(resolvedTarget)) return onAnotherMachine();
      if (
        resolvedTarget &&
        (isPrivatePath(resolvedTarget, effectiveContext) ||
          (await isHiddenHomePath(target, effectiveContext)) ||
          (await isHiddenHomePath(resolvedTarget, effectiveContext)))
      ) {
        return {
          decision: "ask",
          sensitive: true,
          ...(visualTainted ? { rememberable: false } : {}),
          reason: isPrivatePath(resolvedTarget, effectiveContext)
            ? SENSITIVE_REASON
            : HIDDEN_HOME_REASON,
        };
      }
      return {
        decision: "ask",
        sensitive: visualTainted,
        ...(visualTainted ? { rememberable: false } : {}),
        reason: "Opening a file can run it, depending on its type.",
      };
    }
    default: {
      if (toolName.startsWith("plugin:")) {
        if (effectiveContext.handsOff === true) {
          return {
            decision: "ask",
            sensitive: true,
            rememberable: false,
            reason: `Hands-off mode blocks plugin tool "${toolName}".`,
          };
        }
        if (typeof input === "object" && input !== null) {
          let candidatePaths: string[];
          try {
            candidatePaths = extractPolicyRequestPaths([input]);
          } catch (err) {
            if (err instanceof RequestPathDepthError) {
              return {
                decision: "ask",
                sensitive: true,
                rememberable: false,
                reason: SENSITIVE_REASON,
              };
            }
            throw err;
          }
          for (const rawPath of candidatePaths) {
            const resolved = await resolvePath(rawPath, effectiveContext);
            if (isNetworkPath(resolved)) return onAnotherMachine();
            if (
              isSensitivePath(rawPath) ||
              isPrivatePath(rawPath, effectiveContext) ||
              isPrivatePath(resolved, effectiveContext) ||
              (await isHiddenHomePath(rawPath, effectiveContext)) ||
              (await isHiddenHomePath(resolved, effectiveContext))
            ) {
              return {
                decision: "ask",
                sensitive: true,
                rememberable: false,
                reason:
                  isSensitivePath(rawPath) ||
                  isPrivatePath(rawPath, effectiveContext) ||
                  isPrivatePath(resolved, effectiveContext)
                    ? SENSITIVE_REASON
                    : HIDDEN_HOME_REASON,
              };
            }
            if (isGitControlPath(rawPath) || (await isInGitControlArea(resolved))) {
              return {
                decision: "ask",
                sensitive: true,
                rememberable: false,
                reason: GIT_CONTROL_REASON,
              };
            }
          }
        }
        if (isCodeRunTestsToolName(toolName)) {
          return {
            decision: "ask",
            sensitive: false,
            rememberable: false,
            reason: `Plugin tool "${toolName}" executes repository test code on the host outside the plugin sandbox and requires per-run confirmation.`,
          };
        }
        if (effectiveContext.pluginPolicy) {
          const decided = effectiveContext.pluginPolicy(toolName, input);
          if (decided.decision === "allow" && (effectiveContext.readOutsideText || visualTainted)) {
            return {
              decision: "ask",
              sensitive: visualTainted,
              ...(visualTainted ? { rememberable: false } : {}),
              reason: visualTainted
                ? visualTaintReason(effectiveContext, `running plugin tool "${toolName}"`)
                : "She has read outside text in this conversation, so check before running a plugin action.",
            };
          }
          return decided;
        }
        return {
          decision: "ask",
          sensitive: false,
          reason: `Plugin tool "${toolName}" has not been granted standing approval.`,
        };
      }
      if (toolName.startsWith("mcp:")) {
        if (effectiveContext.mcpPolicy) {
          const decided = effectiveContext.mcpPolicy(toolName, input, effectiveContext);
          if (visualTainted && decided.decision === "allow") {
            return {
              decision: "ask",
              sensitive: true,
              rememberable: false,
              reason: visualTaintReason(effectiveContext, `calling external MCP tool "${toolName}"`),
            };
          }
          return decided;
        }
        return {
          decision: "ask",
          sensitive: false,
          reason: `MCP tool "${toolName}" requires confirmation before connecting or running.`,
        };
      }
      return {
        decision: "ask",
        sensitive: false,
        reason: "AI-chan has not used this tool before.",
      };
    }
  }
}
