package app.astranavi.watch;

/**
 * One question of hers as the watch shows it. Whether it can be answered on the wrist is decided
 * here and nowhere else: only when the whole of what would run can be read on the watch, and never
 * when the question belongs to the PC.
 */
final class WatchQuestion {
    /** The PC cuts what a second try would run at this length; one that long may not be whole. */
    private static final int CUT_AT = 500;

    /** She wants to do a step another way, after it did not work. */
    final boolean secondTry;
    final String id;
    final String title;
    final String command;
    final String where;
    final String why;
    final int step;
    final int attempt;
    final int attempts;
    final boolean pcOnly;

    private WatchQuestion(
            boolean secondTry,
            String id,
            String title,
            String command,
            String where,
            String why,
            int step,
            int attempt,
            int attempts,
            boolean pcOnly) {
        this.secondTry = secondTry;
        this.id = id == null ? "" : id;
        this.title = title == null ? "" : title;
        this.command = command == null ? "" : command;
        this.where = where == null ? "" : where;
        this.why = why == null ? "" : why;
        this.step = step;
        this.attempt = attempt;
        this.attempts = attempts;
        this.pcOnly = pcOnly;
    }

    /** What waits first, or null when nothing does. */
    static WatchQuestion first(WatchStationClient.CompanionState state) {
        if (state == null || !state.online) return null;
        WatchStationClient.RecoveryCard rec = state.pendingRecovery;
        if (state.pendingRecoveryCount > 0 && rec != null && !rec.proposalId.isEmpty()) {
            return new WatchQuestion(
                    true,
                    rec.proposalId,
                    rec.proposedStepTitle.isEmpty() ? rec.failedStepTitle : rec.proposedStepTitle,
                    rec.command,
                    "",
                    rec.reason,
                    rec.stepNumber,
                    rec.recoveryAttempt,
                    rec.maxAttempts,
                    rec.pcOnly);
        }
        if (state.pendingApprovalsCount > 0) {
            return new WatchQuestion(
                    false,
                    state.approval.id,
                    state.approval.title,
                    state.approval.command,
                    state.approval.where,
                    state.approval.reason,
                    0,
                    0,
                    0,
                    state.approval.pcOnly);
        }
        return null;
    }

    /** False without the PC's own words for what would run: nobody says yes to what they can't read. */
    boolean mayAnswer() {
        if (pcOnly || id.isEmpty() || command.trim().isEmpty()) return false;
        return !secondTry || command.length() < CUT_AT;
    }

    /** The same question with the same words, so that an answer never lands on another one. */
    boolean sameAs(WatchQuestion other) {
        return other != null
                && secondTry == other.secondTry
                && pcOnly == other.pcOnly
                && id.equals(other.id)
                && command.equals(other.command);
    }

    boolean sameIdAs(WatchQuestion other) {
        return other != null && secondTry == other.secondTry && id.equals(other.id);
    }

    /** The PC has said that nobody may answer this from elsewhere. */
    WatchQuestion onlyAtPc() {
        return new WatchQuestion(
                secondTry, id, title, command, where, why, step, attempt, attempts, true);
    }
}
