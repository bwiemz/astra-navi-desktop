import type { HardwareFitAssessment } from "../../../core/hardwareFit.ts";
import type { LocalServerDiscoveryResult } from "../../../core/localServerDiscovery.ts";
import {
  planHonestVoicePreview,
  type DiskSpaceCheckView,
  type HardwareRecommendationView,
  type HonestVoicePreviewPlan,
  type SettingsPatch,
  type SettingsView,
} from "../../../shared/settings.ts";
import { mountSlotsIn } from "../settingsPanels/index.ts";
import { fetchBrain, gigabytes, onDownload, showTwoSteps, type BrainDownload } from "./downloads.ts";
import { bridge, element, fill, ipcErrorText, stamp, stamped } from "./dom.ts";
import { showHerPicture } from "./herPicture.ts";
import { renderHelperModels } from "./helperModels.ts";

export { planHonestVoicePreview, type HonestVoicePreviewPlan };

/**
 * Set-up: four steps with one thing to decide in each. It can be left at any time and goes on
 * where it was left. Nothing is downloaded before a button that says how much is pressed.
 */

const STEPS = 4;
/** Where he left off, so that opening it again does not start from the beginning. */
const STEP_STORAGE_KEY = "astra.setup.step";

const BUNDLED_VOICE_NAMES: readonly string[] = ["aria", "bright", "perky"];
const BUILTIN_ONNX_VOICE_NAMES = new Set(["astra", "bright", "calm", "warm", "crisp", "narrator"]);

/** Things to say to her first. Each works with nothing but her brain. */
const FIRST_TASKS: readonly string[] = [
  "What can you do for me?",
  "Remember that I like short answers.",
  "Remind me in ten minutes to stretch.",
];

let latestView: SettingsView | null = null;
let hardware: HardwareRecommendationView | null = null;
/** From the first look at this PC until its answer: which brain suits it is not known yet. */
let looking = false;
let download: BrainDownload | null = null;
/** The chosen brain, and the small one that can come before it, on this PC's disk. */
let space: { readonly chosen: DiskSpaceCheckView; readonly small: DiskSpaceCheckView } | null =
  null;
/** Whether the brain she uses now is on this PC; `null` while that is not known. */
let canAnswer: boolean | null = null;
/** From the press on the download button until the app has answered. */
let starting = false;
let wizardStep = 1;
let wizardOpenedOnce = false;
let wizardDismissed = false;
let built = false;
let activePreviewAudio: HTMLAudioElement | null = null;
let previousWizardFocus: HTMLElement | null = null;
let wizardTrapInstalled = false;
const inertBackgroundState = new Map<HTMLElement, { ariaHidden: string | null; inert: boolean }>();

function rememberedStep(): number {
  try {
    const step = Number(window.localStorage?.getItem(STEP_STORAGE_KEY));
    return Number.isInteger(step) && step >= 1 && step <= STEPS ? step : 1;
  } catch {
    return 1;
  }
}

function rememberStep(step: number | null): void {
  try {
    if (step === null) window.localStorage?.removeItem(STEP_STORAGE_KEY);
    else window.localStorage?.setItem(STEP_STORAGE_KEY, String(step));
  } catch {
    // Without storage it starts at the first step again.
  }
}

function getWizardFocusable(dialog: HTMLElement): HTMLElement[] {
  if (typeof dialog.querySelectorAll !== "function") return [];
  const candidates = Array.from(
    dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ),
  );
  return candidates.filter(
    (el) =>
      !el.hidden &&
      (typeof el.closest !== "function" ||
        (el.closest("[hidden]") === null && el.closest("details:not([open]) > .fold-in") === null)),
  );
}

function setWizardBackgroundInert(dialog: HTMLElement, makeInert: boolean): void {
  const parent = dialog.parentElement;
  if (!parent || !parent.children) return;
  if (makeInert) {
    for (const child of Array.from(parent.children)) {
      if (child === dialog || (typeof HTMLElement === "function" && !(child instanceof HTMLElement))) {
        continue;
      }
      if (child.tagName === "SCRIPT" || child.tagName === "STYLE") continue;
      if (!inertBackgroundState.has(child as HTMLElement)) {
        inertBackgroundState.set(child as HTMLElement, {
          ariaHidden: child.getAttribute("aria-hidden"),
          inert: Boolean((child as { inert?: boolean }).inert),
        });
      }
      child.setAttribute("aria-hidden", "true");
      (child as { inert?: boolean }).inert = true;
    }
    return;
  }
  for (const [el, prev] of inertBackgroundState) {
    if (prev.ariaHidden === null) el.removeAttribute("aria-hidden");
    else el.setAttribute("aria-hidden", prev.ariaHidden);
    (el as { inert?: boolean }).inert = prev.inert;
  }
  inertBackgroundState.clear();
}

function closeWizardDialog(): void {
  const dialog = document.getElementById("onboarding-wizard");
  if (!dialog) return;
  dialog.hidden = true;
  setWizardBackgroundInert(dialog, false);
  const restore = previousWizardFocus;
  previousWizardFocus = null;
  if (restore && restore.isConnected && typeof restore.focus === "function") {
    restore.focus();
  }
}

function installWizardFocusTrap(): void {
  if (wizardTrapInstalled || typeof document.addEventListener !== "function") return;
  wizardTrapInstalled = true;
  document.addEventListener("keydown", (event) => {
    const dialog = document.getElementById("onboarding-wizard");
    if (!dialog || dialog.hidden) return;
    if (event.key === "Escape") {
      event.preventDefault();
      leave();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = getWizardFocusable(dialog);
    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const active = document.activeElement;
    if (event.shiftKey) {
      if (active === first || !dialog.contains(active)) {
        event.preventDefault();
        last.focus();
      }
    } else if (active === last || !dialog.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  });
}

/** The brain chosen in "More options"; "auto" stands for the recommended one. */
function chosenTier(): string {
  return element<HTMLSelectElement>("wiz-brain-select").value || "auto";
}

function realTier(): string {
  const tier = chosenTier();
  return tier === "auto" ? (hardware?.recommendedTier ?? "small") : tier;
}

const bytesOf = (tier: string): number | null =>
  latestView?.brains.find((brain) => brain.id === tier)?.bytes ?? null;

/** Step 1: what is downloaded, how large it is, whether it fits, and what the button does. */
function showOffer(): void {
  const tier = realTier();
  // The amount belongs to one brain: none is named, or fetched, before it is known which one.
  const unknown = looking && chosenTier() === "auto";
  const bytes = unknown ? null : bytesOf(tier);
  const coming = download !== null && download.state !== "idle" && download.state !== "ready";
  const here = space?.chosen.alreadyDownloaded === true;
  const smallHere = space?.small.alreadyDownloaded === true;

  const smallBytes = bytesOf("small");
  element("wiz-early-row").hidden =
    space === null ||
    here ||
    tier === "small" ||
    coming ||
    smallBytes === null ||
    !bridge.onboardingShipping;
  element("wiz-early-text").textContent = smallHere
    ? "The small brain is here already. I answer with it while the better one downloads, and change over by myself."
    : smallBytes === null
      ? ""
      : `A small brain comes first (${gigabytes(smallBytes)} more). I can answer with it while the better one downloads, and change over by myself.`;

  const both = (coming ? download?.followedBy != null : wantsSmallFirst()) && !smallHere;
  // One amount for everything the button downloads, in the line above it and on it.
  const size = bytes === null ? "" : gigabytes(bytes + (both ? (smallBytes ?? 0) : 0));
  element("wiz-size-line").textContent = here
    ? "It is on this PC already"
    : size
      ? `${size}, downloaded once from Hugging Face`
      : "Downloaded once from Hugging Face";
  const fits = showSpace(both);
  const button = element<HTMLButtonElement>("wiz-use-recommended");
  button.hidden = coming;
  button.disabled = starting || unknown || !fits;
  button.textContent = here
    ? "Use this brain"
    : size
      ? `Download her brain (${size})`
      : "Download her brain";
}

/** Says whether there is room for what the button downloads: for both brains when it is both. */
function showSpace(both: boolean): boolean {
  if (space === null) return true;
  const { chosen, small } = space;
  const needs = chosen.requiredBytes + (both ? small.requiredBytes : 0);
  const fits = chosen.enough && (!both || chosen.availableBytes >= needs);
  const free = `${gigabytes(chosen.availableBytes)} free`;
  const line = element("wiz-disk-status");
  line.textContent = chosen.alreadyDownloaded
    ? `Nothing to download, ${free}`
    : fits
      ? `Enough space: ${free}`
      : both
        ? `Not enough space for both: ${free}, they need ${gigabytes(needs)}`
        : `Not enough space: ${free}, she needs ${gigabytes(needs)}`;
  line.classList.toggle("disk-warn", !chosen.alreadyDownloaded && !fits);
  return chosen.alreadyDownloaded || fits;
}

const wantsSmallFirst = (): boolean =>
  !element("wiz-early-row").hidden && element<HTMLInputElement>("wiz-early").checked;

function renderHardwareFit(fit: HardwareFitAssessment): void {
  const badge = element("wiz-hw-fit-badge");
  badge.dataset["fitTier"] = fit.tier;
  badge.className = `mcp-badge ${fit.tone === "ok" ? "mcp-badge-ok" : fit.tone === "warn" ? "mcp-badge-warn" : "mcp-badge-off"}`;
  badge.textContent =
    fit.tier === "fits-vram"
      ? "Fits well"
      : fit.tier === "partial-ram-offload"
        ? "Works, but slower"
        : "Too big for this PC";
  element("wiz-hw-fit-detail").textContent =
    fit.tier === "fits-vram"
      ? "All of it fits on your graphics card."
      : fit.tier === "partial-ram-offload"
        ? fit.estimatedGpuLayerPercent > 0
          ? "It shares the graphics card and the main memory, which takes longer."
          : "Your processor does the work, which takes longer."
        : "Choose the small one, or use a program that runs a brain already.";
}

export function refreshHardwareFitWizard(): void {
  void bridge.onboardingShipping
    ?.assessHardwareFit(chosenTier())
    .then(renderHardwareFit)
    .catch(() => {
      element("wiz-hw-fit-badge").textContent = "Not known";
    });
}

function renderDiscoveredLocalServers(
  result: LocalServerDiscoveryResult,
  onView: (view: SettingsView) => void,
): void {
  const status = element("wiz-discover-local-status");
  status.textContent =
    result.reachableCount > 0
      ? `${result.reachableCount} found. Choose the one she should use.`
      : "None is running on this PC.";
  element("wiz-local-servers-list").replaceChildren(
    ...result.servers.map((server) => {
      const item = document.createElement("li");
      item.dataset["localServer"] = server.id;
      const about = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = server.label;
      const state = document.createElement("span");
      state.className = "why";
      state.textContent = server.reachable
        ? ` is running, with ${server.models.length} ${server.models.length === 1 ? "model" : "models"}${server.recommendedModel ? ` (best: ${server.recommendedModel})` : ""}`
        : " is not running";
      about.append(title, state);
      item.append(about);
      if (!server.reachable) return item;

      const model = server.recommendedModel ?? server.models[0] ?? "default";
      const use = document.createElement("button");
      use.type = "button";
      use.className = "quiet";
      use.dataset["bindLocalServer"] = server.id;
      use.textContent = `Use ${model}`;
      use.addEventListener("click", () => {
        use.disabled = true;
        void bridge.onboardingShipping
          ?.bindLocalServer({
            serverKind: server.id,
            baseUrl: server.baseUrl,
            model,
            explicitUserClick: true,
          })
          .then((res) => {
            if (!res.ok) {
              status.textContent = `Not connected: ${res.error}`;
              return;
            }
            onView(res.view);
            showTwoSteps(res.twoStage);
            status.textContent = `She uses ${res.boundServer.model} from ${server.label} now.`;
            stamp("Connected");
          })
          .catch((error: unknown) => {
            status.textContent = ipcErrorText(error, "That did not work.");
          })
          .finally(() => {
            use.disabled = false;
          });
      });
      item.append(use);
      return item;
    }),
  );
}

export function refreshDiskSpaceWizard(): void {
  const line = element("wiz-disk-status");
  const tier = chosenTier();
  line.textContent = "Looking for space on the disk";
  void Promise.all([bridge.checkDiskSpace(tier), bridge.checkDiskSpace("small")])
    .then(([chosen, small]) => {
      if (tier !== chosenTier()) return;
      space = { chosen, small };
      // Nothing more to download for it, and she can answer all the while.
      if (small.alreadyDownloaded && !wizardDirtyFields.has("early")) {
        element<HTMLInputElement>("wiz-early").checked = true;
      }
      showOffer();
    })
    .catch(() => {
      line.textContent = "The free space could not be read";
    });
}

/** Whether she can answer with what is on this PC, for the last step. */
function lookForHerBrain(): void {
  const brain = latestView?.brain ?? "auto";
  // On "auto" she uses a brain that is here before she asks for another.
  const any = brain === "auto" ? ["auto", "small", "standard"] : [brain];
  void Promise.all(any.map((tier) => bridge.checkDiskSpace(tier)))
    .then((checks) => {
      canAnswer = checks.some((check) => check.alreadyDownloaded);
    })
    .catch(() => {
      canAnswer = null;
    })
    .finally(showReady);
}

const TIER_WORDS: Readonly<Record<string, string>> = {
  small: "the small brain",
  standard: "the middle brain",
  large: "the large brain",
  xl: "the extra large brain",
};

function hardwareLine(hw: HardwareRecommendationView): string {
  const brain = TIER_WORDS[hw.recommendedTier] ?? "a brain";
  return hw.gpuName && hw.totalVramGb > 0
    ? `I looked at your PC. With its ${hw.gpuName}, ${brain} suits it best.`
    : `I looked at your PC. It has no graphics card I can use, so I think on the processor and take longer. ${brain[0]?.toUpperCase() ?? ""}${brain.slice(1)} suits that best.`;
}

export function refreshHardwareWizard(): void {
  const summary = element("wiz-hw-summary");
  const details = element("wiz-hw-tech-details");
  summary.textContent = "I am looking at your PC.";
  looking = hardware === null;
  showOffer();
  element("wiz-hw-reason").textContent = "";
  void bridge
    .hardwareProfile()
    .then((hw) => {
      hardware = hw;
      summary.textContent = hardwareLine(hw);
      element("wiz-hw-found").textContent = [
        hw.gpuName
          ? `${hw.gpuName} with ${Math.round(hw.totalVramGb)} GB`
          : "No separate graphics card",
        `${Math.round(hw.systemRamGb)} GB of main memory`,
      ].join(", ");
      element("wiz-hw-tech-reason").textContent = [
        hw.reason,
        [
          hw.gpuName ? `${hw.freeVramGb} of ${hw.totalVramGb} GB graphics memory free` : "",
          `${hw.cpuThreads} threads`,
          hw.memoryBandwidthGbps !== null ? `${hw.memoryBandwidthGbps} GB/s` : "",
          hw.quantization ? `Quantization: ${hw.quantization}` : "",
          hw.contextSize > 0 ? `Context: ${hw.contextSize.toLocaleString()} tokens` : "",
          hw.leanMemory ? "Memory mode: lean" : "",
        ]
          .filter(Boolean)
          .join(" · "),
      ]
        .filter(Boolean)
        .join(" — ");
      details.hidden = false;
      const select = element<HTMLSelectElement>("wiz-brain-select");
      if (
        !wizardDirtyFields.has("brain") &&
        [...select.options].some((option) => option.value === hw.recommendedTier)
      ) {
        select.value = hw.recommendedTier;
        // A large one takes a while: being able to talk meanwhile is worth the small one's size.
        if (!wizardDirtyFields.has("early")) {
          element<HTMLInputElement>("wiz-early").checked =
            hw.recommendedTier === "large" || hw.recommendedTier === "xl";
        }
      }
    })
    .catch(() => {
      summary.textContent = "I could not look at your PC. The small brain works almost everywhere.";
      details.hidden = true;
    })
    .finally(() => {
      looking = false;
      refreshDiskSpaceWizard();
      refreshHardwareFitWizard();
      showOffer();
    });
}

function renderBootstrapList(status: SettingsView["bootstrapStatus"]): void {
  const container = element<HTMLDivElement>("wiz-bootstrap-list");
  const rows: {
    task: "ocr" | "launcher" | "browser-bridge" | "voice";
    label: string;
    ready?: boolean;
    detail?: string;
  }[] = [
    { task: "ocr", label: "Reading text on the screen, quickly", ready: status?.ocr.ready, detail: status?.ocr.detail },
    {
      task: "launcher",
      label: "An entry in the menu of your desktop",
      ready: status?.launcher.ready,
      detail: status?.launcher.detail,
    },
    {
      task: "browser-bridge",
      label: "Working in your browser",
      ready: status?.browserBridge.ready,
      detail: status?.browserBridge.detail,
    },
    {
      task: "voice",
      label: "More voices",
      ready: status?.voice.ready,
      detail: status?.voice.detail,
    },
  ];
  container.replaceChildren(
    ...rows.map((entry) => {
      const wrap = document.createElement("div");
      wrap.className = "wiz-service-row";
      const left = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = entry.label;
      const desc = document.createElement("div");
      desc.className = "why";
      desc.textContent =
        entry.detail ?? (entry.ready ? "Ready" : "Only if you want it");
      left.append(title, desc);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = entry.ready ? "Do it again" : "Set up";
      btn.addEventListener("click", () => {
        btn.disabled = true;
        element("wiz-bootstrap-note").textContent = `${entry.label}: one moment.`;
        void bridge
          .runBootstrap(entry.task)
          .then((res) => {
            if (latestView) latestView = { ...latestView, bootstrapStatus: res.status };
            element("wiz-bootstrap-note").textContent = res.summary.join(" ") || "Done.";
            renderBootstrapList(res.status);
          })
          .catch((error: unknown) => {
            element("wiz-bootstrap-note").textContent = ipcErrorText(error, "That did not work.");
          })
          .finally(() => {
            btn.disabled = false;
          });
      });
      wrap.append(left, btn);
      return wrap;
    }),
  );
}

function refreshPolicyAuditWizard(): void {
  const badge = element("wiz-audit-badge");
  const list = element("wiz-audit-findings");
  badge.className = "audit-badge";
  badge.textContent = "Checking";
  list.replaceChildren();
  void bridge
    .runPolicyAudit()
    .then((audit) => {
      badge.className = `audit-badge ${audit.ok ? "pass" : "fail"}`;
      badge.textContent = audit.ok
        ? "Checked"
        : `Look at ${audit.counts.critical} ${audit.counts.critical === 1 ? "rule" : "rules"}`;
      element<HTMLDetailsElement>("wiz-audit-more").open = !audit.ok;
      if (audit.findings.length === 0) {
        const li = document.createElement("li");
        li.textContent = "Her rules do not contradict each other, and none of them is risky.";
        list.append(li);
      } else {
        for (const f of audit.findings.slice(0, 5)) {
          const li = document.createElement("li");
          li.textContent = `[${f.severity}] ${f.message}`;
          list.append(li);
        }
      }
    })
    .catch(() => {
      badge.className = "audit-badge fail";
      badge.textContent = "Not checked";
    });
}

/** Step 4: whether she can answer yet, and a few things to try. */
function showReady(): void {
  const line = element("wiz-ready-line");
  const local = latestView?.inference.provider !== "openai-compatible";
  element("wiz-stays-here").textContent = local
    ? "What you say stays on this PC unless you turn on an online service, and I ask before I change your files."
    : "What you say goes to the server you chose, and I ask before I change your files.";
  const state = download?.state ?? "idle";
  if (download?.talksAlready) {
    line.textContent = "You can talk to me already. My better brain is still on its way.";
  } else if (!local || canAnswer) {
    line.textContent = "I am ready. Try one of these, or just say hello.";
  } else if (state === "downloading" || state === "verifying") {
    line.textContent = "My brain is still on its way. As soon as it is here, try one of these.";
  } else if (state === "paused" || state === "error") {
    line.textContent = "My brain is not all here yet. Its download waits for you below.";
  } else {
    line.textContent =
      canAnswer === null
        ? ""
        : "I have no brain yet, so I cannot answer. Go back to the first step for it, or choose one later in Settings.";
  }
}

function drawFirstTasks(): void {
  element("wiz-first-tasks").replaceChildren(
    ...FIRST_TASKS.map((words) => {
      const item = document.createElement("li");
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "quiet first-task";
      copy.textContent = words;
      copy.title = "Copy it";
      copy.addEventListener("click", () => {
        void navigator.clipboard
          ?.writeText(words)
          .then(() => {
            element("wiz-finish-note").textContent = "Copied. Paste it into her chat, or say it to her.";
          })
          .catch(() => {
            element("wiz-finish-note").textContent = "Type it into her chat, or say it to her.";
          });
      });
      item.append(copy);
      return item;
    }),
  );
}

export function showWizardStep(step: number): void {
  wizardStep = Math.max(1, Math.min(STEPS, step));
  rememberStep(wizardStep);
  element("wiz-step-indicator").textContent = `Step ${wizardStep} of ${STEPS}`;
  document
    .querySelectorAll("#onboarding-wizard .dots i")
    .forEach((dot, index) => dot.classList.toggle("on", index < wizardStep));
  for (let i = 1; i <= STEPS; i += 1) {
    element(`wiz-step-${i}`).hidden = i !== wizardStep;
  }
  element<HTMLButtonElement>("wiz-prev").hidden = wizardStep === 1;
  element<HTMLButtonElement>("wiz-next").hidden = wizardStep === STEPS;
  element<HTMLButtonElement>("wiz-finish").hidden = wizardStep !== STEPS;
  if (wizardStep === 1) refreshHardwareWizard();
  if (wizardStep === 3) renderBootstrapList(latestView?.bootstrapStatus);
  if (wizardStep === STEPS) {
    drawFirstTasks();
    showReady();
    lookForHerBrain();
    refreshPolicyAuditWizard();
  }
}

const wizardDirtyFields = new Set<
  "brain" | "early" | "language" | "voice" | "alwaysListening"
>();

/** Opens where it was left, or at the first step. */
export function openWizard(step = rememberedStep()): void {
  wizardOpenedOnce = true;
  installWizardFocusTrap();
  wizardDirtyFields.clear();
  const dialog = element("onboarding-wizard");
  if (dialog.hidden) {
    previousWizardFocus =
      typeof HTMLElement === "function" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }
  element("wiz-finish-note").textContent = "";
  dialog.hidden = false;
  if (!built) {
    built = true;
    mountSlotsIn(dialog);
    wireSteps();
  }
  if (latestView) fillWizard(latestView);
  setWizardBackgroundInert(dialog, true);
  showWizardStep(step);
  // The step itself, so that a screen reader starts with what it asks.
  dialog.focus();
}

function fillWizard(view: SettingsView): void {
  const wizardOpen = !element("onboarding-wizard").hidden;
  renderHelperModels("wiz-helper-models", "wiz-helper-models-note", view, onFreshView);
  showHerPicture(element<HTMLImageElement>("wiz-picture"), view, "full");
  const address = element<HTMLInputElement>("wiz-user-address");
  if (document.activeElement !== address) address.value = view.character.userAddress;
  const brainSelect = element<HTMLSelectElement>("wiz-brain-select");
  const prevBrain = brainSelect.value;
  fill(
    brainSelect,
    [
      { value: "auto", label: "Choose for this computer" },
      ...view.brains.map((b) => ({ value: b.id, label: b.label })),
    ],
    wizardOpen && wizardDirtyFields.has("brain") && prevBrain
      ? prevBrain
      : (view.brainOnItsWay ?? view.brain),
  );
  const langSelect = element<HTMLSelectElement>("wiz-language");
  const prevLang = langSelect.value;
  fill(
    langSelect,
    view.languages.map((language) => ({ value: language.code, label: language.label })),
    wizardOpen && wizardDirtyFields.has("language") && prevLang ? prevLang : view.language,
  );
  const voiceList = view.voices.length > 0 ? view.voices : [...BUNDLED_VOICE_NAMES];
  const voiceSelect = element<HTMLSelectElement>("wiz-voice");
  const prevVoice = voiceSelect.value;
  const desiredVoice =
    wizardOpen && wizardDirtyFields.has("voice") && prevVoice
      ? prevVoice
      : voiceList.includes(view.voiceDesign)
        ? view.voiceDesign
        : (voiceList[0] ?? "aria");
  fill(
    voiceSelect,
    voiceList.map((name) => {
      const cap = `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`;
      if (view.designedVoicesReady) return { value: name, label: cap };
      const tag = BUILTIN_ONNX_VOICE_NAMES.has(name.toLowerCase()) ? "ready" : "sample";
      return { value: name, label: `${cap} (${tag})` };
    }),
    desiredVoice,
  );
  if (!(wizardOpen && wizardDirtyFields.has("alwaysListening"))) {
    element<HTMLInputElement>("wiz-always-listening").checked = view.alwaysListening;
  }
  showOffer();
  // She may have changed over to another brain.
  if (wizardOpen && wizardStep === STEPS) lookForHerBrain();
}

export function showOnboarding(view: SettingsView): void {
  latestView = view;
  if (built) fillWizard(view);
  if (!view.onboardingComplete && !wizardOpenedOnce && !wizardDismissed) openWizard();
}

let onFreshView: (view: SettingsView) => void = () => undefined;
let savePatch: (patch: SettingsPatch) => Promise<boolean> = () => Promise.resolve(false);

function leave(): void {
  wizardDismissed = true;
  closeWizardDialog();
}

export function wireOnboarding(
  onView: (view: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  onFreshView = onView;
  savePatch = save;
  element<HTMLButtonElement>("open-wizard").addEventListener("click", () => {
    wizardDismissed = false;
    openWizard(latestView?.onboardingComplete ? 1 : rememberedStep());
  });
}

/** Everything inside the set-up, wired when it is first opened. */
function wireSteps(): void {
  onDownload((now) => {
    const arrived = now.arrived.length > (download?.arrived.length ?? 0);
    download = now;
    if (arrived && wizardStep === 1) refreshDiskSpaceWizard();
    showOffer();
    if (wizardStep === STEPS) showReady();
  });
  element<HTMLButtonElement>("wiz-skip").addEventListener("click", leave);
  element<HTMLButtonElement>("wiz-prev").addEventListener("click", () =>
    showWizardStep(wizardStep - 1),
  );
  element<HTMLButtonElement>("wiz-next").addEventListener("click", () =>
    showWizardStep(wizardStep + 1),
  );
  element<HTMLButtonElement>("wiz-hw-refresh").addEventListener("click", refreshHardwareWizard);
  element<HTMLSelectElement>("wiz-brain-select").addEventListener("change", () => {
    wizardDirtyFields.add("brain");
    space = null;
    showOffer();
    refreshDiskSpaceWizard();
    refreshHardwareFitWizard();
  });
  element<HTMLInputElement>("wiz-early").addEventListener("change", () => {
    wizardDirtyFields.add("early");
    showOffer();
  });
  element<HTMLSelectElement>("wiz-voice").addEventListener("change", (event) => {
    wizardDirtyFields.add("voice");
    // A voice that needs nothing more is hers at once; for the others there is only a sample.
    const { value } = event.currentTarget as HTMLSelectElement;
    const { patch, statusText } = planHonestVoicePreview(
      value,
      latestView?.designedVoicesReady === true,
    );
    element("wiz-voice-status").textContent = patch ? "" : statusText;
    if (patch) void savePatch(patch);
  });
  const address = element<HTMLInputElement>("wiz-user-address");
  address.addEventListener("change", () => {
    void savePatch({ character: { userAddress: address.value.trim() } });
  });

  const discover = element<HTMLButtonElement>("wiz-discover-local-btn");
  discover.addEventListener("click", () => {
    const status = element("wiz-discover-local-status");
    discover.disabled = true;
    status.textContent = "Looking.";
    void bridge.onboardingShipping
      ?.discoverLocalServers()
      .then((res) => {
        renderDiscoveredLocalServers(res, onFreshView);
        refreshHardwareFitWizard();
      })
      .catch((error: unknown) => {
        status.textContent = ipcErrorText(error, "That did not work.");
      })
      .finally(() => {
        discover.disabled = false;
      });
  });

  const fetchButton = element<HTMLButtonElement>("wiz-use-recommended");
  fetchButton.addEventListener("click", () => {
    const note = element("wiz-hw-reason");
    const here = space?.chosen.alreadyDownloaded === true;
    starting = true;
    fetchButton.disabled = true;
    note.textContent = "";
    void fetchBrain(chosenTier(), wantsSmallFirst())
      .then(({ view }) => {
        if (view) onFreshView(view);
        if (here) showWizardStep(wizardStep + 1);
        else note.textContent = "It goes on by itself. Let's do the rest meanwhile.";
      })
      .catch((error: unknown) => {
        note.textContent = ipcErrorText(error, "The download could not be started.");
      })
      .finally(() => {
        starting = false;
        showOffer();
        if (!fetchButton.hidden) return;
        element<HTMLButtonElement>("wiz-next").focus();
      });
  });

  element<HTMLButtonElement>("wiz-preview-avatar").addEventListener("click", () =>
    bridge.previewAvatarWindow(),
  );
  element<HTMLButtonElement>("wiz-import-avatar").addEventListener("click", () =>
    bridge.importAvatarModel(),
  );
  element<HTMLSelectElement>("wiz-language").addEventListener("change", (event) => {
    wizardDirtyFields.add("language");
    void savePatch({
      language: (event.currentTarget as HTMLSelectElement).value as SettingsView["language"],
    });
  });
  element<HTMLInputElement>("wiz-always-listening").addEventListener("change", (event) => {
    wizardDirtyFields.add("alwaysListening");
    void savePatch({ alwaysListening: (event.currentTarget as HTMLInputElement).checked });
  });
  element<HTMLButtonElement>("wiz-voice-preview").addEventListener("click", () => {
    const voice = element<HTMLSelectElement>("wiz-voice").value;
    const note = element("wiz-voice-status");
    note.textContent = "One moment.";
    void bridge
      .previewVoice(voice)
      .then((dataUri) => {
        if (!dataUri) {
          note.textContent = "There is no sample of this voice.";
          return;
        }
        if (activePreviewAudio) activePreviewAudio.pause();
        activePreviewAudio = new Audio(dataUri);
        void activePreviewAudio.play().catch(() => {
          note.textContent = "It could not be played.";
        });
        const plan = planHonestVoicePreview(voice, latestView?.designedVoicesReady === true);
        note.textContent = plan.statusText;
        if (plan.patch) {
          void savePatch(plan.patch);
        }
      })
      .catch(() => {
        note.textContent = "It could not be played.";
      });
  });
  element<HTMLButtonElement>("wiz-audit-rerun").addEventListener("click", () =>
    refreshPolicyAuditWizard(),
  );
  element<HTMLButtonElement>("wiz-finish").addEventListener("click", () => {
    const note = element("wiz-finish-note");
    note.textContent = "";
    void savePatch({ onboardingComplete: true }).then((saved) => {
      if (saved) {
        wizardDirtyFields.clear();
        rememberStep(null);
        closeWizardDialog();
        return;
      }
      // The reason is stamped on the page behind this window, where it cannot be seen:
      // closing here would look like finishing, and the wizard would be back at next start.
      note.textContent = `Set-up is not marked finished: ${stamped() || "the change could not be saved."}`;
    });
  });
}
