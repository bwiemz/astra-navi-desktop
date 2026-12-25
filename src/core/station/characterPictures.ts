import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import { readFileNoFollow } from "../encryptedStore.ts";
import { modelBundleFile } from "../paths.ts";
import { PLAIN_HEADERS, Refusal } from "./httpShared.ts";

/**
 * Still pictures of the bundled Astra Navi for a phone that is paired and signed in.
 * They lie beside her model, under the licence of that model. The model file, its textures
 * and its movements are never sent, and neither is a picture of a character the user brought.
 */

export const CHARACTER_PICTURES_PREFIX = "/api/avatar/pictures/";

/** The only names there are. A request is looked up here and never becomes a path. */
export const CHARACTER_PICTURES: readonly string[] = ["face", "full"].flatMap((kind) =>
  ["neutral", "happy", "thinking", "worried"].map((mood) => `${kind}-${mood}.webp`),
);

/**
 * Where her pictures are, or null while a character of the user's own is shown, or may be:
 * an imported model that cannot be opened right now counts as shown.
 */
export function bundledCharacterPictures(from: {
  bundledRoot: string;
  dataDir: string;
  characterBundle: string | null;
}): string | null {
  if (from.characterBundle !== null || existsSync(modelBundleFile(from.dataDir))) return null;
  return join(from.bundledRoot, "assets", "models", "ai-navigator-pictures");
}

/** The caller has checked the device and its session. Always the whole file: parts are not offered. */
export async function sendCharacterPicture(
  response: ServerResponse,
  name: string,
  folder: string | null | undefined,
): Promise<void> {
  const known = CHARACTER_PICTURES.find((picture) => picture === name);
  if (!folder || !known) throw new Refusal(404, "There is no such picture of her.");
  let bytes: Buffer;
  try {
    bytes = await readFileNoFollow(join(folder, known));
  } catch {
    throw new Refusal(404, "There is no such picture of her.");
  }
  response.writeHead(200, {
    ...PLAIN_HEADERS,
    "Content-Type": "image/webp",
    "Content-Length": bytes.byteLength,
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  response.end(bytes);
}
