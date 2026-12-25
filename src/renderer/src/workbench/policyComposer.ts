import type { TellWhen } from "../../../core/standingOrders.ts";
import type { OrderList, ReminderList } from "../../../shared/everyday.ts";
import type { MissionControlSnapshot, ReplayInspectResult } from "../../../shared/missionControl.ts";
import type {
  PolicyComposerSnapshot,
  StandingOrderDraft,
  StudioToolsBridge,
} from "../../../shared/studioTools.ts";
import { renderPolicyReplayPanel } from "../mission-control/policyReplay.ts";
import { button, el, fold, onPress } from "./dom.ts";
import { createAutomationLists, type AutomationsHandlers } from "./reminders.ts";

/**
 * The Automations page: reminders, what she watches, a new thing to watch, and under "For
 * experts" the feature flags, the check of her rules and the replay of recent turns.
 */

export interface AutomationsPageHandlers extends AutomationsHandlers {
  readonly studio: StudioToolsBridge;
  refresh(): Promise<void>;
  onVerifyPolicies(): Promise<MissionControlSnapshot["policyGraph"]>;
  onSkillAction(id: string, action: "ratify" | "revoke"): Promise<unknown>;
  onRunReplay(bundlePath?: string): Promise<ReplayInspectResult>;
}

const WHEN_WORDS: Record<TellWhen, string> = {
  fails: "it fails",
  works: "it works again",
  contains: "the answer has this word in it",
  missing: "this word is missing from the answer",
  changes: "the answer changes",
  above: "the number goes above",
  below: "the number falls below",
};
/** Only these compare with something he writes. */
const WITH_VALUE: ReadonlySet<TellWhen> = new Set(["contains", "missing", "above", "below"]);
const ADDRESS = "__address__";

let nextFieldId = 0;
function field(label: string, control: HTMLElement, hint?: string): HTMLElement {
  const node = el("div", "field");
  const words = el("label", "", label);
  control.id = `automation-field-${(nextFieldId += 1)}`;
  words.htmlFor = control.id;
  node.append(words, control);
  if (hint) node.appendChild(el("span", "sub", hint));
  return node;
}

function option(value: string, words: string): HTMLOptionElement {
  const node = el("option", "", words);
  node.value = value;
  return node;
}

/** The form of a new thing to watch. It is made once, so that nothing he wrote gets lost. */
function createWatchForm(handlers: AutomationsPageHandlers): {
  root: HTMLElement;
  setMachines(machines: PolicyComposerSnapshot["machines"]): void;
} {
  const root = fold("Watch something new", "fold fold-card");
  const form = el("form", "watch-form");
  form.addEventListener("submit", (event) => event.preventDefault());
  const title = el("input", "input");
  title.placeholder = "For example: The disk is nearly full";
  const where = el("select", "select");
  const command = el("input", "input");
  command.placeholder = "df -h /";
  command.spellcheck = false;
  const when = el("select", "select");
  for (const [kind, words] of Object.entries(WHEN_WORDS)) when.appendChild(option(kind, words));
  const value = el("input", "input");
  const every = el("input", "input narrow");
  every.type = "number";
  every.min = "1";
  every.max = "1440";
  every.value = "5";
  const valueField = field("Which word or number", value);
  const syncValue = (): void => {
    valueField.hidden = !WITH_VALUE.has(when.value as TellWhen);
  };
  when.addEventListener("change", syncValue);
  syncValue();

  const draft = (): StandingOrderDraft => {
    const target = command.value.trim();
    const isAddress = where.value === ADDRESS;
    return {
      title: title.value,
      where: isAddress ? "here" : where.value,
      command: isAddress ? "" : target,
      address: isAddress ? target : "",
      tellWhen: when.value as TellWhen,
      value: valueField.hidden ? "" : value.value,
      everyMinutes: Number(every.value) || 5,
      repeat: false,
    };
  };

  const answer = el("p", "form-answer");
  answer.setAttribute("role", "status");
  const say = (tone: "ok" | "problem", words: string): void => {
    answer.className = `form-answer is-${tone}`;
    answer.textContent = words;
  };
  const check = button("Check it first");
  onPress(check, async () => {
    try {
      const result = await handlers.studio.previewStandingOrder(draft());
      if (result.valid) {
        say("ok", `This works, and it only reads. She checks ${result.checkSummary ?? ""} and speaks when ${result.conditionSummary ?? ""}.`);
      } else {
        say("problem", result.problem ?? "She can't watch this.");
      }
    } catch {
      say("problem", "That did not get through. Try again.");
    }
  });
  const start = button("Start watching", "btn btn-main");
  onPress(start, async () => {
    try {
      const result = await handlers.studio.createStandingOrder(draft());
      say(result.ok ? "ok" : "problem", result.message);
      handlers.setStatus(result.message);
      if (!result.ok) return;
      title.value = "";
      command.value = "";
      value.value = "";
      await handlers.reload();
    } catch {
      say("problem", "That did not get through. Try again.");
    }
  });
  const actions = el("div", "actions");
  actions.append(check, start);
  form.append(
    field("What she tells you", title),
    field("Where she looks", where),
    field("What she looks at", command, "A command that only reads, or a web address on your own network."),
    field("She tells you when", when),
    valueField,
    field("She looks every … minutes", every),
    answer,
    actions,
  );
  root.appendChild(form);

  let machinesNow = "";
  return {
    root,
    setMachines(machines) {
      const signature = JSON.stringify(machines);
      if (signature === machinesNow) return;
      machinesNow = signature;
      const chosen = where.value;
      where.replaceChildren(
        option("here", "This PC"),
        ...machines.map((machine) => option(machine.name, machine.name)),
        option(ADDRESS, "A web address on my network"),
      );
      if (Array.from(where.options).some((entry) => entry.value === chosen)) where.value = chosen;
    },
  };
}

const RISK_WORDS: Record<string, string> = { high: "high risk", medium: "some risk", low: "low risk" };

function flagsCard(policy: PolicyComposerSnapshot, handlers: AutomationsPageHandlers): HTMLElement {
  const card = el("div", "card");
  card.append(
    el("h2", "card-title", "Experimental features"),
    el("p", "muted", "All of them are off unless you switch them on. One that is not built in yet can't be switched on."),
  );
  const list = el("div", "rows");
  for (const flag of policy.experimentalOptions) {
    const row = el("div", "row");
    const words = el("div", "row-words");
    words.append(
      el("b", "", flag.title),
      el("p", "sub", flag.summary),
      el(
        "p",
        "sub",
        [RISK_WORDS[flag.riskTier] ?? flag.riskTier, ...(flag.wiredToRuntime ? [] : ["not built in yet"])].join(", "),
      ),
    );
    const box = el("input", "switch");
    box.type = "checkbox";
    box.setAttribute("role", "switch");
    box.setAttribute("aria-label", flag.title);
    box.checked = flag.wiredToRuntime && flag.enabled;
    box.disabled = !flag.wiredToRuntime;
    box.addEventListener("change", async () => {
      const want = box.checked;
      box.disabled = true;
      try {
        const result = await handlers.studio.setExperimentalFlag(flag.key, want);
        handlers.setStatus(result.message);
        await handlers.refresh();
      } catch {
        box.checked = !want;
        handlers.setStatus("That could not be saved. Try again.");
      } finally {
        box.disabled = false;
      }
    });
    row.append(words, box);
    list.appendChild(row);
  }
  card.appendChild(list);
  return card;
}

export interface AutomationsData {
  readonly policy: PolicyComposerSnapshot;
  readonly mc: MissionControlSnapshot;
  readonly reminders: ReminderList | null;
  readonly orders: OrderList | null;
}

interface AutomationsPage {
  update(data: AutomationsData): void;
  updateLists(reminders: ReminderList | null, orders: OrderList | null): void;
}
const pages = new WeakMap<HTMLElement, AutomationsPage>();

function createPage(container: HTMLElement, handlers: AutomationsPageHandlers): AutomationsPage {
  const page = el("div", "page-in");
  const lists = createAutomationLists(handlers);
  const watch = createWatchForm(handlers);
  const expert = fold("For experts", "fold fold-card");
  const flags = el("div");
  const replay = el("div");
  const body = el("div", "tech-body");
  body.append(flags, replay);
  expert.appendChild(body);
  page.append(lists.root, watch.root, expert);
  container.replaceChildren(page);
  let flagsNow = "";
  let replayNow = "";
  return {
    updateLists: lists.update,
    update({ policy, mc, reminders, orders }) {
      lists.update(reminders, orders);
      watch.setMachines(policy.machines);
      const flagsNext = JSON.stringify(policy.experimentalOptions);
      if (flagsNext !== flagsNow) {
        flagsNow = flagsNext;
        flags.replaceChildren(flagsCard(policy, handlers));
      }
      const replayNext = JSON.stringify([mc.policyGraph, mc.compiledSkills, mc.recentTurns]);
      if (replayNext !== replayNow) {
        replayNow = replayNext;
        renderPolicyReplayPanel(replay, mc.policyGraph, mc.compiledSkills, mc.recentTurns, {
          onVerifyPolicies: handlers.onVerifyPolicies,
          onSkillAction: handlers.onSkillAction,
          onRunReplay: handlers.onRunReplay,
        });
      }
    },
  };
}

export function renderWorkbenchPolicyPanel(
  container: HTMLElement,
  data: AutomationsData,
  handlers: AutomationsPageHandlers,
): void {
  let page = pages.get(container);
  if (!page) {
    page = createPage(container, handlers);
    pages.set(container, page);
  }
  page.update(data);
}

/** A live update: only her reminders and watches, so that nothing he does elsewhere here is reset. */
export function updateAutomationLists(
  container: HTMLElement,
  reminders: ReminderList | null,
  orders: OrderList | null,
): void {
  pages.get(container)?.updateLists(reminders, orders);
}
