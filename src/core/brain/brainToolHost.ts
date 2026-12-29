import { randomUUID } from "node:crypto";
import type { BrainEvent, PermissionDecision } from "../../shared/ipc.ts";
import { buildSnapshotCapturedEvent } from "../../shared/snapshotUndoEvents.ts";
import type { WorkPresencePort } from "../../shared/workPresence.ts";
import { SPOKE_OVER_GATE_REASON, type ToolHost } from "../agentTools.ts";
import { replaceInternalCaptain } from "../characterLayer.ts";
import type { PostActionHealthReport } from "../coactRouter.ts";
import { desktopLayout } from "../desktop.ts";
import { DIRECT_HAND_TOOLS } from "../directHands.ts";
import { MORE_OF_THE_FILE, type Fleet, type Machine } from "../fleet.ts";
import { FILE_TOO_LONG } from "../fleetRules.ts";
import { withoutSecrets } from "../learner.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS } from "../permissions.ts";
import { requestFacts, thinksHere } from "../questionFacts.ts";
import { CONVERSATION_SEQUENCE_SESSION } from "../riskRules.ts";
import { findPart } from "../selfRepair/chatControl.ts";
import { clipForTrace } from "../trace.ts";
import {
  createToolPresence,
  presenceWindowExcluded,
  type ToolPresence,
} from "../workPresenceHost.ts";
import {
  ACTION_TOOLS,
  MAX_SEARCHES_PER_REPLY,
  NEVER_SAVED,
  NOBODY_AT_THE_PC,
  NOT_JOURNALLED,
  repairActionOf,
} from "./brainHelpers.ts";
import {
  approvedCommandMemoryKey,
  normalizeKnownAddressKey,
  type BrainPermissionQuestionRequest,
  type BrainTurnRuntime,
} from "./brainTurnRuntime.ts";

/**
 * Builds the live `ToolHost` bound to `brain`'s current turn abort signal, taint latches,
 * IFC/AgentSpec/approval-budget monitors, snapshot/audit hooks, and permission prompts.
 */
export function createBrainToolHost(brain: BrainTurnRuntime, maxToolSteps?: number): ToolHost {
  const { deps } = brain;
  // The stop of the turn this host serves: a call outliving that turn tells self-repair nothing.
  const turnStop = brain.abort?.signal;
  const mcp = deps.mcp;
  const buildWatch = deps.ship?.buildWatch;
  // The reply a tool's step was shown in, until its end is sent. An end goes only to a step
  // shown, and only while that reply is still the one running: a tool left running when its
  // reply was stopped must not mark a step of the next reply.
  let stepShownIn: AbortController | null = null;
  return {
    policy: () => ({
      workspace: deps.environment.workspace,
      home: deps.environment.home,
      ...(deps.environment.folders ? { folders: deps.environment.folders } : {}),
      isKnownAddress: (url) => brain.knownAddresses.has(normalizeKnownAddressKey(url)),
      readOutsideText: brain.readOutsideText,
      ...(brain.readOutsideText ? { onlyLocalReadOnlyOutsideText: !brain.externalOutsideText } : {}),
      ...(brain.visualTaint
        ? { visualTaint: true, visualTaintSource: brain.visualTaint.source }
        : {}),
      ...(brain.audioTaint ? { audioTaint: true } : {}),
      ...(brain.contextPulseTaint ? { contextPulseTaint: true } : {}),
      ...(brain.mcpTaint || brain.turnTools.some((rec) => rec.tool.startsWith("mcp:"))
        ? { mcpTaint: true }
        : {}),
      mcpSchemasOffered: brain.offeredNow.some((name) => name.startsWith("mcp:")),
      userAddress: deps.config.value.character.userAddress,
      protectedFiles: deps.ship ? [deps.ship.deckLogFile] : [],
      maySeeScreen: deps.config.value.sight.withoutAsking && !brain.turnAway,
      pictureModel: () => deps.desktop?.sight?.pictureModelState?.() ?? "here",
      away: brain.turnAway,
      handsOff: deps.config.value.handsOff,
      ...(deps.isPointerTakenOver?.() === true ? { pointerTakenOver: true } : {}),
      privateDirs: deps.privateDirs,
      ...(brain.exclusionPolicy ? { exclusionPolicy: brain.exclusionPolicy } : {}),
      windows: deps.hands
        ? async () => (await desktopLayout(deps.hands?.scriptDir ?? "")).windows
        : undefined,
      ownApps: deps.hands?.ownApps,
      findMachine: deps.fleet ? (name) => deps.fleet?.find(name) as Machine : undefined,
      ...(deps.fleet
        ? {
            remoteLook: {
              text: (machine: Machine, path: string) =>
                (deps.fleet as Fleet).readFile(machine, path).then(
                  (text) => (text.endsWith(MORE_OF_THE_FILE) ? FILE_TOO_LONG : text),
                  () => null,
                ),
              backups: (machine: Machine) => (deps.fleet as Fleet).backups(machine),
              backupText: (machine: Machine, id: string) =>
                (deps.fleet as Fleet).backupText(machine, id),
            },
          }
        : {}),
      machines: deps.fleet ? () => deps.fleet?.machines() ?? [] : undefined,
      ...(buildWatch ? { buildWatchPreview: (input: unknown) => buildWatch.preview(input) } : {}),
      taskId: brain.activeTaskId,
      principal: brain.principal,
      ownTurnWords: brain.requestOwnWords,
      repairPart: (part: string | null) =>
        brain.toRepairs((sink) => {
          const found =
            sink.control === undefined ? undefined : findPart(sink.control.parts(), part);
          if (sink.control === undefined || found === undefined) return null;
          return { key: found.key, names: found.names, refused: sink.control.refuses(found.key) };
        }),
      ...(brain.capabilityGrants ? { capabilityGrants: brain.capabilityGrants } : {}),
      ...(deps.weatherAllowedPlaces
        ? { weatherAllowedPlaces: deps.weatherAllowedPlaces() }
        : {}),
      ...(brain.callAlreadyRan === null ? {} : { alreadyRan: brain.callAlreadyRan }),
      sequenceGuard: brain.sequenceGuard,
      sequenceSession: CONVERSATION_SEQUENCE_SESSION,
      shadowIfc: brain.shadowIfc,
      ifcEnforcementMode: brain.getIfcEnforcementMode(),
      agentSpecMonitor: brain.agentSpecMonitor,
      approvalBudget: brain.approvalBudget,
      counterfactualPredictor: brain.counterfactualSimulator.tier2Predictor,
      ...(deps.pluginAction ? { pluginAction: deps.pluginAction } : {}),
      ...(mcp
        ? {
            mcpAnnotations: (toolName: string) => mcp.annotationsForTool(toolName),
            mcpPolicy: mcp.policyHook(() => ({
              workspace: deps.environment.workspace,
              readOutsideText: brain.readOutsideText,
      ...(brain.readOutsideText ? { onlyLocalReadOnlyOutsideText: !brain.externalOutsideText } : {}),
              ...(brain.visualTaint ? { visualTaint: true } : {}),
              handsOff: deps.config.value.handsOff,
              sequenceGuard: brain.sequenceGuard,
              sequenceSession: CONVERSATION_SEQUENCE_SESSION,
            })),
          }
        : {}),
    }),
    memory: deps.memory,
    recall: deps.recall,
    ...(deps.episodic ? { episodic: deps.episodic } : {}),
    ...(brain.exclusionPolicy ? { exclusionPolicy: brain.exclusionPolicy } : {}),
    ...(deps.connectors ? { connectors: deps.connectors } : {}),
    ...(deps.skillLoader ? { skillLoader: deps.skillLoader } : {}),
    archive: deps.config.value.keepConversations ? deps.archive : undefined,
    web: deps.web,
    dryRun: brain.turnDryRun,
    thinksHere: () => thinksHere(deps.engine, brain.activeTaskId),
    microSandbox: process.platform === "linux" && deps.config.value.tier10.microSandbox === true,
    ...(brain.dryRunner ? { dryRunner: brain.dryRunner } : {}),
    ...(brain.quarantinedReader ? { quarantinedReader: brain.quarantinedReader } : {}),
    turnEvidenceText: () =>
      brain.buildTurnEvidenceText(brain.currentTurnMessageText, { forMemoryWrite: true }),
    turnOwnerText: () => brain.turnOwnerWords(),
    currentOwnerMessage: () => brain.requestOwnWords,
    now: () => deps.lab?.now?.() ?? new Date(),
    ...(deps.postActionHealthProbes
      ? {
          postActionHealthProbes: deps.postActionHealthProbes,
          onPostActionHealth: (report: PostActionHealthReport) => {
            brain.lastPostActionHealth = report;
          },
        }
      : {}),
    ...(brain.capabilityGrants
      ? { consumeGrant: (grantId: string) => brain.capabilityGrants?.consume(grantId) ?? false }
      : {}),
    ...(brain.snapshotUndo
      ? {
          snapshotsAvailable: async (bytes) => {
            await brain.snapshotUndo?.assertCanKeepCopies(bytes);
          },
          snapshotBeforeChange: async (req) => {
            const undoMgr = brain.snapshotUndo;
            if (!undoMgr) return null;
            const rec = await undoMgr.capturePreChange({
              tool: req.tool,
              paths: req.paths,
              ...(req.leftOut ? { leftOut: req.leftOut } : {}),
              ...(req.sources ? { sources: req.sources } : {}),
              reason: req.reason,
              workspace: req.workspace ?? deps.environment.workspace,
            });
            if (rec) {
              deps.emit(buildSnapshotCapturedEvent(rec));
            }
            return rec;
          },
          snapshotAfterChange: (snapshotId) => {
            const undoMgr = brain.snapshotUndo;
            if (!undoMgr) return Promise.resolve();
            return undoMgr.recordPostChange(snapshotId).then(() => undefined);
          },
        }
      : {}),
    ...(brain.costAudit
      ? {
          recordAuditEvent: (ev) => {
            brain.costAudit?.record(ev);
          },
        }
      : {}),
    learnAddresses: (urls) => urls.forEach((url) => brain.learnAddress(url)),
    noteOutsideText: () => {
      brain.outsideNotes += 1;
      brain.readOutsideText = true;
      brain.externalOutsideText = true;
      brain.nonPulseOutsideText = true;
      brain.lanOwnerHandoffBlocked = true;
      brain.nonPulseLanHandoffBlocked = true;
      brain.noteOutsideTextInActiveCall = true;
      brain.shadowIfc.recordTaintSignal("outside_text", "public");
    },
    noteReadOnlyShellOutput: () => {
      brain.outsideNotes += 1;
      brain.readOutsideText = true;
      brain.nonPulseOutsideText = true;
      brain.lanOwnerHandoffBlocked = true;
      brain.nonPulseLanHandoffBlocked = true;
      brain.noteOutsideTextInActiveCall = true;
    },
    noteWorkspaceRead: () => {
      brain.outsideNotes += 1;
      brain.readOutsideText = true;
      brain.nonPulseOutsideText = true;
      brain.lanOwnerHandoffBlocked = true;
      brain.nonPulseLanHandoffBlocked = true;
      brain.noteOutsideTextInActiveCall = true;
    },
    noteDetail: (items) => {
      if (!brain.isBeingWritten(turnStop)) return;
      for (const item of items) brain.turnDetail.push({ ...item });
    },
    noteVisualTaint: (seen) => {
      brain.outsideNotes += 1;
      brain.readOutsideText = true;
      brain.externalOutsideText = true;
      brain.visualTaint = { source: seen.app ?? seen.source };
      brain.lanOwnerHandoffBlocked = true;
      brain.shadowIfc.recordTaintSignal(
        `visual:${seen.app ?? seen.source}`,
        "private_local",
        ["screen"],
      );
    },
    noteLocalOnly: (sources) => {
      brain.turnReadLocalOnly = true;
      brain.sessionReadLocalOnly = true;
      brain.sessionReadUntrustedLocalOnly = true;
      brain.lanOwnerHandoffBlocked = true;
      for (const source of sources ?? []) {
        brain.sessionLocalOnlySources.add(source);
        if (/(?:audio|listen)/i.test(source)) {
          brain.outsideNotes += 1;
          brain.audioTaint = true;
        }
      }
      deps.engine.markSessionLocalOnly?.();
    },
    localOnlyRead: () =>
      brain.sessionReadUntrustedLocalOnly
        ? [...brain.sessionLocalOnlySources].filter(
            (s) => s !== "companion-state" && s !== "vocal-tone",
          )
        : null,
    isOffMachineRoute: () => {
      const loc =
        deps.engine.effectiveLocality?.(brain.activeTaskId) ?? deps.engine.inferenceLocality?.();
      return loc?.leavesMachine === true;
    },
    noteChange: (byCommand) => {
      const own = byCommand === undefined ? null : approvedCommandMemoryKey(byCommand);
      const keep = own !== null && brain.allowedForChat.has(own);
      brain.allowedForChat.clear();
      if (keep && own !== null) brain.allowedForChat.add(own);
    },
    signal: () => brain.abort?.signal,
    waitWhileHeld: (signal) => brain.waitWhileHeld(signal),
    wasSpokenOver: (request) => brain.spokenOver.has(request),
    onApprovalBudgetPaused: (snapshot) => {
      if (snapshot.tripGeneration > brain.lastEmittedBudgetTripGen) {
        brain.lastEmittedBudgetTripGen = snapshot.tripGeneration;
        deps.emit({ type: "approval-budget-paused", summary: snapshot });
      }
      if (brain.isBeingWritten(turnStop)) {
        brain.activeTurnApprovalBudgetPaused = true;
      }
    },
    ran: (toolName) => {
      if (
        LOCAL_ONLY_RESULT_TOOLS.has(toolName) ||
        toolName === DIRECT_HAND_TOOLS.ideContext ||
        toolName === DIRECT_HAND_TOOLS.browserTab ||
        toolName === DIRECT_HAND_TOOLS.summarizeLecture
      ) {
        brain.turnReadLocalOnly = true;
        brain.sessionReadLocalOnly = true;
        brain.sessionReadUntrustedLocalOnly = true;
        brain.lanOwnerHandoffBlocked = true;
        brain.nonPulseLanHandoffBlocked = true;
        if (toolName === TOOLS.listenToPc || toolName === DIRECT_HAND_TOOLS.summarizeLecture) {
          brain.audioTaint = true;
        }
        deps.engine.markSessionLocalOnly?.();
      }
      if (
        brain.isBeingWritten(turnStop) &&
        (ACTION_TOOLS.has(toolName) ||
          (toolName.startsWith("mcp:") && !deps.mcp?.isReadOnlyTool(toolName)))
      ) {
        brain.actionsRun += 1;
      }
    },
    searchesPerReply: MAX_SEARCHES_PER_REPLY,
    audit: (entry) =>
      deps.actions?.add({
        ...entry,
        detail: withoutSecrets(entry.detail),
        at: new Date().toISOString(),
        by: "her",
      }),
    traced: (call) => {
      const genericOutsideFromThisCall = brain.noteOutsideTextInActiveCall;
      brain.noteOutsideTextInActiveCall = false;
      if (call.outcome === "done") {
        try {
          let parsedInput: unknown = call.input;
          if (typeof call.input === "string" && call.input.trim().startsWith("{")) {
            try {
              parsedInput = JSON.parse(call.input) as unknown;
            } catch {
              parsedInput = call.input;
            }
          }
          brain.shadowIfc.recordToolResult(
            call.tool,
            parsedInput,
            call.result,
            {
              workspace: deps.environment.workspace,
              home: deps.environment.home,
              ...(deps.privateDirs ? { privateDirs: deps.privateDirs } : {}),
            },
            { supersedePendingGenericOutsideText: genericOutsideFromThisCall },
          );
        } catch {
          // IFC recording must never disrupt tool tracing.
        }
      }
      if (brain.isBeingWritten(turnStop)) {
        if (call.tool === TOOLS.repairPart) {
          const action = repairActionOf(call.input);
          if (action !== null && call.outcome === "done") brain.turnRepairActed.add(action);
          if (
            action !== null &&
            call.outcome === "declined" &&
            call.gateReason !== SPOKE_OVER_GATE_REASON
          ) {
            brain.turnRepairDeclined.add(action);
          }
        }
        brain.tracedCalls.push({
          ...call,
          endedAt: Date.now(),
          input: clipForTrace(withoutSecrets(call.input)),
          result: NEVER_SAVED.has(call.tool) ? "" : clipForTrace(withoutSecrets(call.result)),
          ...(call.gateReason
            ? { gateReason: withoutSecrets(call.gateReason).slice(0, 300) }
            : {}),
        });
      }
      if (call.outcome === "failed") {
        brain.repairHint({ kind: "tool-failed", tool: call.tool }, turnStop);
      }
    },
    repairHint: (hint) => brain.repairHint(hint, turnStop),
    finished: (record) => {
      if (record.started && stepShownIn !== null) {
        const sameReply = stepShownIn === brain.abort;
        stepShownIn = null;
        if (sameReply) deps.emit({ type: "activity-ended", ok: record.ok });
      }
      if (record.tool.startsWith("mcp:")) brain.mcpTaint = true;
      if (NEVER_SAVED.has(record.tool)) brain.turnReadUnsaved = true;
      if (!brain.isBeingWritten(turnStop)) return;
      if (record.ok) brain.toolsDone += 1;
      if (record.ok && record.tool === TOOLS.saveTask) brain.turnSavedTask = true;
      if (
        !record.ok &&
        record.started &&
        (ACTION_TOOLS.has(record.tool) ||
          (record.tool.startsWith("mcp:") && !deps.mcp?.isReadOnlyTool(record.tool)))
      ) {
        brain.actionsRun = Math.max(0, brain.actionsRun - 1);
      }
      if (NOT_JOURNALLED.has(record.tool)) return;
      brain.turnTools.push({
        tool: record.tool,
        detail: !record.tainted || record.approved ? record.detail : "",
        ok: record.ok,
      });
    },
    activity: (label) => {
      if (brain.replyHasText || brain.moodStream.hasBufferedText()) brain.moodStream.push("\n\n");
      brain.moodStream.afterTool();
      if (!brain.currentTurnIsEvent) {
        brain.moodStream.beginVerificationHold();
      }
      stepShownIn = brain.abort;
      deps.emit({ type: "activity", label });
    },
    nobodyToAsk: brain.turnAway,
    nobodyToAskReply: replaceInternalCaptain(
      NOBODY_AT_THE_PC,
      deps.config.value.character.userAddress,
    ),
    userAddress: () => deps.config.value.character.userAddress,
    ownerWords: () => brain.ownerWordsThisConversation.map((entry) => entry.words),
    ask: async (request) => {
      const allowed = brain.turnAway ? false : await brain.askUser(request);
      // A no to a second run says nothing about the rest of the job.
      if (!allowed && brain.callAlreadyRan === null) brain.turnRefused = true;
      return allowed;
    },
    turnBudget: () => brain.turnBudget ?? undefined,
    vharnessGate: () =>
      typeof deps.vharnessGate === "function" ? deps.vharnessGate() : (deps.vharnessGate ?? null),
    vharnessTurn: async () => {
      const gate =
        typeof deps.vharnessGate === "function" ? deps.vharnessGate() : (deps.vharnessGate ?? null);
      if (!gate) return null;
      if (turnStop?.aborted) {
        await gate.cancelTurn("brain_turn_aborted").catch(() => undefined);
        return null;
      }
      if (brain.activeVHarnessTurn) return brain.activeVHarnessTurn;
      if (!brain.activeVHarnessTurnPromise) {
        brain.activeVHarnessTurnPromise = gate
          .beginTurn("brain_turn")
          .then((handle) => {
            brain.activeVHarnessTurn = handle;
            if (turnStop?.aborted) {
              void gate.cancelTurn("brain_turn_aborted_during_begin");
            }
            return handle;
          })
          .catch(() => null);
      }
      return brain.activeVHarnessTurnPromise;
    },
    step: () => {
      if (!brain.currentTurnIsEvent && !brain.moodStream.isHoldingForVerification()) {
        brain.moodStream.afterTool();
        brain.moodStream.beginVerificationHold();
      }
      brain.saidBeforeLastTool = brain.replyText.length;
      return (brain.steps += 1);
    },
    ...(maxToolSteps !== undefined ? { maxSteps: () => maxToolSteps } : {}),
    ...(deps.presence ? { presence: brain.toolPresence(deps.presence) } : {}),
  };
}

/** One per brain; reads `turnAway` live so a reply from another device is never copied stale. */
export function createBrainToolPresence(
  brain: BrainTurnRuntime,
  port: WorkPresencePort,
): ToolPresence {
  const hands = brain.deps.hands;
  const ownApps = hands?.ownApps ?? ["Astra Navi", "astra-navi-desktop", "ai-chan-desktop"];
  const adapter = brain.deps.desktop?.adapter;
  brain.toolPresenceMember ??= createToolPresence({
    port,
    away: () => brain.turnAway || brain.activeTaskId.startsWith("queue:"),
    ...(adapter || hands
      ? {
          getLayout: () =>
            adapter ? adapter.windowManager.layout() : desktopLayout(hands?.scriptDir ?? ""),
        }
      : {}),
    ideClients: () => {
      const bridge = brain.deps.directHands?.ide?.ideBridge;
      return bridge?.listPresenceClients?.() ?? bridge?.listClients() ?? [];
    },
    isExcluded: (w) =>
      presenceWindowExcluded(
        w,
        ownApps,
        brain.exclusionPolicy ??
          brain.deps.memory?.getExclusionPolicy?.() ??
          brain.deps.engine.getExclusionPolicy?.() ??
          null,
      ),
    turnSignal: () => brain.presenceTurn.signal,
  });
  return brain.toolPresenceMember;
}

/** Emits a permission prompt for `brain` and resolves once answered or aborted. */
export function putBrainPermissionQuestion(
  brain: BrainTurnRuntime,
  request: BrainPermissionQuestionRequest,
): Promise<PermissionDecision> {
  const canRemember = request.rememberable && !request.sensitive;
  const keepForChat = canRemember && request.notRememberedForChat !== true;
  const key = `${request.title}\u0000${request.detail}`;
  if (keepForChat && brain.allowedForChat.has(key)) return Promise.resolve("allow-session");
  const signal = brain.abort?.signal;
  if (!signal || signal.aborted) return Promise.resolve("deny");

  return new Promise<PermissionDecision>((resolve) => {
    const id = randomUUID();
    const answer = (decision: PermissionDecision, why?: "spoke-over" | "said-no"): void => {
      if (!brain.pendingPermissions.delete(id)) return;
      signal.removeEventListener("abort", onAbort);
      const allowed = decision === "allow" || decision === "allow-session";
      const spokeOver = why === "spoke-over" && !allowed;
      if (spokeOver) brain.spokenOver.add(request);
      const saidNo = why === "said-no" && !allowed;
      brain.deps.emit({
        type: "permission-resolved",
        id,
        allowed,
        ...(spokeOver
          ? { reason: "spoke-over" as const }
          : saidNo
            ? { reason: "said-no" as const }
            : {}),
      });
      if (decision === "allow-session" && keepForChat) brain.allowedForChat.add(key);
      resolve(allowed ? decision : "deny");
    };
    const onAbort = (): void => answer("deny");
    brain.pendingPermissions.set(id, answer);
    signal.addEventListener("abort", onAbort, { once: true });
    const permissionReq = {
      id,
      title: request.title,
      detail: request.detail,
      note: request.note,
      sensitive: request.sensitive,
      canRemember,
      ...(request.risk ? { risk: request.risk } : {}),
      ...(request.diff !== undefined ? { diff: request.diff } : {}),
      ...(request.rawCommand !== undefined ? { rawCommand: request.rawCommand } : {}),
      ...(request.toolName !== undefined ? { toolName: request.toolName } : {}),
      ...(request.actionPreview !== undefined ? { actionPreview: request.actionPreview } : {}),
      facts: request.facts ?? requestFacts(request),
    } as Extract<BrainEvent, { type: "permission" }>["request"];
    brain.deps.emit({
      type: "permission",
      request: permissionReq,
    });
  });
}
