import { createHash } from "node:crypto";

/**
 * `ASTRA_NAVI_OCR_*` download overrides for a bootstrap test whose stand-in `fetchBytes`
 * returns `bytesFor(url)`: each address comes with the SHA-256 of those bytes, so OCR setup,
 * which installs nothing it cannot check, accepts them. The addresses are never fetched.
 */
export function ocrOverridesFor(bytesFor: (url: string) => Buffer): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["DET", "REC", "DICT"]) {
    const url = `https://ocr.example.test/${key.toLowerCase()}`;
    env[`ASTRA_NAVI_OCR_${key}_URL`] = url;
    env[`ASTRA_NAVI_OCR_${key}_SHA256`] = createHash("sha256").update(bytesFor(url)).digest("hex");
  }
  return env;
}
