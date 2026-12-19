import { mkdir, stat, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HELPER_MODELS, type HelperModelKey } from "../../src/core/helperModels.ts";
import { HELPER_HUB_PINS } from "../../src/core/hubModelPins.ts";

/** The only addresses a download of this model may ask for: its pinned files, at its pinned commit. */
export function pinnedHelperUrls(key: HelperModelKey): string[] {
  const spec = HELPER_MODELS[key];
  const pin = HELPER_HUB_PINS[spec.repo];
  if (!pin) throw new Error(`${spec.repo} is not pinned`);
  return (spec.files ?? []).map(
    (file) => `https://huggingface.co/${spec.repo}/resolve/${pin.revision}/${file}`,
  );
}

/**
 * Puts a stand-in for every file the model's loader reads where a real download would
 * (`hubDir` is `<models>/speech`), each at the size its pin states, as a copy left by an
 * earlier install would be. They are not the real files: a JSON one is `{}` padded with
 * spaces and the rest are empty space, so each fails its digest when it is read. Returns
 * where they were put.
 */
export async function putHelperModelOnDisk(key: HelperModelKey, hubDir: string): Promise<string[]> {
  const spec = HELPER_MODELS[key];
  const pin = HELPER_HUB_PINS[spec.repo];
  if (!pin) throw new Error(`${spec.repo} is not pinned`);
  const paths: string[] = [];
  for (const file of spec.files ?? []) {
    const size = pin.files[file]?.size;
    if (size === undefined) throw new Error(`${spec.repo}/${file} is not pinned`);
    const path = join(hubDir, ...spec.repo.split("/"), file);
    await mkdir(dirname(path), { recursive: true });
    if (file.endsWith(".json")) {
      await writeFile(path, "{}".padEnd(size, " "));
    } else {
      // A hole of the right length: it takes no room on disk.
      await writeFile(path, "");
      await truncate(path, size);
    }
    paths.push(path);
  }
  return paths;
}

/** Whether each of these files is still where it was put. */
export async function stillOnDisk(paths: readonly string[]): Promise<boolean> {
  const sizes = await Promise.all(
    paths.map((path) =>
      stat(path).then(
        (found) => found.size,
        () => -1,
      ),
    ),
  );
  return sizes.every((size) => size >= 0);
}
