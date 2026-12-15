/**
 * The daemon's calls for "these two" (8A): take a mark, forget one or both, list them, and answer
 * a stale mark's question. Each answers with the marks as the panel shows them (`MarksView`); the
 * same view also goes out as a `marks` brain event.
 */
import type { Label } from "../../core/theseTwo/marks.ts";
import type { MarksView } from "../../shared/ipc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";
import type { TheseTwoWiring } from "../theseTwoWiring.ts";

type MarksCalls = Pick<TheseTwoWiring, "capture" | "forget" | "list" | "reanchor">;

const SHA256_HEX = /^[0-9a-f]{64}$/;

function labelOf(value: unknown, method: string): Label {
  if (value === "A" || value === "B") return value;
  throw new Error(`${method} needs "label": "A" or "B".`);
}

export function buildMarksRpcHandlers(marks: MarksCalls): Record<string, DaemonRpcHandler> {
  return {
    /**
     * `{ label?, clipboardHash?, clipboardText?, ideOnly? }`: the last three come from desktop main
     * on win32/darwin (`ideOnly` when he marks by voice there).
     */
    "marks.capture": (params): Promise<MarksView> => {
      const label =
        params["label"] === undefined ? undefined : labelOf(params["label"], "marks.capture");
      const hash = params["clipboardHash"];
      const text = params["clipboardText"];
      const ideOnly = params["ideOnly"];
      if (hash !== undefined && (typeof hash !== "string" || !SHA256_HEX.test(hash))) {
        throw new Error('marks.capture: "clipboardHash" must be a sha256 in hex.');
      }
      if (text !== undefined && typeof text !== "string") {
        throw new Error('marks.capture: "clipboardText" must be text.');
      }
      if (ideOnly !== undefined && typeof ideOnly !== "boolean") {
        throw new Error('marks.capture: "ideOnly" must be true or false.');
      }
      return marks.capture({
        ...(label === undefined ? {} : { label }),
        ...(hash === undefined ? {} : { clipboardHash: hash }),
        ...(text === undefined ? {} : { clipboardText: text }),
        ...(ideOnly === true ? { ideOnly } : {}),
      });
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
