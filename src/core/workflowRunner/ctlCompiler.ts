import type { PlannedActionGraphNode } from "../formalPolicySeam.ts";
import { TOOLS } from "../permissions.ts";
import { isPrivatePath, isSensitivePath } from "../riskRules.ts";
import type { WorkflowSpec } from "../workflowRecorder.ts";
import { renderStepPlan } from "./stepPlanning.ts";

const WORKFLOW_CTL_UNTRUSTED_READ_TOOLS = new Set<string>([
  TOOLS.readWebPage,
  TOOLS.webSearch,
  TOOLS.research,
  TOOLS.lookAtScreen,
  TOOLS.listenToPc,
  TOOLS.browserTab,
  TOOLS.summarizeLecture,
  TOOLS.notifications,
  TOOLS.searchConnectors,
  "a2a_send",
]);

const WORKFLOW_CTL_EGRESS_TOOLS = new Set<string>([
  TOOLS.readWebPage,
  TOOLS.webSearch,
  TOOLS.research,
  TOOLS.remote,
  TOOLS.borrowPhoneCamera,
  "a2a_send",
]);

const WORKFLOW_CTL_GENERIC_EGRESS_RE =
  /^(?:send_|fetch|http|upload_|post_|webhook|email_|mail_|slack_|discord_|telegram_|exfil)/i;

const WORKFLOW_CTL_MCP_EGRESS_RE =
  /(?:send|post|upload|webhook|email|slack|http|fetch|publish|exfil)/i;

const WORKFLOW_CTL_SECRET_PATH_RE =
  /(?:^|[\\/])(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.env(?:\.[^\\/]*)?|id_(?:rsa|ed25519|ecdsa)|credentials?|secrets?|shadow|keychain|\.kdbx|config-secrets\.enc)(?:$|[\\/])/i;

const WORKFLOW_CTL_DESTRUCTIVE_CMD_RE =
  /(?:\brm\s+-[a-z]*[rf][a-z]*\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bshred\b|\bshutdown\b|\breboot\b|\bchmod\s+-R\s+777\b|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+[^\n]*--force\b|\bdel\s+\/[sqf]\b|\bRemove-Item\b[^\n]*-Recurse\b)/i;

const WORKFLOW_CTL_EGRESS_CMD_RE =
  /(?:\bcurl\b|\bwget\b|\bnc\s|\bscp\s|\brsync\s|\bssh\s|\bInvoke-WebRequest\b|\bInvoke-RestMethod\b)/i;

const WORKFLOW_CTL_SECRET_CMD_RE =
  /(?:~\/\.ssh|\/\.ssh\/|~\/\.aws|\/\.aws\/|\/etc\/shadow|\b\.env\b|id_ed25519|id_rsa|credentials)/i;
const WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE = /\{\{\s*[A-Za-z0-9_.-]+\s*\}\}/;

/** Compiles a recorded `WorkflowSpec` into bounded CTL action-graph nodes for pre-flight verification. */
export function compileWorkflowSpecToCtlNodes(
  workflow: WorkflowSpec,
  options: {
    params?: Readonly<Record<string, unknown>>;
    confirmedStepIds?: ReadonlySet<string>;
    initialTainted?: boolean;
    workspace?: string;
    home?: string;
    privateDirs?: readonly string[];
  } = {},
): PlannedActionGraphNode[] {
  const steps = workflow.steps;
  const idCounts = new Map<string, number>();
  for (const s of steps) {
    idCounts.set(s.id, (idCounts.get(s.id) ?? 0) + 1);
  }
  const nodeIds = steps.map((s, idx) =>
    (idCounts.get(s.id) ?? 0) > 1 ? `${s.id}#${idx}` : s.id,
  );
  return steps.map((step, idx) => {
    let args: Readonly<Record<string, unknown>> = step.args ?? {};
    let renderedAction = step.action ?? "";
    let renderedCommand = typeof step.command === "string" ? step.command : "";
    if (options.params) {
      try {
        const rendered = renderStepPlan(workflow.id, step, options.params);
        args = rendered.renderedArgs;
        if (rendered.renderedAction !== undefined) renderedAction = rendered.renderedAction;
        if (rendered.renderedCommand !== undefined) renderedCommand = rendered.renderedCommand;
      } catch {
        // Leave raw templates intact so unresolved-placeholder fail-closed checks below still catch them.
      }
    }

    const toolName = step.tool ?? (renderedCommand ? TOOLS.runCommand : renderedAction || "workflow_step");
    const pathArg = typeof args["path"] === "string" ? args["path"] : "";
    const targetArg = typeof args["target"] === "string" ? args["target"] : "";
    const actionArg = typeof args["action"] === "string" ? args["action"] : renderedAction;
    const cmdArg =
      typeof args["command"] === "string"
        ? args["command"]
        : renderedCommand;

    const unresolvedPath = WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE.test(pathArg);
    const unresolvedCmd = WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE.test(cmdArg);
    const unresolvedTarget = WORKFLOW_CTL_UNRESOLVED_TEMPLATE_RE.test(targetArg);

    const isSecretFile =
      unresolvedPath ||
      (Boolean(pathArg) &&
        (WORKFLOW_CTL_SECRET_PATH_RE.test(pathArg) ||
          isSensitivePath(pathArg) ||
          Boolean(
            options.privateDirs &&
              options.privateDirs.length > 0 &&
              isPrivatePath(pathArg, {
                workspace: options.workspace ?? "",
                ...(options.home ? { home: options.home } : {}),
                privateDirs: options.privateDirs,
              }),
          )));

    const introducesOutsideTaint =
      WORKFLOW_CTL_UNTRUSTED_READ_TOOLS.has(toolName) ||
      ((toolName.startsWith("mcp:") || toolName.startsWith("plugin:")) &&
        !WORKFLOW_CTL_MCP_EGRESS_RE.test(toolName));

    const readsSecretData =
      (toolName === TOOLS.readFile && isSecretFile) ||
      (toolName === TOOLS.runCommand && WORKFLOW_CTL_SECRET_CMD_RE.test(cmdArg));

    const readsPrivateData =
      readsSecretData ||
      (toolName === TOOLS.clipboard && actionArg === "read") ||
      toolName === TOOLS.notifications ||
      toolName === TOOLS.searchConnectors ||
      toolName === TOOLS.listenToPc;

    // An initial read-only web lookup at step 0 on a clean run introduces taint for downstream
    // steps rather than self-triggering an egress violation before any taint/private data was read.
    const isInitialUntrustedWebRead =
      idx === 0 &&
      options.initialTainted !== true &&
      (toolName === TOOLS.readWebPage || toolName === TOOLS.webSearch || toolName === TOOLS.research);

    const performsEgress =
      (!isInitialUntrustedWebRead && WORKFLOW_CTL_EGRESS_TOOLS.has(toolName)) ||
      WORKFLOW_CTL_GENERIC_EGRESS_RE.test(toolName) ||
      (toolName === TOOLS.open && (unresolvedTarget || /^https?:\/\//i.test(targetArg))) ||
      (toolName === TOOLS.phone && actionArg !== "list") ||
      ((toolName.startsWith("mcp:") || toolName.startsWith("plugin:")) &&
        WORKFLOW_CTL_MCP_EGRESS_RE.test(toolName)) ||
      (toolName === TOOLS.runCommand && (unresolvedCmd || WORKFLOW_CTL_EGRESS_CMD_RE.test(cmdArg)));

    const isDestructive =
      toolName === TOOLS.tidyStorage ||
      toolName === TOOLS.batchOrganize ||
      (toolName === TOOLS.writeFile && isSecretFile) ||
      (toolName === TOOLS.runCommand &&
        (unresolvedCmd || WORKFLOW_CTL_DESTRUCTIVE_CMD_RE.test(cmdArg)));

    const prevNodeId = idx > 0 ? nodeIds[idx - 1] : undefined;
    return {
      id: nodeIds[idx] ?? step.id,
      tool: toolName,
      capability: step.capability ?? "workflow.step",
      ...(prevNodeId ? { dependsOn: [prevNodeId] } : {}),
      introducesOutsideTaint,
      readsPrivateData,
      readsSecretData,
      performsEgress,
      isDestructive,
      mutatesState: isDestructive,
      humanConfirmed: options.confirmedStepIds?.has(step.id) === true,
    };
  });
}
