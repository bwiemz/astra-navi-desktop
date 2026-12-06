#!/usr/bin/env node
/* global Buffer, console, process */
/**
 * Builds the Astra Navi VS Code extension (`ide-bridge/vscode/out/extension.js`)
 * and optionally packages an installable `.vsix` archive (`--vsix`) into `dist/`.
 *
 * Usage:
 *   node ide-bridge/vscode/build.mjs
 *   node ide-bridge/vscode/build.mjs --vsix
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { rolldown } from "rolldown";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const OUT_FILE = join(HERE, "out", "extension.js");
const DIST_DIR = join(REPO_ROOT, "dist");
const PACKAGE_VSIX = process.argv.includes("--vsix");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x5421, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x5421, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildVsixManifest(pkg) {
  const publisher = escapeXml(pkg.publisher ?? "astra-navi");
  const name = escapeXml(pkg.name ?? "astra-navi-ide-bridge");
  const version = escapeXml(pkg.version ?? "0.1.0");
  const displayName = escapeXml(pkg.displayName ?? name);
  const description = escapeXml(pkg.description ?? "");
  const vscodeEngine = escapeXml(pkg.engines?.vscode ?? "^1.85.0");
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${name}" Version="${version}" Publisher="${publisher}" />
    <DisplayName>${displayName}</DisplayName>
    <Description xml:space="preserve">${description}</Description>
    <Tags>astra-navi,ide-bridge,diagnostics,testing</Tags>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${vscodeEngine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
`;
}

const CONTENT_TYPES_XML = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`;

async function buildExtension() {
  const bundle = await rolldown({
    input: join(HERE, "src", "extension.ts"),
    platform: "node",
    external: ["vscode", /^node:/],
  });
  try {
    const generated = await bundle.generate({
      format: "cjs",
      codeSplitting: false,
      entryFileNames: "extension.js",
      sourcemap: false,
      banner: "/* eslint-disable */",
    });
    const chunk = generated.output.find((o) => o.type === "chunk");
    if (!chunk) throw new Error("Rolldown produced no chunk output for VS Code extension.");
    await mkdir(dirname(OUT_FILE), { recursive: true });
    const bytes = Buffer.from(chunk.code, "utf8");
    await writeFile(OUT_FILE, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    console.log(`Built ${OUT_FILE} (${bytes.byteLength} bytes, sha256=${sha.slice(0, 12)}…)`);
    return bytes;
  } finally {
    await bundle.close();
  }
}

async function packageVsix(extensionBytes) {
  const pkgBytes = await readFile(join(HERE, "package.json"));
  const readmeBytes = await readFile(join(HERE, "README.md"));
  const pkg = JSON.parse(pkgBytes.toString("utf8"));
  const version = typeof pkg.version === "string" ? pkg.version : "0.1.0";
  const name = typeof pkg.name === "string" ? pkg.name : "astra-navi-ide-bridge";
  const outVsix = join(DIST_DIR, `${name}-${version}.vsix`);

  const zipBytes = buildZip([
    { name: "[Content_Types].xml", data: Buffer.from(CONTENT_TYPES_XML, "utf8") },
    { name: "extension.vsixmanifest", data: Buffer.from(buildVsixManifest(pkg), "utf8") },
    { name: "extension/package.json", data: pkgBytes },
    { name: "extension/README.md", data: readmeBytes },
    { name: "extension/out/extension.js", data: extensionBytes },
  ]);

  await mkdir(DIST_DIR, { recursive: true });
  await writeFile(outVsix, zipBytes);
  const sha = createHash("sha256").update(zipBytes).digest("hex");
  console.log(`Packaged ${outVsix} (${zipBytes.byteLength} bytes, sha256=${sha})`);
}

const extensionBytes = await buildExtension();
if (PACKAGE_VSIX) {
  await packageVsix(extensionBytes);
}
