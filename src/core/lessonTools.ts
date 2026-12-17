import { guarded, type ToolHost } from "./agentTools.ts";
import type { LessonsStore } from "./lessons.ts";
import { TOOLS } from "./permissions.ts";
import type { PracticeRuns } from "./practiceRun.ts";
import { defineChatSessionFunction, type ChatSessionModelFunctions } from "./toolFunction.ts";

/** What the tool reads from. Both are getters: practice runs are built on first use. */
export interface LessonServices {
  practice: () => PracticeRuns | null;
  lessons: () => LessonsStore | null;
}

/** The most lesson names an answer lists. */
const MAX_NAMES_LISTED = 20;

const NOT_HIS_WORDS = "Say the lesson's name and I'll start it.";

/**
 * Opens every answer where no practice started. Worded as `FAILED_RESULT` reads a failure, so
 * the follow-through check counts the call as one that did not work, and "I've started it"
 * after it is not believed.
 */
const NOT_STARTED = "Not run: no practice was started.";

function notStarted(why: string): string {
  return `${NOT_STARTED} ${why}`;
}

/** Words that do not name a lesson on their own. */
const STOP_WORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "to",
  "of",
  "a",
  "an",
  "in",
  "on",
  "my",
  "your",
  "this",
  "that",
  "from",
  "into",
  "how",
]);

/** Scripts written without spaces between words: a name in one is matched as plain text. */
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** NFKC, lower case, anything but letters and digits turned into a space, spaces collapsed. */
function plainWords(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether his own words for this request name the lesson: the whole name appears in them, or
 * (for a name in spaced script) every significant word of it does. A name with no significant
 * word counts only on a whole-name match. A name in CJK script is matched as plain text.
 */
export function namedInOwnWords(name: string, ownWords: string): boolean {
  const wanted = plainWords(name);
  const said = plainWords(ownWords);
  if (wanted === "" || said === "") return false;
  if (UNSPACED_SCRIPT.test(wanted)) return said.includes(wanted);
  const padded = ` ${said} `;
  if (padded.includes(` ${wanted} `)) return true;
  const significant = wanted
    .split(" ")
    // A token with a digit ("v2", "3d") tells lessons apart however short it is.
    .filter((word) => /\d/.test(word) || ([...word].length >= 3 && !STOP_WORDS.has(word)));
  return significant.length > 0 && significant.every((word) => padded.includes(` ${word} `));
}

function namesLine(names: readonly string[]): string {
  if (names.length === 0) return "There are no saved lessons yet.";
  const shown = names.slice(0, MAX_NAMES_LISTED).join(", ");
  return `Your lessons: ${shown}${names.length > MAX_NAMES_LISTED ? ", and more" : ""}.`;
}

/**
 * `lesson_practice`: starts a saved practice lesson, and only when his own words for this
 * request name it. Text from a page, a file, an event or another tool never starts one.
 */
export function createLessonTools(
  host: ToolHost,
  services: LessonServices,
): ChatSessionModelFunctions {
  return {
    [TOOLS.lessonPractice]: defineChatSessionFunction({
      description:
        "Start a practice lesson Captain saved, when they ask to practise one by name (\"let's practise <lesson name>\"). Give the lesson's name. It starts only when Captain's own words name the lesson; otherwise it lists their lessons.",
      params: {
        type: "object",
        properties: {
          name: {
            type: "string",
            maxLength: 60,
            description: "The lesson's name, as Captain said it.",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
      handler: guarded<{ name: string }>(
        host,
        TOOLS.lessonPractice,
        (input) => `Starting the practice ${input.name}`,
        async (input) => {
          const store = services.lessons();
          const practice = services.practice();
          if (store === null || practice === null) {
            return notStarted("Practice lessons are not available right now.");
          }
          const lessons = store.list();
          const names = lessons.map((lesson) => lesson.name);
          // His own words for this request: an event, a clip, a page, a file or a tool's result
          // is not them, so it never starts a practice.
          const ownWords = host.policy().ownTurnWords ?? "";
          const exact = store.findByName(input.name ?? "");
          let chosen = exact !== null && namedInOwnWords(exact.name, ownWords) ? exact : null;
          if (chosen === null && exact === null) {
            // A small brain paraphrases a name; his words still decide, and only one may fit.
            const fits = lessons.filter((lesson) => namedInOwnWords(lesson.name, ownWords));
            if (fits.length === 1) chosen = fits[0] ?? null;
          }
          if (chosen === null) {
            return notStarted(
              exact !== null ? `${NOT_HIS_WORDS} ${namesLine(names)}` : namesLine(names),
            );
          }
          const started = await practice.start(chosen.id);
          return started.started
            ? `Started ${chosen.name} (attempt ${started.attemptNumber})`
            : notStarted(started.reason);
        },
      ),
    }),
  };
}
