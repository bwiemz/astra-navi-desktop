import type { ReadyBuildWatch } from "../buildWatchTargets.ts";
import { remoteChangesSomething, shown } from "../fleetRules.ts";
import {
  describeWake,
  type DurableMission,
  type MissionRequest,
  type MissionWakeTrigger,
} from "../missionPlan.ts";
import { isReadOnlyCommand } from "../shell.ts";
import type { OrderRequest, StandingOrder } from "../standingOrders.ts";
import { ONLY_LOOKS, TOOLS_DEF } from "./toolsAndSets.ts";

export function stringField(input: unknown, key: string): string | null {
  if (typeof input !== "object" || input === null) return null;
  const value = (input as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

/** The standing order the user was asked about for a keep_watch call, by its arguments object. */
export const settledOrders = new WeakMap<object, StandingOrder>();
/** The project the user was asked about for a watch_build call, by its arguments object. */
export const settledWatches = new WeakMap<object, ReadyBuildWatch>();
export const settledMissions = new WeakMap<object, DurableMission>();

/** The mission that was put to the user for these arguments, or undefined when none was. */
export function missionFor(input: unknown): DurableMission | undefined {
  return typeof input === "object" && input !== null ? settledMissions.get(input) : undefined;
}

/** A plan_mission call's arguments in the form the mission rules take. */
export function missionRequest(input: unknown): MissionRequest {
  const record = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const steps = Array.isArray(record["steps"]) ? (record["steps"] as unknown[]) : [];
  const startIn = record["start_in_minutes"];
  const cron = stringField(input, "cron")?.trim() ?? "";
  const afterOrder = stringField(input, "after_order")?.trim() ?? "";
  const waitIdleGpu = record["wait_for_idle_gpu"] === true;
  const repeatCron = record["repeat_cron"] === true;
  const pinToDevices = record["pin_to_devices"] === true;
  const wakeCount = (cron ? 1 : 0) + (afterOrder ? 1 : 0) + (waitIdleGpu ? 1 : 0);
  let wake: MissionWakeTrigger | null = null;
  let wakeError: string | undefined;
  if (wakeCount > 1) {
    wakeError =
      "Choose only one wake condition per mission (cron, after_order, or wait_for_idle_gpu).";
  } else if (cron !== "") {
    wake = { kind: "cron", expression: cron, repeat: repeatCron };
  } else if (afterOrder !== "") {
    wake = { kind: "standing_order", orderId: afterOrder };
  } else if (waitIdleGpu) {
    wake = { kind: "idle_gpu", maxBusyPercent: 25 };
  }
  return {
    title: stringField(input, "title") ?? "",
    goal: stringField(input, "goal") ?? "",
    steps: steps.slice(0, 40).map((step) => ({
      title: stringField(step, "title") ?? "",
      where: stringField(step, "where") ?? "",
      command: stringField(step, "command") ?? "",
      retries:
        typeof (step as Record<string, unknown> | null)?.["retries"] === "number"
          ? ((step as Record<string, unknown>)["retries"] as number)
          : 0,
    })),
    notBefore:
      typeof startIn === "number" && Number.isFinite(startIn) && startIn > 0
        ? new Date(Date.now() + Math.min(startIn, 60 * 24 * 30) * 60_000).toISOString()
        : null,
    wake,
    ...(wakeError ? { wakeError } : {}),
    pinnedToDevices: pinToDevices,
  };
}

/** The steps of a mission as the user is shown them before it is taken on. */
export function describePlan(mission: DurableMission): string {
  const steps = mission.steps
    .map(
      (step, index) =>
        `${index + 1}. ${step.title}${step.where === "here" ? "" : ` (on ${step.whereName})`}\n   ${shown(step.command)}${step.retries > 0 ? `\n   tried again up to ${step.retries} times if it fails` : ""}`,
    )
    .join("\n");
  const wake = mission.wake ? `\nWake trigger: ${describeWake(mission.wake)}.` : "";
  const when = mission.notBefore
    ? `\nNot before ${new Date(mission.notBefore).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.`
    : "";
  const shared = mission.pinnedToDevices
    ? "\nShared with your signed-in devices (only this mission's thread and steps)."
    : "";
  return `${mission.title}${mission.goal ? `\nFor: ${mission.goal}` : ""}\n\n${steps}${wake}${when}${shared}`;
}

/** The order that was put to the user for these arguments, or undefined when none was. */
export function orderFor(input: unknown): StandingOrder | undefined {
  return typeof input === "object" && input !== null ? settledOrders.get(input) : undefined;
}

/** The project that was put to the user for these arguments, or undefined when none was. */
export function watchFor(input: unknown): ReadyBuildWatch | undefined {
  return typeof input === "object" && input !== null ? settledWatches.get(input) : undefined;
}

/** A keep_watch call's arguments in the form the standing-order rules take. */
export function orderRequest(input: unknown): OrderRequest {
  const record = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const every = record["every_minutes"];
  return {
    title: stringField(input, "title") ?? "",
    where: stringField(input, "where") ?? "",
    command: stringField(input, "command") ?? "",
    address: stringField(input, "address") ?? "",
    tellWhen: stringField(input, "tell_me_when") ?? "",
    value: stringField(input, "value") ?? "",
    ...(typeof every === "number" ? { everyMinutes: every } : {}),
    repeat: record["repeat"] === true,
  };
}

export function missionToResume(input: unknown): string | null {
  const id = (stringField(input, "resume") ?? "").trim();
  return id === "" ? null : id;
}

export function missionToPin(input: unknown): string | null {
  const id = (stringField(input, "pin") ?? "").trim();
  return id === "" ? null : id;
}

export function missionWantsUnpin(input: unknown): boolean {
  return (
    typeof input === "object" &&
    input !== null &&
    (input as Record<string, unknown>)["unpin"] === true
  );
}

export function missionNote(input: unknown): string | null {
  const note = (stringField(input, "note") ?? "").trim();
  return note === "" ? null : note;
}

/** Whether a call works his mouse, keyboard or windows. */
export function worksHisDesktop(toolName: string, input: unknown): boolean {
  const action = stringField(input, "action");
  switch (toolName) {
    case TOOLS_DEF.operate:
      return action !== "controls";
    case TOOLS_DEF.windows:
      return action !== "list";
    case TOOLS_DEF.arrangeWindows:
    case TOOLS_DEF.openApp:
    case TOOLS_DEF.open:
    case TOOLS_DEF.lockScreen:
      return true;
    default:
      return false;
  }
}

export function changesSomething(toolName: string, input: unknown): boolean {
  if (ONLY_LOOKS.has(toolName)) return false;
  const action = stringField(input, "action");
  switch (toolName) {
    case TOOLS_DEF.windows:
      return action !== "list";
    case TOOLS_DEF.sound:
      return action !== "now_playing" && action !== "get_volume";
    case TOOLS_DEF.clipboard:
      return action !== "read";
    case TOOLS_DEF.operate:
      return action !== "controls";
    case TOOLS_DEF.phone:
      return action !== "list";
    case TOOLS_DEF.remote:
      return remoteChangesSomething(input);
    case TOOLS_DEF.reminders:
      return (
        stringField(input, "cancel") !== null || (stringField(input, "move") ?? "").trim() !== ""
      );
    case TOOLS_DEF.agenda:
      return action === "add" || action === "remove";
    case TOOLS_DEF.missions:
      return (
        (stringField(input, "stop") ?? "").trim() !== "" ||
        missionToResume(input) !== null ||
        missionToPin(input) !== null ||
        missionWantsUnpin(input) ||
        missionNote(input) !== null
      );
    default:
      return true;
  }
}

/** `changesSomething`, a command that only reads counting as no change. */
export function onlyReads(toolName: string, input: unknown): boolean {
  if (toolName !== TOOLS_DEF.runCommand) return !changesSomething(toolName, input);
  return isReadOnlyCommand(stringField(input, "command") ?? "");
}
