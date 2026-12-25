import { askBrainDownload } from "../core/engine/brainDownloads.ts";
import { aboutSize } from "../core/helperModels.ts";
import {
  BRAIN_DOWNLOAD_ACTIONS,
  percentHere,
  whyItStopped,
  type BrainDownloadAction,
  type ModelDownloadStatusView,
} from "../shared/brainDownload.ts";
import { withClientOrStandalone } from "./index/helpers.ts";
import type { CliCommandContext } from "./index/types.ts";

export const BRAIN_DOWNLOAD_HELP_LINES = [
  "  astra models brain [status] [--json]   (the download of her brain: how far it is)",
  "  astra models brain download [auto|small|standard|large|...] [--json]   (from Hugging Face)",
  "  astra models brain pause | resume | cancel [--json]",
];

const isAction = (word: string): word is BrainDownloadAction =>
  BRAIN_DOWNLOAD_ACTIONS.some((action) => action === word);

/** The same words as in the app, for the same state. */
function brainDownloadText(now: ModelDownloadStatusView): string {
  const size = (bytes: number): string => aboutSize(bytes / 1e6);
  const share = `${now.label}: ${percentHere(now)} %, ${size(now.received)} of ${size(now.total)}`;
  const goOn = "Go on with it: astra models brain resume";
  switch (now.state) {
    case "idle":
      return `No brain is being downloaded. She uses "${now.uses ?? "auto"}".`;
    case "downloading":
      return `Downloading ${share}`;
    case "verifying":
      return `Checking ${now.label}`;
    case "paused":
      return `Paused. ${share}\n${goOn}`;
    case "error":
      return `Stopped. ${share}\n${whyItStopped(now)}\n${goOn}`;
    case "ready":
      return `${now.label} is here and checked.`;
  }
}

/** `astra models brain ...` */
export async function runBrainDownloadCommand(ctx: CliCommandContext): Promise<number> {
  const action = ctx.positional[2] ?? "status";
  if (!isAction(action)) throw new Error(`Usage:\n${BRAIN_DOWNLOAD_HELP_LINES.join("\n")}`);
  const tier = action === "download" ? ctx.positional[3] : undefined;
  const request = tier === undefined ? {} : { tier };
  const { via, result } = await withClientOrStandalone(
    ctx.deps,
    ctx.standalone,
    (client) => client.call<ModelDownloadStatusView>(`model.brain.${action}`, request),
    async (daemon) => {
      const engine = daemon.getEngine();
      if (!engine) throw new Error("Her engine is not running.");
      await engine.brainDownloads.restore();
      const now = await askBrainDownload(engine, action, request);
      // Run here, it is waited for: this process ends when the command does.
      return now.state === "downloading" ? engine.brainDownloads.whenEnded() : now;
    },
  );
  ctx.out.write(
    ctx.asJson
      ? `${JSON.stringify({ via, ...result }, null, 2)}\n`
      : `${brainDownloadText(result)}\n`,
  );
  return result.state === "error" ? 1 : 0;
}
