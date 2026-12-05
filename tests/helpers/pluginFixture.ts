/**
 * A signed plugin written to a temp folder, for tests that need a plugin whose manifest they
 * control (the bundled ones are signed with the release key and cannot be changed here).
 * The key pair is made per call, so nothing here is trusted outside the test that made it.
 */
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  signPluginManifest,
  type PluginManifest,
  type PluginPermissionScope,
} from "../../src/core/pluginSdk.ts";

export interface TestPluginKeys {
  publicKey: string;
  privateKey: string;
}

export function makeTestPluginKeys(): TestPluginKeys {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

export interface TestPluginSpec {
  id: string;
  permissions: PluginPermissionScope[];
  /** A manifest `mcpServer`, as an author would declare it. */
  mcpServer?:
    { transport: "http"; url: string } | { transport: "stdio"; command: string; args?: string[] };
  /** The plugin's code: the default export is called with (input, context). */
  entrySource: string;
  tools?: {
    name: string;
    description: string;
    requiredScope: PluginPermissionScope;
    readOnly?: boolean;
  }[];
  version?: string;
}

/** Writes (or rewrites, as an update would) `<pluginsDir>/<id>` with a valid signature. */
export async function writeTestPlugin(
  pluginsDir: string,
  keys: TestPluginKeys,
  spec: TestPluginSpec,
): Promise<PluginManifest> {
  const dir = join(pluginsDir, spec.id);
  await mkdir(dir, { recursive: true });
  const entryBytes = Buffer.from(spec.entrySource, "utf8");
  const manifest = {
    id: spec.id,
    name: `Test plugin ${spec.id}`,
    version: spec.version ?? "1.0.0",
    author: "Tester",
    description: "A plugin made by a test.",
    entry: "index.mjs",
    permissions: spec.permissions,
    ...(spec.mcpServer ? { mcpServer: { readOnlyAutoAllow: false, ...spec.mcpServer } } : {}),
    tools: (spec.tools ?? []).map((tool) => ({ readOnly: false, ...tool })),
    sha256: createHash("sha256").update(entryBytes).digest("hex"),
  } as PluginManifest;
  await writeFile(join(dir, "index.mjs"), entryBytes);
  await writeFile(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(dir, "manifest.sig"), `${signPluginManifest(manifest, keys.privateKey)}\n`);
  return manifest;
}
