/**
 * The daemon's calls for "these two" (8A): take a mark, forget one or both, list them, and answer
 * a stale mark's question. Each answers with the marks as the panel shows them (`MarksView`); the
 * same view also goes out as a `marks` brain event. `marks.where` says where one is on screen.
 */
import type { Label } from "../../core/theseTwo/marks.ts";
import type { MarkOnScreen, MarksView } from "../../shared/ipc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type { TheseTwoWiring } from "../theseTwoWiring.ts";

type MarksCalls = Pick<TheseTwoWiring, "capture" | "forget" | "list" | "reanchor" | "where">;

/** The reverse call that asks the client that pressed for its clipboard (win32/darwin). */
export const MARKS_CLIPBOARD_METHOD = "ui.marksClipboard";
/** A clipboard read is quick: a client that has not answered by then has not proven a copy. */
const CLIPBOARD_ASK_MS = 5_000;

function labelOf(value: unknown, method: string): Label {
  if (value === "A" || value === "B") return value;
  throw new Error(`${method} needs "label": "A" or "B".`);
}

export function buildMarksRpcHandlers(marks: MarksCalls): Record<string, DaemonRpcHandler> {
  return {
    /**
     * `{ label?, ideOnly? }` (`ideOnly` when he marks by voice on win32/darwin). There the client
     * that pressed is asked for its clipboard at copy-then-mark only, after the exclusions.
     */
    "marks.capture": (params, ctx): Promise<MarksView> => {
      const label =
        params["label"] === undefined ? undefined : labelOf(params["label"], "marks.capture");
      const ideOnly = params["ideOnly"];
      if (ideOnly !== undefined && typeof ideOnly !== "boolean") {
        throw new Error('marks.capture: "ideOnly" must be true or false.');
      }
      const { callClient, signal } = ctx;
      return marks.capture(
        {
          ...(label === undefined ? {} : { label }),
          ...(ideOnly === true ? { ideOnly } : {}),
        },
        callClient === undefined
          ? undefined
          : (want) =>
              callClient(
                MARKS_CLIPBOARD_METHOD,
                { want },
                { timeoutMs: CLIPBOARD_ASK_MS, ...(signal === undefined ? {} : { signal }) },
              ),
      );
    },
    /** `{ which: "A" | "B" | "both" }`. */
    "marks.forget": (params): Promise<MarksView> => {
      const which = params["which"];
      if (which !== "A" && which !== "B" && which !== "both") {
        throw new Error('marks.forget needs "which": "A", "B" or "both".');
      }
      return marks.forget(which);
    },
    "marks.list": (): MarksView => marks.list(),
    /** `{ label }`: where that mark is on screen just now, or null when nothing may be outlined. */
    "marks.where": (params): Promise<MarkOnScreen | null> =>
      marks.where(labelOf(params["label"], "marks.where")),
    /** `{ label, accept }`: accept moves the mark to where it is now; false keeps it as taken. */
    "marks.reanchor": (params): Promise<MarksView> => {
      const label = labelOf(params["label"], "marks.reanchor");
      if (typeof params["accept"] !== "boolean") {
        throw new Error('marks.reanchor needs "accept": true or false.');
      }
      return marks.reanchor(label, params["accept"]);
    },
  };
}
