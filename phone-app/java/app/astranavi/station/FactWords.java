package app.astranavi.station;

import android.content.Context;
import app.astranavi.core.QuestionFacts;
import app.astranavi.core.QuestionFacts.Known;

/** The PC's fixed texts about a question, in the language of this device. */
final class FactWords implements QuestionFacts.Words {
    private final Context context;

    FactWords(Context context) {
        this.context = context;
    }

    @Override
    public String of(Known text, Object... with) {
        return context.getString(id(text), with);
    }

    private static int id(Known text) {
        return switch (text) {
            case ONLY_LOOKS -> R.string.fact_only_looks;
            case NO_IDEA -> R.string.fact_no_idea;
            case EVERYTHING -> R.string.fact_everything;
            case UNDO_COPY -> R.string.fact_undo_copy;
            case UNDO_BIN -> R.string.fact_undo_bin;
            case UNDO_CANCEL -> R.string.fact_undo_cancel;
            case UNDO_NOTHING -> R.string.fact_undo_nothing;
            case UNDO_GONE -> R.string.fact_undo_gone;
            case UNDO_GONE_ONE -> R.string.fact_undo_gone_one;
            case UNDO_FINAL -> R.string.fact_undo_final;
            case UNDO_UNKNOWN -> R.string.fact_undo_unknown;
            case SENT_INTERNET -> R.string.fact_sent_internet;
            case SENT_PEOPLE -> R.string.fact_sent_people;
            case SENT_THIS_PC -> R.string.fact_sent_this_pc;
            case SENT_OTHER_PC -> R.string.fact_sent_other_pc;
            case SENT_OTHER_PC_AND_ON -> R.string.fact_sent_other_pc_and_on;
            case SENT_PHONE -> R.string.fact_sent_phone;
            case SENT_BRAIN -> R.string.fact_sent_brain;
            case SENT_PAGE -> R.string.fact_sent_page;
            case SENT_NOTHING -> R.string.fact_sent_nothing;
            case SENT_NOTHING_NEW -> R.string.fact_sent_nothing_new;
            case SENT_FILE_NOT_BY_HER -> R.string.fact_sent_file_not_by_her;
            case SENT_CHANGE_NOT_BY_HER -> R.string.fact_sent_change_not_by_her;
            case SENT_UNKNOWN -> R.string.fact_sent_unknown;
            case SENT_FILE_ALONG -> R.string.fact_sent_file_along;
            case SENT_CHANGE_ALONG -> R.string.fact_sent_change_along;
            case UNSEEN -> R.string.fact_unseen;
            case LARGE_GAP -> R.string.fact_large_gap;
            case NAME_AS_OPTION -> R.string.fact_name_as_option;
            case NEW_PROGRAM -> R.string.fact_new_program;
            case PC_PRIVATE -> R.string.fact_pc_private;
            case PC_CHAT -> R.string.fact_pc_chat;
            case PC_KIND -> R.string.fact_pc_kind;
            case PC_TOO_LONG -> R.string.fact_pc_too_long;
            case COMMANDS_IN_ONE -> R.string.fact_commands_in_one;
            case WITH_PLACES -> R.string.fact_with_places;
            case MAYBE_OTHERS -> R.string.fact_maybe_others;
            case ADDRESSES -> R.string.fact_addresses;
        };
    }
}
