/** What her body plays as a reply opens: the nod, or nothing. */
export type ReplyStartOutcome = "success" | null;

/**
 * What this turn's tools really did, for her reply's opening (G32): she nods only when a step
 * ended ok, or when no step's end is known (skills and workflows send none). Steps that all ended
 * doing nothing, his no among them, open the reply plainly: no nod, and no shrug either.
 */
export class ReplyStartTally {
  private shown = 0;
  private endedOk = 0;
  private endedFailed = 0;

  /** A tool's step joined the trail (`activity`). */
  stepShown(): void {
    this.shown += 1;
  }

  /** The tool behind the last step ended (`activity-ended`); `ok` false when it did nothing. */
  stepEnded(ok: boolean): void {
    if (ok) this.endedOk += 1;
    else this.endedFailed += 1;
  }

  /**
   * He answered a question of hers (`permission-resolved`). A no is a step that did nothing,
   * counted here because the gate sends no `activity` for it. A yes counts nothing by itself: the
   * `activity` that follows it is its step.
   */
  answered(allowed: boolean): void {
    if (!allowed) this.endedFailed += 1;
  }

  /** What the reply opening now plays; the count starts again after it. */
  take(): ReplyStartOutcome {
    const outcome = this.outcome();
    this.reset();
    return outcome;
  }

  reset(): void {
    this.shown = 0;
    this.endedOk = 0;
    this.endedFailed = 0;
  }

  private outcome(): ReplyStartOutcome {
    if (this.shown === 0) return null;
    if (this.endedOk > 0) return "success";
    return this.endedFailed > 0 ? null : "success";
  }
}
