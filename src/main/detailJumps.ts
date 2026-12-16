import { randomUUID } from "node:crypto";
import {
  canonicalizeWorkspaceDir,
  type IdeBridgeServer,
  type OpenCheck,
} from "../core/ideBridge.ts";
import type { BrainEvent, DetailItem, IdeCanOpenAnswer, IdeOpenAnswer } from "../shared/ipc.ts";

/**
 * The jump under each card item (8B-3b). An item's absolute `openPath` and its approved build
 * `root` stay in desktop main: the window gets an opaque `jumpId` instead, asks by id whether it
 * can be opened now, and opens by id. Nothing here is written to disk; the ids last the session.
 */

/** How many ids are kept: the last 200 items. */
export const DETAIL_JUMPS_MAX = 200;

/** A click on an id this window was never given, or one long gone. */
export const UNKNOWN_JUMP = "That item can no longer be opened from here.";

/** A refusal whose words name a path that is not the item's own, which never goes to the window. */
export const COULD_NOT_OPEN = "Her editor could not open that file.";

const BRIDGE_DOWN = "IDE Bridge is not running.";

/** Words that still name a path: an absolute one, a drive, a share or a URI. */
const PATH_IN_WORDS = /(?:^|[\s"'`(=:,[])(?:\/|[A-Za-z]:[\\/]|\\\\)|[A-Za-z][A-Za-z0-9+.-]*:\/\//;

const REASON_MAX = 300;

/**
 * What main's log is told of an error here: its name only. Its words may name a path, and paths
 * stay out of logs as they stay out of the window.
 */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export interface DetailJumpsDeps {
  bridge: () => IdeBridgeServer | null;
  /** Build watch's approved roots, read live in memory (`commitments.approvedRoots()`); no disk. */
  approvedRoots: () => readonly string[];
  max?: number;
}

interface Jump {
  openPath: string;
  line: number | undefined;
  column: number | undefined;
  /** The file as the card shows it: what a refusal names instead of a path. */
  shown: string;
  /** The item's root, canonical, when it was approved at issue; else null. */
  root: string | null;
  /** The file half opens it only with `root`: it counts only while that is still approved. */
  needsRoot: boolean;
  /** The file half, settled once at issue. */
  file: OpenCheck<{ file: string }>;
}

/** An item as the window and the voice get it: the shown fields only, never `openPath` or `root`. */
export function shownItem(item: DetailItem): DetailItem {
  const shown: DetailItem = { source: item.source, text: item.text };
  if (item.file !== undefined) shown.file = item.file;
  if (item.line !== undefined) shown.line = item.line;
  if (item.column !== undefined) shown.column = item.column;
  if (item.severity !== undefined) shown.severity = item.severity;
  if (item.code !== undefined) shown.code = item.code;
  if (item.resolved !== undefined) shown.resolved = item.resolved;
  if (item.offerId !== undefined) shown.offerId = item.offerId;
  if (item.storyId !== undefined) shown.storyId = item.storyId;
  return shown;
}

export class DetailJumps {
  private readonly deps: DetailJumpsDeps;
  private readonly max: number;
  /** In the order issued, so the oldest go first. */
  private readonly jumps = new Map<string, Jump>();

  constructor(deps: DetailJumpsDeps) {
    this.deps = deps;
    this.max = deps.max ?? DETAIL_JUMPS_MAX;
  }

  /** Strips openPath and root, issues jumpIds, and settles each file half once (async). */
  async issue(items: readonly DetailItem[]): Promise<DetailItem[]> {
    const bridge = this.deps.bridge();
    const approved = items.some((item) => typeof item.root === "string") ? this.liveRoots() : [];
    const settled = await Promise.all(
      items.map((item) =>
        typeof item.openPath === "string" ? this.settle(bridge, item, approved) : null,
      ),
    );
    return items.map((item, at) => {
      const shown = shownItem(item);
      const jump = settled[at];
      if (!jump) return shown;
      const jumpId = randomUUID();
      this.jumps.set(jumpId, jump);
      for (const oldest of this.jumps.keys()) {
        if (this.jumps.size <= this.max) break;
        this.jumps.delete(oldest);
      }
      return { ...shown, jumpId };
    });
  }

  /** Which ids can be opened now: the stored file half plus a live session half. */
  canOpen(ids: readonly string[]): IdeCanOpenAnswer {
    const bridge = this.deps.bridge();
    let approved: readonly string[] | undefined;
    const live = (): readonly string[] => (approved ??= this.liveRoots());
    return Object.fromEntries(
      ids.map((id) => {
        const jump = this.jumps.get(id);
        if (!bridge || !jump?.file.ok) return [id, null];
        const roots = jump.root === null ? [] : this.stillApproved(jump, live());
        if (jump.needsRoot && roots.length === 0) return [id, null];
        try {
          const session = bridge.openSessionFor(jump.file.file, roots);
          return [id, session.ok ? { ide: session.ide } : null];
        } catch (error) {
          // A throw's words could name a path, and they would reach the window: just no.
          console.warn("[detail-jumps] can-open's session check threw:", errorName(error));
          return [id, null];
        }
      }),
    );
  }

  /** Opens an id: the whole of `openLocation` again, disk and session, with the live roots. */
  async open(id: string): Promise<IdeOpenAnswer> {
    const jump = this.jumps.get(id);
    if (!jump) return { ok: false, reason: UNKNOWN_JUMP };
    const bridge = this.deps.bridge();
    if (!bridge) return { ok: false, reason: BRIDGE_DOWN };
    const roots = jump.root === null ? [] : this.stillApproved(jump, this.liveRoots());
    try {
      const opened = await bridge.openLocation(
        {
          file: jump.openPath,
          line: jump.line ?? 1,
          ...(jump.column === undefined ? {} : { column: jump.column }),
        },
        roots,
      );
      return opened.ok
        ? { ok: true }
        : { ok: false, reason: plainReason(opened.reason ?? COULD_NOT_OPEN, jump) };
    } catch (error) {
      // A refusal on policy throws: the window gets its words only, never a stack.
      const words = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: plainReason(words, jump) };
    }
  }

  private async settle(
    bridge: IdeBridgeServer | null,
    item: DetailItem,
    approved: readonly string[],
  ): Promise<Jump> {
    const openPath = item.openPath ?? "";
    const root = canonicalRoot(item.root, approved);
    const jump = {
      openPath,
      line: item.line,
      column: item.column,
      shown: item.file || "the file",
      root,
    };
    if (!bridge) {
      return {
        ...jump,
        needsRoot: false,
        file: { ok: false, refused: false, reason: BRIDGE_DOWN },
      };
    }
    try {
      const own = await bridge.checkOpenFile(openPath);
      if (own.ok || root === null) return { ...jump, needsRoot: false, file: own };
      // Only outside her own folders does the item's root count, and then only while approved.
      const file = await bridge.checkOpenFile(openPath, [root]);
      return { ...jump, needsRoot: file.ok, file };
    } catch (error) {
      console.warn(
        "[detail-jumps] a card item's file check threw; it gets no jump:",
        errorName(error),
      );
      const reason = error instanceof Error ? error.message : String(error);
      return { ...jump, needsRoot: false, file: { ok: false, refused: true, reason } };
    }
  }

  /** The approved roots as they are now, canonical; one that is no folder now drops out. */
  private liveRoots(): string[] {
    const roots: string[] = [];
    for (const dir of this.deps.approvedRoots()) {
      try {
        roots.push(canonicalizeWorkspaceDir(dir));
      } catch {
        // Gone, moved or never a folder: it holds nothing.
      }
    }
    return roots;
  }

  /** `[root]` while the jump's root is still among the live approved roots, else none. */
  private stillApproved(jump: Jump, approved: readonly string[]): string[] {
    return jump.root !== null && approved.includes(jump.root) ? [jump.root] : [];
  }
}

/** The item's root, canonical, when it is one of the approved roots; else null. */
function canonicalRoot(root: string | undefined, approved: readonly string[]): string | null {
  if (typeof root !== "string") return null;
  try {
    const canon = canonicalizeWorkspaceDir(root);
    return approved.includes(canon) ? canon : null;
  } catch {
    return null;
  }
}

/**
 * A refusal in words the window may show: its first line only, with the item's file named as the
 * card names it. Words that still name any other path give `COULD_NOT_OPEN` instead.
 */
function plainReason(reason: string, jump: Jump): string {
  let words = reason.split("\n")[0]?.trim() ?? "";
  // Not the root: words about the root alone would then misname the file.
  const paths = [jump.openPath, jump.file.ok ? jump.file.file : null];
  for (const path of paths) {
    if (path) words = words.split(path).join(jump.shown);
  }
  if (!words || PATH_IN_WORDS.test(words)) return COULD_NOT_OPEN;
  return words.slice(0, REASON_MAX);
}

/**
 * One brain event as desktop main passes it on, for both fan-outs (embedded and attached). A
 * `detail` event loses its paths at once and is handed back for the voice in this same tick, so
 * it still comes before `reply-end`; the window gets it once its jump ids are issued, or without
 * them when issuing fails. Every other event goes to the window as it is, now. A `detail` whose
 * items are no list of items (from the daemon link, only as well formed as it came) is dropped
 * for both, logged by its tag alone, and null is handed back: nothing to pass to the voice.
 * His marks ("these two", 8A) may hold a path too: a `marks` event goes to `marks` alone, which
 * strips it the same way, and never to the window as it came.
 */
export function relayBrainEvent(
  event: BrainEvent,
  jumps: DetailJumps,
  toWindow: (event: BrainEvent) => void,
  marks?: { onMarks(view: unknown): void; onEvent?(event: BrainEvent): void },
): BrainEvent | null {
  if (event.type === "marks") {
    marks?.onMarks(event.view);
    return null;
  }
  // Her reply opening and ending, and his next turn: his marks are highlighted between them.
  marks?.onEvent?.(event);
  if (event.type !== "detail") {
    toWindow(event);
    return event;
  }
  const items: unknown = event.items;
  if (!Array.isArray(items) || !items.every((x) => typeof x === "object" && x !== null)) {
    console.warn("[detail-jumps] a malformed card was dropped");
    return null;
  }
  const stripped = { ...event, items: event.items.map(shownItem) };
  void jumps
    .issue(event.items)
    .then(
      (items): BrainEvent => ({ ...stripped, items }),
      (error: unknown): BrainEvent => {
        console.warn(
          "[detail-jumps] issuing failed; the card goes without jumps:",
          errorName(error),
        );
        return stripped;
      },
    )
    .then(toWindow)
    .catch((error: unknown) => {
      console.warn("[detail-jumps] the card could not reach the window:", errorName(error));
    });
  return stripped;
}
