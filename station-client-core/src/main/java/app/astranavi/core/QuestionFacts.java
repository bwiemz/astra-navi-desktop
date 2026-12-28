package app.astranavi.core;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * What the PC has checked about a question: what it touches, whether it can be undone, whether
 * anything is sent, and why it is asked. Shown before anyone says yes, in this order everywhere.
 *
 * <p>The texts are the PC's (src/shared/questionFacts.ts) and in English. One that is known letter
 * for letter is said in the person's language; any other stays as it came. Nothing is added: a
 * question without all three answers has no facts at all, and the app says so.
 */
public final class QuestionFacts {
    public enum Tone {
        PLAIN,
        OK,
        CARE,
        /** Cannot be taken back. */
        FINAL
    }

    /** A text exactly as the PC sends it; those with a {@code %1$s} have a place to fill in. */
    public enum Known {
        ONLY_LOOKS("It only looks. No file is changed."),
        NO_IDEA("I can't tell everything it touches. Read all of it below."),
        EVERYTHING("Everything on this PC"),
        UNDO_COPY("Yes. She keeps a copy first."),
        UNDO_BIN("Yes, until you empty the bin."),
        UNDO_CANCEL("Yes. You can cancel it again."),
        UNDO_NOTHING("Nothing is changed."),
        UNDO_GONE("No. They are gone afterwards."),
        UNDO_GONE_ONE("No. It is gone afterwards."),
        UNDO_FINAL("No. It can't be taken back afterwards."),
        UNDO_UNKNOWN("I can't tell. Treat it as a no."),
        SENT_INTERNET("Yes, to the internet"),
        SENT_PEOPLE("Yes, to other people or a service outside"),
        SENT_THIS_PC("Yes, to a program on this PC"),
        SENT_OTHER_PC("Yes, to your other PC"),
        SENT_OTHER_PC_AND_ON("Yes, to your other PC, and from there to the internet"),
        SENT_PHONE("Yes, to your phone"),
        SENT_BRAIN("Yes, what she finds goes to her brain, which is not on this PC"),
        SENT_PAGE("Only to the page that is open"),
        SENT_NOTHING("No, everything stays on your PC"),
        SENT_NOTHING_NEW("No, nothing new leaves your PC"),
        SENT_FILE_NOT_BY_HER("Not by her. If this folder is synced, the file goes along."),
        SENT_CHANGE_NOT_BY_HER("Not by her. If a folder here is synced, the change goes along."),
        SENT_UNKNOWN("I can't tell. Treat it as a yes."),
        SENT_FILE_ALONG(
                "Yes. Her file goes into a synced folder (%1$s), so it is copied to that service."),
        SENT_CHANGE_ALONG(
                "Yes. This changes a synced folder (%1$s), so the change is copied to that service."),
        UNSEEN("It holds characters that can't be seen. They are written as numbers, like <U+200B>."),
        LARGE_GAP("There is a large gap in it. Read on to the very end."),
        NAME_AS_OPTION(
                "A file here has a name that works as an option, so the command may do more."),
        NEW_PROGRAM(
                "It writes where programs are kept, so another part of it may run something new."),
        PC_PRIVATE("It touches a place where passwords or keys are kept."),
        PC_CHAT("She asked this in the chat on your PC."),
        PC_KIND("This kind of question is only answered at the PC itself."),
        PC_TOO_LONG("The command is too long to be shown whole here."),
        COMMANDS_IN_ONE("This is %1$s commands in one."),
        WITH_PLACES("%1$s (%2$s)"),
        MAYBE_OTHERS("%1$s and maybe others"),
        ADDRESSES("%1$s addresses, all written below");

        public final String english;

        Known(String english) {
            this.english = english;
        }
    }

    /** The app's words for a known text, in the language of the device. */
    public interface Words {
        String of(Known text, Object... with);
    }

    /** No sentence of the PC's own is longer; a longer one is somebody else's text. */
    private static final int MOST = 5_000;

    private static final Pattern COMMANDS = Pattern.compile("This is (\\d{1,6}) commands in one\\.");
    private static final Pattern ADDRESSES = Pattern.compile("(\\d{1,6}) addresses, all written below");
    private static final Pattern HOSTS =
            Pattern.compile("[A-Za-z0-9._:\\[\\]-]{1,255}(?:, [A-Za-z0-9._:\\[\\]-]{1,255}){0,2}");
    private static final String AND_OTHERS = " and maybe others";
    /** The PC has a list of its own of the services; what is no plain name is not one of them. */
    private static final Pattern SERVICE = Pattern.compile("[A-Za-z]{1,30}(?: [A-Za-z]{1,30})?");

    /** The question in one sentence; what she wrote about it herself is {@link #herWords}. */
    public final String title;

    public final String herWords;
    public final Tone undoTone;
    public final Tone sentTone;
    /** All of what would run or change, as the PC writes it out; empty when the PC sent none. */
    public final String exact;
    /** {@link #exact} is what will change and not a command. */
    public final boolean isChange;

    private final String touches;
    private final String undo;
    private final String sent;
    private final String pcOnlyReason;
    private final List<String> warnings;
    private final List<String> reasons;
    private final String asSent;

    private QuestionFacts(JSONObject facts, String touches, String undo, String sent) {
        this.touches = touches;
        this.undo = undo;
        this.sent = sent;
        title = line(facts.opt("title"));
        herWords = line(facts.opt("herWords"));
        undoTone = tone(facts.optJSONObject("undo"));
        sentTone = tone(facts.optJSONObject("sent"));
        JSONObject whole = facts.optJSONObject("exact");
        exact = whole == null ? "" : written(textOf(whole.opt("text")), true);
        isChange = whole != null && "change".equals(whole.opt("kind"));
        pcOnlyReason = line(facts.opt("pcOnlyReason"));
        warnings = lines(facts.optJSONArray("warnings"));
        reasons = lines(facts.optJSONArray("reasons"));
        asSent = facts.toString();
    }

    /** The facts of a card, or null when the PC sent none, or not all three answers. */
    public static QuestionFacts of(JSONObject card) {
        JSONObject facts = card == null ? null : card.optJSONObject("facts");
        if (facts == null) return null;
        String touches = answer(facts, "touches");
        String undo = answer(facts, "undo");
        String sent = answer(facts, "sent");
        if (touches.isEmpty() || undo.isEmpty() || sent.isEmpty()) return null;
        return new QuestionFacts(facts, touches, undo, sent);
    }

    /** Whether the PC alone may answer, wherever on the card it says so. */
    public static boolean onlyAtPc(JSONObject card) {
        if (card == null) return false;
        JSONObject facts = card.optJSONObject("facts");
        return card.optBoolean("pcOnly", false)
                || card.optBoolean("sensitive", false)
                || card.optBoolean("missionResume", false)
                || facts != null && facts.optBoolean("pcOnly", false);
    }

    public String touches(Words words) {
        return said(touches, words);
    }

    public String undo(Words words) {
        return said(undo, words);
    }

    public String sent(Words words) {
        for (Known known : List.of(Known.SENT_FILE_ALONG, Known.SENT_CHANGE_ALONG)) {
            String service = placeIn(known, sent);
            if (SERVICE.matcher(service).matches()) return words.of(known, service);
        }
        for (Known known : Known.values()) {
            String start = known.english + " (";
            if (!known.name().startsWith("SENT_") || !sent.startsWith(start) || !sent.endsWith(")")) {
                continue;
            }
            String where = sent.substring(start.length(), sent.length() - 1);
            boolean others = where.endsWith(AND_OTHERS);
            if (others) where = where.substring(0, where.length() - AND_OTHERS.length());
            Matcher many = ADDRESSES.matcher(where);
            if (many.matches()) where = words.of(Known.ADDRESSES, many.group(1));
            else if (!HOSTS.matcher(where).matches()) return sent;
            if (others) where = words.of(Known.MAYBE_OTHERS, where);
            return words.of(Known.WITH_PLACES, words.of(known), where);
        }
        return said(sent, words);
    }

    /** What makes the command easy to misread. */
    public List<String> warnings(Words words) {
        List<String> said = new ArrayList<>(warnings.size());
        for (String warning : warnings) {
            Matcher many = COMMANDS.matcher(warning);
            said.add(
                    many.matches()
                            ? words.of(Known.COMMANDS_IN_ONE, many.group(1))
                            : said(warning, words));
        }
        return said;
    }

    /** Why it is asked at all, in the words of the PC's own rules. */
    public List<String> reasons() {
        return reasons;
    }

    /** Why only the PC may answer; empty when the PC does not say. */
    public String pcOnlyReason(Words words) {
        return said(pcOnlyReason, words);
    }

    /** How many letters there are to read, without {@link #exact}. */
    public int length() {
        int sum = title.length() + herWords.length();
        sum += touches.length() + undo.length() + sent.length();
        for (String warning : warnings) sum += warning.length();
        for (String reason : reasons) sum += reason.length();
        return sum;
    }

    public boolean sameAs(QuestionFacts other) {
        return other != null && asSent.equals(other.asSent);
    }

    /** The beginning of a text that is too long, never half a character, with a sign that it goes on. */
    public static String cut(String text, int most) {
        if (text.length() <= most) return text;
        int end = Character.isHighSurrogate(text.charAt(most - 2)) ? most - 2 : most - 1;
        return text.substring(0, end) + "…";
    }

    /** What stands at the place of {@code known} in {@code text}; empty when it is another text. */
    private static String placeIn(Known known, String text) {
        int place = known.english.indexOf("%1$s");
        String start = known.english.substring(0, place);
        String end = known.english.substring(place + "%1$s".length());
        return text.length() > start.length() + end.length()
                        && text.startsWith(start)
                        && text.endsWith(end)
                ? text.substring(start.length(), text.length() - end.length())
                : "";
    }

    private static String said(String text, Words words) {
        for (Known known : Known.values()) {
            if (known.english.equals(text)) return words.of(known);
        }
        return text;
    }

    private static String answer(JSONObject facts, String name) {
        JSONObject one = facts.optJSONObject(name);
        return one == null ? "" : line(one.opt("text"));
    }

    /** An answer nobody marked is drawn as what it says, the uncertain one as the worse. */
    private static Tone tone(JSONObject fact) {
        String tone = fact == null ? "" : textOf(fact.opt("tone"));
        for (Tone one : Tone.values()) {
            if (one.name().toLowerCase(Locale.ROOT).equals(tone)) return one;
        }
        return Tone.CARE;
    }

    private static List<String> lines(JSONArray texts) {
        List<String> found = new ArrayList<>();
        for (int i = 0; texts != null && i < texts.length(); i++) {
            String line = line(texts.opt(i));
            if (!line.isEmpty()) found.add(line);
        }
        return Collections.unmodifiableList(found);
    }

    private static String textOf(Object value) {
        return value instanceof String ? (String) value : "";
    }

    private static String line(Object value) {
        return cut(written(textOf(value), false).trim(), MOST);
    }

    /**
     * Every character that draws nothing or turns its neighbours round is written as its number, as
     * the PC does it, so that no text can pass for another or for a second line of these.
     *
     * @param breaks whether line breaks, tabs and gaps stay; otherwise they are one space
     */
    public static String written(String text, boolean breaks) {
        StringBuilder out = new StringBuilder(text.length());
        for (int at = 0; at < text.length(); ) {
            int letter = text.codePointAt(at);
            at += Character.charCount(letter);
            boolean gap = Character.isWhitespace(letter) || Character.isSpaceChar(letter);
            if (gap && !breaks) {
                if (out.length() > 0 && out.charAt(out.length() - 1) != ' ') out.append(' ');
            } else if (letter == ' ' || breaks && (letter == '\n' || letter == '\t')) {
                out.append((char) letter);
            } else if (gap || isUnseen(letter)) {
                out.append(String.format(Locale.ROOT, "<U+%04X>", letter));
            } else {
                out.appendCodePoint(letter);
            }
        }
        return out.toString();
    }

    /** As {@code UNSEEN} in src/core/unseen.ts. */
    private static boolean isUnseen(int letter) {
        switch (Character.getType(letter)) {
            case Character.CONTROL:
            case Character.FORMAT:
            case Character.SURROGATE:
            case Character.LINE_SEPARATOR:
            case Character.PARAGRAPH_SEPARATOR:
                return true;
            default:
                break;
        }
        return letter >= 0xFE00 && letter <= 0xFE0F
                || letter >= 0xE0100 && letter <= 0xE01EF
                || letter >= 0x180B && letter <= 0x180F
                || letter == 0x034F
                || letter == 0x115F
                || letter == 0x1160
                || letter == 0x17B4
                || letter == 0x17B5
                || letter == 0x2800
                || letter == 0x3164
                || letter == 0xFFA0
                || letter == 0xFFFC;
    }
}
