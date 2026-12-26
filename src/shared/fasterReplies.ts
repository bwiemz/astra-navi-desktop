import type { FasterRepliesStatus } from "../core/fasterReplies.ts";

/** The small model that writes ahead for her brain: whether it is in use, and why not. */
export type FasterRepliesView = FasterRepliesStatus;

export interface FasterRepliesChange {
  /** "allow" is the user's yes to its download; "remove" stops one, or deletes the file. */
  readonly do: "allow" | "remove";
  /** The helper as the view named it; a yes to one is never a yes to another. */
  readonly id: string;
}
