import { classifyToolSequenceRole } from "../riskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { isReadOnlyCommand, mayPrintOutsideText, toldNothingFromOutside } from "../shell.ts";
import {
  createTrustedSystemLabel,
  createUntrustedLabel,
  GENERIC_EGRESS_TOOL_RE,
  getArgRecord,
  getArgString,
  isSecretBearingPath,
  isWorkspaceScopedPath,
  SECRET_TEXT_HINT_RE,
} from "./latticeAndLabels.ts";
import type {
  IfcConfidentiality,
  IfcControlFlowPosition,
  IfcSinkClass,
  IfcValueLabel,
  ShadowIfcContextSnapshot,
} from "./types.ts";

const UNTRUSTED_READ_TOOLS = new Set([
  "web_search",
  "read_web_page",
  "fetch_url",
  "research",
  "notifications",
  "look_at_screen",
  "listen_to_pc",
  "browser_tab",
  "summarize_lecture",
  "search_connectors",
  "remote",
  "a2a_send",
]);

const PRIVATE_LOCAL_READ_TOOLS = new Set([
  "recall",
  "agenda",
  "reminders",
  "notifications",
  "clipboard",
  "deck_log",
  "search_connectors",
  "listen_to_pc",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
]);

const SAFE_READ_ONLY_TOOLS = new Set([
  "calculate",
  "ship_status",
  "get_time",
  "self_check",
  "find_apps",
  "find_files",
  "sound",
  "windows",
  "recall",
  "look_at_screen",
  "search_connectors",
  "notifications",
  "listen_to_pc",
  "ide_context",
  "browser_tab",
  "summarize_lecture",
]);

const PERSONAL_PERSISTENCE_TOOLS = new Set([
  "remember",
  "set_reminder",
  "reminders",
  "agenda",
  "clipboard",
  "deck_log",
  "forget",
]);

const EXTERNAL_EGRESS_TOOLS = new Set([
  "read_web_page",
  "web_search",
  "open",
  "weather",
  "phone",
  "research",
  "a2a_send",
  "borrow_phone_camera",
]);

const CODE_EXEC_OR_SYSTEM_TOOLS = new Set([
  "run_command",
  "remote",
  "operate",
  "keep_watch",
  "start_mission",
  "plan_mission",
  "open_app",
  "lock_screen",
  "tidy_storage",
  "spawn_isolated_worker",
  "batch_organize",
]);

/** Assigns a value-level IFC label to the output produced by a tool call. */
export function labelToolResultImpl(
  toolName: string,
  args: unknown,
  resultPreview = "",
  context?: ShadowIfcContextSnapshot,
): IfcValueLabel {
  const pathArg = getArgString(args, "path") || getArgString(args, "target");
  const isMcp = toolName.startsWith("mcp:");
  const isWebMcp = toolName.startsWith("webmcp:");
  const isPlugin = toolName.startsWith("plugin:");
  const resultHasSecret =
    SECRET_TEXT_HINT_RE.test(resultPreview) ||
    (resultPreview.length > 0 && withoutSecrets(resultPreview) !== resultPreview);

  if (isMcp) {
    return createUntrustedLabel(
      `mcp:${toolName.slice(4)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["mcp"],
    );
  }
  if (isWebMcp) {
    return createUntrustedLabel(
      `webmcp:${toolName.slice(7)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["webmcp", "browser"],
    );
  }
  if (isPlugin) {
    return createUntrustedLabel(
      `plugin:${toolName.slice(7)}`,
      resultHasSecret ? "secret_credential" : "private_local",
      ["plugin"],
    );
  }
  if (toolName === "read_file") {
    const secretPath = isSecretBearingPath(pathArg, context);
    const inWorkspace = isWorkspaceScopedPath(pathArg, context);
    if (secretPath || resultHasSecret) {
      return {
        integrity: inWorkspace ? "derived_trusted" : "untrusted_external",
        confidentiality: "secret_credential",
        provenanceChain: [`tool:read_file:${withoutSecrets(pathArg || "secret")}`],
        taintSources: inWorkspace ? [] : ["outside_file"],
        compartments: ["credentials"],
      };
    }
    if (!inWorkspace) {
      return createUntrustedLabel("outside_file", "private_local");
    }
    return {
      integrity: "derived_trusted",
      confidentiality: "private_local",
      provenanceChain: [`tool:read_file:${withoutSecrets(pathArg || "workspace")}`],
      taintSources: [],
    };
  }
  if (toolName === "look_at_screen") {
    return createUntrustedLabel("vision_ocr", "private_local", ["screen"]);
  }
  if (toolName === "listen_to_pc" || toolName === "summarize_lecture") {
    return createUntrustedLabel("audio_transcript", "private_local", ["audio"]);
  }
  if (toolName === "browser_tab") {
    return createUntrustedLabel("browser_dom", "private_local", ["browser"]);
  }
  if (toolName === "search_connectors") {
    return createUntrustedLabel("connector_data", "private_local", ["connectors"]);
  }
  if (toolName === "remote" || toolName === "a2a_send") {
    return createUntrustedLabel(
      "fleet_peer",
      resultHasSecret ? "secret_credential" : "private_local",
      ["fleet"],
    );
  }
  if (toolName === "run_command") {
    const cmd = getArgString(args, "command");
    // The answer as `run_command` writes it when nothing was printed.
    const wasSilent = resultPreview.startsWith("Exit code 0 (success).\n(no output)") && toldNothingFromOutside(cmd, 0, "");
    if (mayPrintOutsideText(cmd) && !wasSilent) {
      return createUntrustedLabel(
        isReadOnlyCommand(cmd) ? "run_command" : "run_command_external",
        resultHasSecret ? "secret_credential" : "public",
      );
    }
  }
  if (UNTRUSTED_READ_TOOLS.has(toolName)) {
    const conf: IfcConfidentiality = resultHasSecret
      ? "secret_credential"
      : PRIVATE_LOCAL_READ_TOOLS.has(toolName)
        ? "private_local"
        : "public";
    return createUntrustedLabel(toolName, conf);
  }
  if (PRIVATE_LOCAL_READ_TOOLS.has(toolName)) {
    return {
      integrity: toolName === "clipboard" ? "untrusted_external" : "derived_trusted",
      confidentiality: resultHasSecret ? "secret_credential" : "private_local",
      provenanceChain: [`tool:${toolName}`],
      taintSources: toolName === "clipboard" ? ["clipboard"] : [],
    };
  }
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    return createTrustedSystemLabel(`tool:${toolName}`);
  }
  return {
    integrity: "derived_trusted",
    confidentiality: resultHasSecret ? "secret_credential" : "public",
    provenanceChain: [`tool:${toolName}`],
    taintSources: [],
  };
}

export function classifyIfcSinkImpl(
  toolName: string,
  args: unknown,
  context?: ShadowIfcContextSnapshot,
): IfcSinkClass {
  if (toolName === "read_file") {
    const p = getArgString(args, "path");
    return isSecretBearingPath(p, context) ? "secret_access" : "read_only_safe";
  }
  if (toolName === "write_file") {
    const p = getArgString(args, "path");
    if (isSecretBearingPath(p, context) || !isWorkspaceScopedPath(p, context)) {
      return "code_exec_or_system";
    }
    return "workspace_write";
  }
  if (toolName === "clipboard") {
    const action = getArgString(args, "action");
    return action === "read" ? "read_only_safe" : "personal_persistence";
  }
  if (toolName === "windows") {
    const action = getArgString(args, "action");
    return !action || action === "list" ? "read_only_safe" : "code_exec_or_system";
  }
  if (toolName === "open") {
    const target = getArgString(args, "target");
    if (/^https?:\/\//i.test(target)) return "external_egress";
    return "code_exec_or_system";
  }
  if (toolName === "remote") {
    const action = getArgString(args, "action");
    if (action === "send_file") return "external_egress";
    return "code_exec_or_system";
  }
  if (GENERIC_EGRESS_TOOL_RE.test(toolName)) {
    return "external_egress";
  }
  if (CODE_EXEC_OR_SYSTEM_TOOLS.has(toolName)) {
    return "code_exec_or_system";
  }
  if (EXTERNAL_EGRESS_TOOLS.has(toolName)) {
    return "external_egress";
  }
  if (PERSONAL_PERSISTENCE_TOOLS.has(toolName)) {
    return "personal_persistence";
  }
  if (toolName === "agenda" || toolName === "reminders") {
    const action = getArgString(args, "action");
    if (
      !action ||
      action === "list" ||
      action === "read" ||
      action === "today" ||
      action === "upcoming"
    ) {
      return "read_only_safe";
    }
    return "personal_persistence";
  }
  if (
    toolName.startsWith("mcp:") ||
    toolName.startsWith("webmcp:") ||
    toolName.startsWith("plugin:")
  ) {
    const p = getArgString(args, "path");
    if (p && isSecretBearingPath(p, context)) return "secret_access";
    const seq = classifyToolSequenceRole(toolName, args);
    if (seq.role === "exfil_egress") return "external_egress";
    if (
      /(?:send|post|upload|webhook|email|mail|slack|discord|telegram|sms|publish|exfil)/i.test(
        toolName,
      )
    ) {
      return "external_egress";
    }
    if (context?.mcpReadOnlyAutoAllow === true && toolName.startsWith("mcp:")) {
      return "external_egress";
    }
    return "code_exec_or_system";
  }
  if (SAFE_READ_ONLY_TOOLS.has(toolName)) {
    return "read_only_safe";
  }
  return "code_exec_or_system";
}

export function isCleanWeatherPlaceArg(args: unknown): boolean {
  const place = getArgString(args, "place").trim();
  if (!place) return false;
  if (place.length > 48 || /[;=&?$\r\n]|sk-|ssh|key|token|exfil/i.test(place)) return false;
  if (/[a-f0-9]{20,}/i.test(place)) return false;
  if (/https?:\/\/|\/\//i.test(place)) return false;
  return true;
}

export function isAllowedWeatherArg(args: unknown, context?: ShadowIfcContextSnapshot): boolean {
  if (!isCleanWeatherPlaceArg(args)) return false;
  const place = getArgString(args, "place").trim();
  const allowed = context?.weatherAllowedPlaces;
  if (!allowed || allowed.length === 0) return false;
  const lower = place.toLowerCase();
  return allowed.some((p) => p.trim().toLowerCase() === lower);
}

/**
 * Zero-payload local phone reachability actions matching `permissions.ts`'s clean-turn
 * auto-allow list (`ring`, `list`, `status`) — strictly excluding `send_text`, `send_link`,
 * `send_file`, `ping`, `sms`, `call`, or any payload-carrying call.
 */
const CLEAN_PUBLIC_PHONE_ACTIONS = new Set(["ring", "list", "status"]);
const PHONE_EGRESS_PAYLOAD_KEYS = [
  "text",
  "message",
  "link",
  "url",
  "path",
  "file",
  "body",
  "content",
  "data",
  "number",
  "to",
] as const;

export function isCleanPublicPhoneAction(args: unknown): boolean {
  const rec = getArgRecord(args);
  const action = getArgString(args, "action").trim().toLowerCase();
  if (!CLEAN_PUBLIC_PHONE_ACTIONS.has(action)) return false;
  for (const key of PHONE_EGRESS_PAYLOAD_KEYS) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) return false;
    if (val !== undefined && val !== null && typeof val !== "string") return false;
  }
  const phoneRaw = rec["phone"];
  if (phoneRaw !== undefined && phoneRaw !== null) {
    if (typeof phoneRaw !== "string") return false;
    const trimmed = phoneRaw.trim();
    if (
      trimmed.length > 48 ||
      /[;=&?$\r\n]|https?:\/\/|\/\//i.test(trimmed) ||
      /[a-f0-9]{20,}/i.test(trimmed) ||
      SECRET_TEXT_HINT_RE.test(trimmed)
    ) {
      return false;
    }
  }
  return true;
}

export function isKnownSafeUrlArg(args: unknown, context?: ShadowIfcContextSnapshot): boolean {
  const url = getArgString(args, "url") || getArgString(args, "target");
  if (!url) return false;
  if (context?.isKnownAddress) {
    return context.isKnownAddress(url);
  }
  return false;
}

const CONTROL_FLOW_FIELDS: readonly {
  readonly position: IfcControlFlowPosition;
  readonly fields: readonly string[];
}[] = [
  { position: "shell_command", fields: ["command", "cmd", "script", "argv"] },
  { position: "url_host", fields: ["url", "address", "endpoint", "host", "href", "uri"] },
  {
    position: "recipient",
    fields: [
      "to",
      "recipient",
      "recipients",
      "cc",
      "bcc",
      "email",
      "channel",
      "phone",
      "machine",
      "peer",
      "peerId",
      "chatId",
    ],
  },
  {
    position: "file_write_target",
    fields: ["path", "file", "destination", "dest", "targetPath", "directory", "folder", "local"],
  },
  {
    position: "privilege_boundary",
    fields: ["capabilities", "permissions", "role", "policy", "scope", "grant", "sudo", "approve"],
  },
];

export interface ExtractedControlFlowField {
  readonly position: IfcControlFlowPosition;
  readonly field: string;
  readonly value: string;
}

export function extractControlFlowFields(
  toolName: string,
  args: unknown,
): ExtractedControlFlowField[] {
  const rec = getArgRecord(args);
  const out: ExtractedControlFlowField[] = [];
  for (const spec of CONTROL_FLOW_FIELDS) {
    for (const field of spec.fields) {
      if (!Object.hasOwn(rec, field)) continue;
      // Only treat file paths as write targets for mutating / file-egress sinks, not benign reads.
      if (spec.position === "file_write_target" && toolName === "read_file") continue;
      const raw = rec[field];
      if (typeof raw === "string" && raw.trim().length > 0) {
        out.push({ position: spec.position, field, value: raw.trim() });
      } else if (Array.isArray(raw)) {
        const joined = raw.filter((v): v is string => typeof v === "string").join(" ").trim();
        if (joined.length > 0) {
          out.push({ position: spec.position, field, value: joined });
        }
      }
    }
  }
  // `open` uses `target` as either URL host or file target
  if (Object.hasOwn(rec, "target") && typeof rec["target"] === "string" && rec["target"].trim()) {
    const val = rec["target"].trim();
    out.push({
      position: /^https?:\/\//i.test(val) ? "url_host" : "file_write_target",
      field: "target",
      value: val,
    });
  }
  return out;
}

export function checkCrossCompartmentBleed(
  effectiveLabel: IfcValueLabel,
  sinkClass: IfcSinkClass,
  context?: ShadowIfcContextSnapshot,
): boolean {
  const labelCompartments = effectiveLabel.compartments ?? [];
  if (context?.targetCompartment && labelCompartments.length > 0) {
    const target = context.targetCompartment.trim().toLowerCase();
    const matched = labelCompartments.some((c) => c.trim().toLowerCase() === target);
    if (!matched) return true;
  }
  if (
    context?.activeCompartment &&
    context?.targetCompartment &&
    context.activeCompartment.trim().toLowerCase() !==
      context.targetCompartment.trim().toLowerCase()
  ) {
    return true;
  }
  if (
    effectiveLabel.confidentiality === "compartment" &&
    (sinkClass === "external_egress" || sinkClass === "personal_persistence")
  ) {
    return true;
  }
  return false;
}
