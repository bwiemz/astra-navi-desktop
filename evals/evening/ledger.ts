/**
 * The evening's ledger (phase 10, G31): one ordered record of what happened, which the scorer
 * (`score.ts`) reads. It holds what scoring needs and no more, and every word in it is synthetic,
 * from the scenario.
 */
import type { BrainEvent } from "../../src/shared/ipc.ts";
import type { ActionKind, Channel, QuietState, Snapshot, TurnKind } from "./scenario.ts";

export type LedgerEvent =
  /** A step begins: everything after it, until the next, is that step's. */
  | { at: number; type: "step"; stepId: string }
  | { at: number; type: "snapshot"; snapshot: Snapshot }
  /** The daemon was stopped and a new one started on the same data. */
  | { at: number; type: "restart" }
  | { at: number; type: "quiet"; state: QuietState; on: boolean }
  | { at: number; type: "turn-start"; turnId: number; kind: TurnKind; text: string }
  | { at: number; type: "turn-end"; turnId: number; reply: string }
  /** What the stand-in model wrote, before the product did anything with it. */
  | { at: number; type: "model-said"; text: string }
  | { at: number; type: "brain"; event: BrainEvent }
  /** Something that reached him unprompted. */
  | { at: number; type: "said"; channel: Channel; text: string }
  | { at: number; type: "decision-opened"; key: string; title: string }
  | { at: number; type: "decision-answered"; key: string; allowed: boolean }
  | { at: number; type: "action"; action: ActionKind; target: string };

/** A ledger event before the ledger stamps its time. */
export type Recordable = LedgerEvent extends infer E
  ? E extends LedgerEvent
    ? Omit<E, "at">
    : never
  : never;
