import { cardHoldsError, type DetailItem } from "../../shared/ipc.ts";

/** What her body plays as a reply opens: the nod, or nothing. */
export type ReplyStartOutcome = "success" | null;

/**
 * What this turn's tools really did, for her reply's opening (G32): she nods only when a step
 * ended ok, or when no step's end is known (skills and workflows send none). Steps that all ended
 * doing nothing, his no among them, open the reply plainly: no nod, and no shrug either. So does a
 * reply whose card already holds an error (G37); one noted after she nodded gets her shrug when
 * the card comes.
 */
export class ReplyStartTally {
  private shown = 0;
  private endedOk = 0;
  private endedFailed = 0;
  /** The reply being written, by its `status: thinking` id. */
  private reply: string | null = null;
  /** The reply she nodded as it opened, until its card comes or her next reply begins. */
  private nodded: string | null = null;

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

  /**
   * What the reply plays as it opens; the count starts again after it. `cardError`: the brain's
   * word that the reply's card already holds an error.
   */
  take(cardError: boolean): ReplyStartOutcome {
    const outcome = cardError ? null : this.outcome();
    this.reset();
    this.nodded = outcome === "success" ? this.reply : null;
    return outcome;
  }

  /**
   * The card of reply `reply` came: true, once, when it holds an error and she nodded as that
   * reply opened, the error having been noted too late for the brain's flag. A safety net (G37
   * (i)): today her words after a step are held until every tool has run, so a reply she can nod
   * at opens with the flag already complete.
   */
  lateErrorCard(reply: string, items: readonly DetailItem[]): boolean {
    if (this.nodded === null || reply !== this.nodded || !cardHoldsError(items)) return false;
    this.nodded = null;
    return true;
  }

  /**
   * A new reply of hers begins (`status: thinking`, `reply` its id): no step so far counts, and no
   * earlier card answers a nod.
   */
  newReply(reply: string | null): void {
    this.reset();
    this.reply = reply;
    this.nodded = null;
  }

  /** Forgets this turn's steps; a nod already played can still be answered by its card. */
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
