import type { HardwareRecommendationView, SettingsView } from "../../../shared/settings.ts";
import {
  fetchBrain,
  gigabytes,
  onDownload,
  pauseOrGoOn,
  type BrainDownload,
} from "./downloads.ts";
import { bridge, element, ipcErrorText } from "./dom.ts";
import type { PageContext } from "./pageContext.ts";

/**
 * Her brain as one choice of three. A brain that is not on this PC is not chosen by the click:
 * it says how large it is, and only the button under the cards downloads it.
 */

const CHOICES = [
  { id: "small", name: "Small", about: "Quick, short answers. Leaves the most room for games." },
  { id: "standard", name: "Standard", about: "Good at everyday questions, files and plans." },
  { id: "large", name: "Large", about: "Better at long, difficult work." },
] as const;

type Tier = (typeof CHOICES)[number]["id"];

interface Facts {
  hardware: HardwareRecommendationView | null;
  readonly tooBig: Set<string>;
  readonly here: Set<string>;
  readonly freeBytes: Map<string, { readonly free: number; readonly enough: boolean; readonly left?: number | undefined }>;
}

const facts: Facts = { hardware: null, tooBig: new Set(), here: new Set(), freeBytes: new Map() };
let view: SettingsView | null = null;
let download: BrainDownload | null = null;
/** The card that was pressed and is not on this PC yet. */
let wanted: string | null = null;
/** From the press on the button under the cards until the app has answered. */
let asking = false;

/** "auto" stands for the brain that suits this PC. */
const byName = (tier: string): string =>
  tier === "auto" ? (facts.hardware?.recommendedTier ?? "") : tier;

const inUse = (): string => byName(view?.brain ?? "");

const COMING_WORDS = {
  downloading: "Downloading",
  verifying: "Checking",
  paused: "Paused at",
  error: "Stopped at",
} as const;

type Coming = BrainDownload & { readonly state: keyof typeof COMING_WORDS };

const isComing = (now: BrainDownload | null): now is Coming =>
  now !== null && now.state in COMING_WORDS;

/** The download of this brain, while there is one that is not finished. */
const comingAs = (id: string): Coming | null =>
  isComing(download) && byName(download.tier) === id ? download : null;

/** What she does by herself once a brain that is coming is here; `null` when she does nothing. */
function whenItIsHere(id: string, coming: Coming): string | null {
  const next = byName(view?.brainOnItsWay ?? "");
  if (id === inUse() || id === next)
    return "She changes over to it by herself as soon as it is here.";
  // The small one of the two, which is there for the time until the better one is.
  return next !== "" && coming.followedBy !== null
    ? "She uses it until the better one is here."
    : null;
}

/** The brain she is set to use, when it is not on this PC: also one without a card. */
function missing(): string | null {
  if (view?.inference.provider === "openai-compatible") return null;
  const id = inUse();
  const isOneToFetch = view?.brains.some((brain) => brain.id === id) === true;
  return isOneToFetch && facts.freeBytes.has(id) && !facts.here.has(id) ? id : null;
}

type Tag = readonly [text: string, good: boolean];

/** What a card says under its words, and whether that is good news. One that is here says so. */
function tagsOf(id: Tier): Tag[] {
  const coming = comingAs(id);
  if (coming) return [[`${COMING_WORDS[coming.state]} ${coming.percent} %`, false]];
  const tags: Tag[] = [];
  if (facts.tooBig.has(id)) tags.push(["Too big for this PC", false]);
  else if (facts.hardware?.recommendedTier === id) tags.push(["Best for this PC", true]);
  if (facts.here.has(id)) tags.push(["On this PC", true]);
  if (tags.length > 0) return tags;
  const bytes = view?.brains.find((brain) => brain.id === id)?.bytes;
  return bytes ? [[`${gigabytes(bytes)} download`, false]] : [];
}

interface Card {
  readonly id: Tier;
  readonly about: string;
  readonly radio: HTMLInputElement;
  readonly words: HTMLElement;
  readonly state: HTMLElement;
}

/** Built once and written into afterwards: a card must not be replaced while it is pressed. */
const cards: Card[] = [];

function buildCards(page: PageContext): void {
  element("brain-choices").replaceChildren(
    ...CHOICES.map(({ id, name, about }) => {
      const card = document.createElement("label");
      card.className = "choice";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "brain-choice";
      radio.value = id;
      radio.addEventListener("change", () => choose(page, id));
      const title = document.createElement("b");
      title.textContent = name;
      const words = document.createElement("span");
      words.className = "sub";
      const state = document.createElement("span");
      state.className = "state";
      card.append(radio, title, words, state);
      cards.push({ id, about, radio, words, state });
      return card;
    }),
  );
}

function draw(): void {
  const chosen = wanted ?? inUse();
  const button = element<HTMLButtonElement>("brain-get");
  const atButton = document.activeElement === button;
  for (const { id, about, radio, words, state } of cards) {
    radio.checked = id === chosen;
    const needs = view?.brains.find((brain) => brain.id === id)?.vramGb;
    words.textContent =
      facts.tooBig.has(id) && needs ? `${about} Needs ${needs} GB of graphics memory.` : about;
    state.replaceChildren(
      ...tagsOf(id).map(([text, good]) => {
        const tag = document.createElement("span");
        tag.className = good ? "tag tag-ok" : "tag";
        tag.textContent = text;
        return tag;
      }),
    );
  }
  drawOffer();
  // A button that goes must not leave the keyboard nowhere.
  if (atButton && (button.hidden || element("brain-offer").hidden)) {
    cards.find(({ radio }) => radio.checked)?.radio.focus();
  }
}

function drawOffer(): void {
  const offer = element("brain-offer");
  const note = element("brain-choice-note");
  const button = element<HTMLButtonElement>("brain-get");
  const other = view?.brains.find((brain) => brain.id === view?.brain);
  const asked = wanted ?? missing();
  button.hidden = asked === null;
  const coming = asked ? comingAs(asked) : null;
  if (asked && coming) {
    // One download is enough: the button goes on with it, or makes this brain the one she uses.
    const waits = coming.state === "paused" || coming.state === "error";
    const after = whenItIsHere(asked, coming);
    note.textContent = waits
      ? coming.line
      : `It is on its way. ${after ?? "She stays with the brain she uses now."}`;
    button.hidden = after !== null && !waits;
    button.disabled = false;
    button.textContent = !waits
      ? "Use it when it is here"
      : coming.state === "error"
        ? "Try again"
        : "Go on";
    offer.hidden = false;
    return;
  }
  if (asked) {
    const bytes = view?.brains.find((brain) => brain.id === asked)?.bytes;
    const space = facts.freeBytes.get(asked);
    const size = bytes ? gigabytes(bytes) : "";
    // A download he gave up leaves its part here, and the next one goes on from there.
    const left = bytes && space?.left !== undefined && space.left < bytes ? gigabytes(space.left) : "";
    const which = CHOICES.some(({ id }) => id === asked)
      ? "This brain"
      : "The brain you chose under Technical details";
    note.textContent = [
      left
        ? `${which} is not all here yet. ${left} of its ${size} are still to come, from Hugging Face.`
        : `${which} is not on this PC yet${size ? `. It is ${size}, from Hugging Face` : ""}.`,
      space
        ? space.enough
          ? `${gigabytes(space.free)} are free.`
          : `Only ${gigabytes(space.free)} are free, which is not enough.`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    button.textContent = left ? `Download the other ${left}` : size ? `Download ${size}` : "Download it";
    button.disabled = space?.enough === false;
    offer.hidden = false;
    return;
  }
  // A brain without a card of its own is named, so that no card seems to be missing its mark.
  const own = view !== null && view.brain !== "auto" && !CHOICES.some(({ id }) => id === view?.brain);
  offer.hidden = !own;
  note.textContent = own
    ? `She uses another brain: ${other?.label ?? view?.brain ?? ""}. You chose it under Technical details.`
    : "";
}

function choose(page: PageContext, id: Tier): void {
  lookAtDisk(id);
  if (facts.here.has(id) || id === inUse()) {
    wanted = null;
    if (id === inUse()) draw();
    else void page.save({ brain: id });
    return;
  }
  wanted = id;
  draw();
}

function lookAtDisk(id: string): void {
  void bridge
    .checkDiskSpace(id)
    .then((space) => {
      if (space.alreadyDownloaded) facts.here.add(id);
      else facts.here.delete(id);
      facts.freeBytes.set(id, { free: space.availableBytes, enough: space.enough, left: space.leftToFetch });
      if (wanted === id && space.alreadyDownloaded) wanted = null;
      draw();
    })
    .catch(() => undefined);
}

const isWithoutCard = (brain: string): boolean =>
  view?.brains.some(({ id }) => id === brain) === true && !CHOICES.some(({ id }) => id === brain);

function lookAtDisks(): void {
  CHOICES.forEach(({ id }) => lookAtDisk(id));
  if (view && isWithoutCard(view.brain)) lookAtDisk(view.brain);
}

function lookAtPc(): void {
  void bridge
    .hardwareProfile()
    .then((hardware) => {
      facts.hardware = hardware;
      draw();
    })
    .catch(() => undefined);
  for (const { id } of CHOICES) {
    void bridge.onboardingShipping
      ?.assessHardwareFit(id)
      .then((fit) => {
        if (fit.tier === "use-local-server") facts.tooBig.add(id);
        else facts.tooBig.delete(id);
        draw();
      })
      .catch(() => undefined);
  }
}

export function wireBrainChoices(page: PageContext): (now: SettingsView) => void {
  buildCards(page);
  element<HTMLButtonElement>("brain-get").addEventListener("click", () => {
    const tier = wanted ?? missing();
    if (!tier || asking) return;
    const coming = comingAs(tier);
    if (coming && whenItIsHere(tier, coming) !== null) {
      pauseOrGoOn();
      return;
    }
    // Not `disabled` meanwhile: that would take the keyboard away from the button.
    asking = true;
    void fetchBrain(tier)
      .catch((error: unknown) => {
        element("brain-choice-note").textContent = ipcErrorText(
          error,
          "The download could not be started.",
        );
      })
      .finally(() => {
        asking = false;
      });
  });
  onDownload((now) => {
    const arrived = download !== null && now.arrived.length > download.arrived.length;
    const isGivenUp = download !== null && download.state !== "idle" && now.state === "idle";
    download = now;
    if (arrived || isGivenUp) lookAtDisks();
    draw();
  });
  lookAtDisks();
  lookAtPc();
  return (now) => {
    const chosenBefore = view?.brain;
    view = now;
    if (now.brain !== chosenBefore && isWithoutCard(now.brain)) lookAtDisk(now.brain);
    draw();
  };
}
