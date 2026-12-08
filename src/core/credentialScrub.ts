import {
  hidePrivateKeyBlocks,
  PRIVATE_KEY_TRUNCATED_RE,
  withoutSecrets,
} from "./secrets.ts";

/** Scrubs credentials, API keys (`AIza`, `AKIA`/`ASIA`, `sk-`, etc.), and PEM private keys without altering benign paths or recipient addresses. */
export function scrubCredentialTokens(text: string): string {
  return hidePrivateKeyBlocks(withoutSecrets(text))
    .replace(PRIVATE_KEY_TRUNCATED_RE, "[redacted-private-key]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-api-key]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-aws-key]");
}
