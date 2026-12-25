import type { HardwareRecommendationView, SettingsView } from "../../../shared/settings.ts";
import { fetchBrain, gigabytes, onDownload, type BrainDownload } from "./downloads.ts";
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
  readonly freeBytes: Map<string, { readonly free: number; readonly enough: boolean }>;
}

const facts: Facts = { hardware: null, tooBig: new Set(), here: new Set(), freeBytes: new Map() };
let view: SettingsView | null = null;
let download: BrainDownload | null = null;
/** The card that was pressed and is not on this PC yet. */
let wanted: Tier | null = null;

function inUse(): string {
  const brain = view?.brain ?? "";
  return brain === "auto" ? (facts.hardware?.recommendedTier ?? "") : brain;
}

const coming = (id: string): boolean =>
  download !== null &&
  download.tier === id &&
  (download.state === "downloading" ||
    download.state === "verifying" ||
    download.state === "paused");

/** One of the five things a card can say, and whether it is good news. */
function tagOf(id: Tier): readonly [text: string, good: boolean] | null {
  if (coming(id) && download) return [`Downloading ${download.percent} %`, false];
  if (facts.tooBig.has(id)) return ["Too big for this PC", false];
  if (facts.hardware?.recommendedTier === id) return ["Best for this PC", true];
  if (facts.here.has(id)) return id === inUse() ? null : ["On this PC", true];
  const bytes = view?.brains.find((brain) => brain.id === id)?.bytes;
  return bytes ? [`${gigabytes(bytes)} download`, false] : null;
}

interface Card {
  readonly id: Tier;
  readonly about: string;
  readonly radio: HTMLInputElement;
  readonly words: HTMLElement;
  readonly tag: HTMLElement;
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
      const tag = document.createElement("span");
      state.append(tag);
      card.append(radio, title, words, state);
      cards.push({ id, about, radio, words, tag });
      return card;
    }),
  );
}

function draw(): void {
  const chosen = wanted ?? inUse();
  for (const { id, about, radio, words, tag } of cards) {
    radio.checked = id === chosen;
    const needs = view?.brains.find((brain) => brain.id === id)?.vramGb;
    words.textContent =
      facts.tooBig.has(id) && needs ? `${about} Needs ${needs} GB of graphics memory.` : about;
    const [text, good] = tagOf(id) ?? ["", false];
    tag.className = good ? "tag tag-ok" : "tag";
    tag.textContent = text;
    tag.hidden = text === "";
  }
  drawOffer();
}

function drawOffer(): void {
  const offer = element("brain-offer");
  const note = element("brain-choice-note");
  const button = element<HTMLButtonElement>("brain-get");
  const other = view?.brains.find((brain) => brain.id === view?.brain);
  button.hidden = wanted === null;
  if (wanted) {
    const bytes = view?.brains.find((brain) => brain.id === wanted)?.bytes;
    const space = facts.freeBytes.get(wanted);
    const size = bytes ? gigabytes(bytes) : "";
    note.textContent = [
      `This brain is not on this PC yet${size ? `. It is ${size}, from Hugging Face` : ""}.`,
      space
        ? space.enough
          ? `${gigabytes(space.free)} are free.`
          : `Only ${gigabytes(space.free)} are free, which is not enough.`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    button.textContent = size ? `Download ${size}` : "Download it";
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
  if (facts.here.has(id) || id === inUse()) {
    wanted = null;
    if (id === inUse()) draw();
    else void page.save({ brain: id });
    return;
  }
  wanted = id;
  draw();
}

function look(): void {
  void bridge
    .hardwareProfile()
    .then((hardware) => {
      facts.hardware = hardware;
      draw();
    })
    .catch(() => undefined);
  for (const { id } of CHOICES) {
    void bridge
      .checkDiskSpace(id)
      .then((space) => {
        if (space.alreadyDownloaded) facts.here.add(id);
        else facts.here.delete(id);
        facts.freeBytes.set(id, { free: space.availableBytes, enough: space.enough });
        draw();
      })
      .catch(() => undefined);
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
  element<HTMLButtonElement>("brain-get").addEventListener("click", (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    const tier = wanted;
    if (!tier) return;
    button.disabled = true;
    void fetchBrain(tier)
      .then(({ view: fresh }) => {
        wanted = null;
        if (fresh) page.show(fresh);
      })
      .catch((error: unknown) => {
        element("brain-choice-note").textContent = ipcErrorText(
          error,
          "The download could not be started.",
        );
      })
      .finally(() => {
        button.disabled = false;
      });
  });
  onDownload((now) => {
    const arrived = now.state === "ready" && download !== null && download.state !== "ready";
    download = now;
    if (arrived) facts.here.add(now.tier);
    draw();
  });
  look();
  return (now) => {
    view = now;
    draw();
  };
}
