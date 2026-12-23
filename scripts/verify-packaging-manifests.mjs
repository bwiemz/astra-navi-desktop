#!/usr/bin/env node
/**
 * Zero-dependency offline validator for Astra Navi Desktop storefront & multi-arch
 * packaging manifests (`P6-4` / `NS-6.x`).
 *
 * Verifies:
 * 1. MSIX (`packaging/msix/AppxManifest.xml` + `packaging/msix/README.md`)
 * 2. WinGet 1.6 multi-file manifests (`packaging/winget/AstraNavi.Desktop*.yaml`)
 * 3. Homebrew Cask (`packaging/homebrew/astra-navi.rb`)
 * 4. Arch AUR (`packaging/aur/PKGBUILD`)
 * 5. Fedora/RHEL RPM (`packaging/rpm/astra-navi.spec`)
 * 6. FreeDesktop AppStream & Desktop entry (`packaging/linux/app.astranavi.Desktop.*`)
 * 7. Linux `arm64`/`aarch64` release pipeline coverage (`.github/workflows/release.yml`,
 *    `electron-builder.yml`)
 * 8. Hygiene gate across `packaging/**`: zero raw secrets, zero bundled browser-automation
 *    or multi-GB model bloat, zero `.svg` icon hacks.
 *
 * Usage:
 *   node scripts/verify-packaging-manifests.mjs
 *   node scripts/verify-packaging-manifests.mjs --json
 *   node scripts/verify-packaging-manifests.mjs --root /path/to/repo
 */

import console from "node:console";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CANONICAL_APP_ID = "app.astranavi.Desktop";
const EXPECTED_PRODUCT_NAME = "Astra Navi Desktop";
const EXPECTED_LICENSE = "MIT";

const SHA256_OR_PLACEHOLDER_RE =
  /^(?:[0-9a-fA-F]{64}|REPLACE_WITH_RELEASE_[A-Z0-9_]*SHA256[A-Z0-9_]*)$/;

const RAW_SECRET_RE =
  /(?:-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|astra_tok_[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{16,})/;

const FORBIDDEN_BLOAT_RE = /\b(?:playwright|playwright-core|puppeteer|puppeteer-core)\b/i;
const FORBIDDEN_MODEL_EXT_RE = /\.(?:gguf|safetensors|ckpt)\b/i;
const FORBIDDEN_SVG_HACK_RE = /\.svg\b/i;

/**
 * Converts a semver string (e.g. `1.0.0-rc.1`) to a Store-valid MSIX 4-part quad (`1.0.0.0`).
 * @param {string} semver
 * @returns {string | null}
 */
export function semverToMsixQuad(semver) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    semver.trim(),
  );
  if (!match) return null;
  return `${match[1]}.${match[2]}.${match[3]}.0`;
}

/**
 * Converts a semver string (e.g. `1.0.0-rc.1`) to an Arch AUR `pkgver` without hyphens (`1.0.0.rc.1`).
 * @param {string} semver
 * @returns {string}
 */
export function semverToAurPkgver(semver) {
  return semver.trim().replace(/-/g, ".");
}

/**
 * Converts a semver string (e.g. `1.0.0-rc.1`) to a Fedora/RPM version (`1.0.0~rc.1`).
 * @param {string} semver
 * @returns {string}
 */
export function semverToRpmVersion(semver) {
  return semver.trim().replace(/-/, "~");
}

/**
 * Lightweight zero-dependency XML well-formedness validator.
 * Checks XML declaration, balanced tag stack, valid quoted attributes, and single root element.
 * @param {string} xml
 * @returns {{ ok: boolean; rootTag: string | null; error: string | null }}
 */
export function validateXmlWellFormedness(xml) {
  if (typeof xml !== "string" || xml.trim().length === 0) {
    return { ok: false, rootTag: null, error: "Empty XML document" };
  }

  let cursor = xml.replace(/^\uFEFF/, "");

  // Optional XML declaration
  const declMatch = /^\s*<\?xml\s+([^?]*?)\?>/.exec(cursor);
  if (declMatch) {
    if (!/\bversion\s*=\s*["']1\.[01]["']/.test(declMatch[1] ?? "")) {
      return { ok: false, rootTag: null, error: "Invalid XML declaration version attribute" };
    }
    cursor = cursor.slice(declMatch[0].length);
  }

  // Strip comments and CDATA while ensuring they are properly terminated.
  if (cursor.includes("<!--")) {
    let idx = 0;
    let stripped = "";
    while (idx < cursor.length) {
      const start = cursor.indexOf("<!--", idx);
      if (start === -1) {
        stripped += cursor.slice(idx);
        break;
      }
      stripped += cursor.slice(idx, start);
      const end = cursor.indexOf("-->", start + 4);
      if (end === -1) {
        return { ok: false, rootTag: null, error: "Unterminated XML comment" };
      }
      const body = cursor.slice(start + 4, end);
      if (body.includes("--")) {
        return { ok: false, rootTag: null, error: "Invalid '--' sequence inside XML comment" };
      }
      idx = end + 3;
    }
    cursor = stripped;
  }

  if (cursor.includes("<![CDATA[")) {
    let idx = 0;
    let stripped = "";
    while (idx < cursor.length) {
      const start = cursor.indexOf("<![CDATA[", idx);
      if (start === -1) {
        stripped += cursor.slice(idx);
        break;
      }
      stripped += cursor.slice(idx, start);
      const end = cursor.indexOf("]]>", start + 9);
      if (end === -1) {
        return { ok: false, rootTag: null, error: "Unterminated CDATA section" };
      }
      idx = end + 3;
    }
    cursor = stripped;
  }

  const stack = [];
  let rootTag = null;
  let rootClosed = false;
  let pos = 0;

  const attrChunkRe =
    /^\s*(?:[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*')\s*)*$/;

  while (pos < cursor.length) {
    const lt = cursor.indexOf("<", pos);
    if (lt === -1) {
      const trailing = cursor.slice(pos).trim();
      if (trailing.length > 0 && stack.length === 0) {
        return { ok: false, rootTag, error: `Unexpected text outside root element: ${trailing.slice(0, 40)}` };
      }
      break;
    }

    const textBefore = cursor.slice(pos, lt);
    if (textBefore.includes(">")) {
      return { ok: false, rootTag, error: "Unexpected '>' in XML text content" };
    }
    if (stack.length === 0 && textBefore.trim().length > 0) {
      return { ok: false, rootTag, error: "Unexpected text outside root element" };
    }

    const gt = cursor.indexOf(">", lt + 1);
    if (gt === -1) {
      return { ok: false, rootTag, error: "Unclosed '<' tag" };
    }

    const rawTag = cursor.slice(lt + 1, gt);
    if (rawTag.includes("<")) {
      return { ok: false, rootTag, error: `Nested '<' inside tag <${rawTag.slice(0, 40)}>` };
    }

    // Closing tag
    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim();
      if (!/^[A-Za-z_][\w:.-]*$/.test(closeName)) {
        return { ok: false, rootTag, error: `Invalid closing tag </${rawTag.slice(1)}>` };
      }
      const expected = stack.pop();
      if (expected !== closeName) {
        return {
          ok: false,
          rootTag,
          error: `Mismatched closing tag </${closeName}> (expected </${expected ?? "none"}>)`,
        };
      }
      if (stack.length === 0) {
        rootClosed = true;
      }
      pos = gt + 1;
      continue;
    }

    // Reject stray processing instructions / DOCTYPE in body
    if (rawTag.startsWith("?") || rawTag.startsWith("!")) {
      return { ok: false, rootTag, error: `Unexpected XML directive <${rawTag.slice(0, 32)}>` };
    }

    if (rootClosed) {
      return { ok: false, rootTag, error: "Multiple root elements found in XML document" };
    }

    const selfClosing = rawTag.endsWith("/");
    const inner = selfClosing ? rawTag.slice(0, -1) : rawTag;
    const nameMatch = /^([A-Za-z_][\w:.-]*)([\s\S]*)$/.exec(inner);
    if (!nameMatch) {
      return { ok: false, rootTag, error: `Malformed opening tag <${rawTag.slice(0, 40)}>` };
    }

    const tagName = nameMatch[1];
    const attrPart = nameMatch[2] ?? "";
    if (attrPart.length > 0 && !/^\s/.test(attrPart)) {
      return { ok: false, rootTag, error: `Missing whitespace after tag name <${tagName}>` };
    }
    if (!attrChunkRe.test(attrPart)) {
      return { ok: false, rootTag, error: `Malformed attributes in <${tagName}>` };
    }

    if (rootTag === null) {
      rootTag = tagName;
    }
    if (!selfClosing) {
      stack.push(tagName);
    } else if (stack.length === 0) {
      rootClosed = true;
    }

    pos = gt + 1;
  }

  if (rootTag === null) {
    return { ok: false, rootTag: null, error: "No root element found in XML document" };
  }
  if (stack.length > 0) {
    return { ok: false, rootTag, error: `Unclosed XML tag(s): ${stack.join(", ")}` };
  }
  return { ok: true, rootTag, error: null };
}

/**
 * Reads a UTF-8 file or returns `null` if absent.
 * @param {string} filePath
 * @returns {Promise<string | null>}
 */
async function readTextIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return readFile(filePath, "utf8");
}

/**
 * Recursively collects all files under `dir`.
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Extracts a top-level YAML scalar (`Key: Value`) from a simple manifest file.
 * @param {string} text
 * @param {string} key
 * @returns {string | null}
 */
function readYamlScalar(text, key) {
  const re = new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m");
  const match = re.exec(text);
  if (!match?.[1]) return null;
  return match[1].replace(/^["']|["']$/g, "").trim();
}

/**
 * Checks MSIX manifest (`packaging/msix/AppxManifest.xml` + `packaging/msix/README.md`).
 * @param {string} root
 * @param {string} semver
 */
async function checkMsix(root, semver) {
  const failures = [];
  const expectedQuad = semverToMsixQuad(semver);
  if (!expectedQuad) {
    failures.push(`Cannot derive MSIX 4-part quad from package.json version "${semver}"`);
  }

  const manifestPath = join(root, "packaging", "msix", "AppxManifest.xml");
  const readmePath = join(root, "packaging", "msix", "README.md");
  const xml = await readTextIfExists(manifestPath);
  const readme = await readTextIfExists(readmePath);

  if (!xml) {
    failures.push("Missing packaging/msix/AppxManifest.xml");
  } else {
    const parsed = validateXmlWellFormedness(xml);
    if (!parsed.ok) {
      failures.push(`packaging/msix/AppxManifest.xml XML invalid: ${parsed.error}`);
    } else if (parsed.rootTag !== "Package") {
      failures.push(`packaging/msix/AppxManifest.xml root tag must be <Package> (got <${parsed.rootTag}>)`);
    }

    const identityTag = /<Identity\b([\s\S]*?)\/>/.exec(xml)?.[1] ?? "";
    if (!identityTag) {
      failures.push("packaging/msix/AppxManifest.xml missing <Identity ... /> element");
    } else {
      const nameAttr = /\bName="([^"]+)"/.exec(identityTag)?.[1];
      const versionAttr = /\bVersion="([^"]+)"/.exec(identityTag)?.[1];
      if (nameAttr !== CANONICAL_APP_ID) {
        failures.push(`MSIX Identity Name must be "${CANONICAL_APP_ID}" (got "${nameAttr ?? "missing"}")`);
      }
      if (expectedQuad && versionAttr !== expectedQuad) {
        failures.push(
          `MSIX Identity Version must match package.json quad "${expectedQuad}" (got "${versionAttr ?? "missing"}")`,
        );
      }
    }

    if (!/<rescap:Capability\s+Name="runFullTrust"\s*\/>/.test(xml)) {
      failures.push('MSIX manifest missing <rescap:Capability Name="runFullTrust" />');
    }
    if (!new RegExp(`DisplayName="${EXPECTED_PRODUCT_NAME}"`).test(xml)) {
      failures.push(`MSIX VisualElements missing DisplayName="${EXPECTED_PRODUCT_NAME}"`);
    }
    if (!xml.includes(semver)) {
      failures.push(`MSIX manifest header comment should track synced semver "${semver}"`);
    }
  }

  if (!readme) {
    failures.push("Missing packaging/msix/README.md");
  } else {
    for (const marker of [
      CANONICAL_APP_ID,
      semver,
      expectedQuad ?? "1.0.0.0",
      "Azure Artifact Signing",
      "Microsoft Store",
      "arm64",
      "x64",
    ]) {
      if (!readme.includes(marker)) {
        failures.push(`packaging/msix/README.md missing expected guidance marker: ${marker}`);
      }
    }
  }

  return {
    id: "msix",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `AppxManifest.xml + README.md valid (${CANONICAL_APP_ID}, quad=${expectedQuad}, runFullTrust)`
        : failures.join("; "),
    failures,
  };
}

/**
 * Checks WinGet 1.6 multi-file manifests under `packaging/winget/`.
 * @param {string} root
 * @param {string} semver
 */
async function checkWinget(root, semver) {
  const failures = [];
  const versionPath = join(root, "packaging", "winget", "AstraNavi.Desktop.yaml");
  const installerPath = join(root, "packaging", "winget", "AstraNavi.Desktop.installer.yaml");
  const localePath = join(root, "packaging", "winget", "AstraNavi.Desktop.locale.en-US.yaml");

  const versionYml = await readTextIfExists(versionPath);
  const installerYml = await readTextIfExists(installerPath);
  const localeYml = await readTextIfExists(localePath);

  const files = [
    ["AstraNavi.Desktop.yaml", versionYml, "version"],
    ["AstraNavi.Desktop.installer.yaml", installerYml, "installer"],
    ["AstraNavi.Desktop.locale.en-US.yaml", localeYml, "defaultLocale"],
  ];

  for (const [name, content, expectedType] of files) {
    if (!content) {
      failures.push(`Missing packaging/winget/${name}`);
      continue;
    }
    if (/^\t/m.test(content)) {
      failures.push(`packaging/winget/${name} contains tab indentation (invalid YAML)`);
    }
    const pkgId = readYamlScalar(content, "PackageIdentifier");
    const pkgVer = readYamlScalar(content, "PackageVersion");
    const manifestType = readYamlScalar(content, "ManifestType");
    const manifestVer = readYamlScalar(content, "ManifestVersion");

    if (pkgId !== "AstraNavi.Desktop") {
      failures.push(`${name}: PackageIdentifier must be "AstraNavi.Desktop" (got "${pkgId}")`);
    }
    if (pkgVer !== semver) {
      failures.push(`${name}: PackageVersion must match package.json "${semver}" (got "${pkgVer}")`);
    }
    if (manifestType !== expectedType) {
      failures.push(`${name}: ManifestType must be "${expectedType}" (got "${manifestType}")`);
    }
    if (manifestVer !== "1.6.0") {
      failures.push(`${name}: ManifestVersion must be "1.6.0" (got "${manifestVer}")`);
    }
  }

  if (versionYml && readYamlScalar(versionYml, "DefaultLocale") !== "en-US") {
    failures.push("AstraNavi.Desktop.yaml: DefaultLocale must be en-US");
  }

  if (installerYml) {
    if (!/^\s*Silent:\s*\S+/m.test(installerYml) || !/^\s*SilentWithProgress:\s*\S+/m.test(installerYml)) {
      failures.push("AstraNavi.Desktop.installer.yaml missing Silent / SilentWithProgress switches");
    }
    if (!installerYml.includes(`ProductCode: ${CANONICAL_APP_ID}`)) {
      failures.push(`AstraNavi.Desktop.installer.yaml missing ProductCode: ${CANONICAL_APP_ID}`);
    }

    // Parse installer blocks cleanly
    const installersSection = installerYml.split(/^Installers:\s*$/m)[1] ?? "";
    const blocks = installersSection
      .split(/\n\s*-\s+Architecture:\s*/)
      .slice(1)
      .map((chunk) => `Architecture: ${chunk}`);

    const seenCombos = new Set();
    for (const block of blocks) {
      const arch = /^\s*Architecture:\s*(\S+)/m.exec(block)?.[1] ?? "";
      const type = /^\s*InstallerType:\s*(\S+)/m.exec(block)?.[1] ?? "";
      const url = /^\s*InstallerUrl:\s*(\S+)/m.exec(block)?.[1] ?? "";
      const sha = /^\s*InstallerSha256:\s*(\S+)/m.exec(block)?.[1] ?? "";
      seenCombos.add(`${type}:${arch}`);

      if (!url.startsWith("https://") || !url.includes(`v${semver}`)) {
        failures.push(`WinGet installer (${type}/${arch}) URL must be HTTPS referencing v${semver}`);
      }
      if (!SHA256_OR_PLACEHOLDER_RE.test(sha)) {
        failures.push(`WinGet installer (${type}/${arch}) has invalid InstallerSha256 "${sha}"`);
      }
    }

    for (const requiredCombo of ["nullsoft:x64"]) {
      if (!seenCombos.has(requiredCombo)) {
        failures.push(`AstraNavi.Desktop.installer.yaml missing required installer entry: ${requiredCombo}`);
      }
    }
  }

  if (localeYml) {
    if (readYamlScalar(localeYml, "License") !== EXPECTED_LICENSE) {
      failures.push(`AstraNavi.Desktop.locale.en-US.yaml License must be ${EXPECTED_LICENSE}`);
    }
    if (readYamlScalar(localeYml, "PackageName") !== EXPECTED_PRODUCT_NAME) {
      failures.push(`AstraNavi.Desktop.locale.en-US.yaml PackageName must be ${EXPECTED_PRODUCT_NAME}`);
    }
    if (!localeYml.includes(CANONICAL_APP_ID)) {
      failures.push(`AstraNavi.Desktop.locale.en-US.yaml must reference ${CANONICAL_APP_ID}`);
    }
    if (!/^PrivacyUrl:\s*https:\/\//m.test(localeYml)) {
      failures.push("AstraNavi.Desktop.locale.en-US.yaml missing HTTPS PrivacyUrl");
    }
  }

  return {
    id: "winget",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `WinGet 1.6 multi-file manifests valid (${semver}, published Windows installer entries, silent switches)`
        : failures.join("; "),
    failures,
  };
}

/**
 * Checks Homebrew Cask (`packaging/homebrew/astra-navi.rb`).
 * @param {string} root
 * @param {string} semver
 */
async function checkHomebrew(root, semver) {
  const failures = [];
  const caskPath = join(root, "packaging", "homebrew", "astra-navi.rb");
  const rb = await readTextIfExists(caskPath);

  if (!rb) {
    failures.push("Missing packaging/homebrew/astra-navi.rb");
  } else {
    if (!/^cask\s+"astra-navi"\s+do\s*$/m.test(rb)) {
      failures.push('packaging/homebrew/astra-navi.rb must declare `cask "astra-navi" do`');
    }
    const verMatch = /^\s*version\s+"([^"]+)"/m.exec(rb);
    if (verMatch?.[1] !== semver) {
      failures.push(
        `packaging/homebrew/astra-navi.rb version must match package.json "${semver}" (got "${verMatch?.[1] ?? "missing"}")`,
      );
    }

    const doCount = (rb.match(/\bdo\b/g) ?? []).length;
    const endCount = (rb.match(/^\s*end\s*$/gm) ?? []).length;
    if (doCount !== endCount || doCount < 4) {
      failures.push(
        `packaging/homebrew/astra-navi.rb unbalanced Ruby do/end blocks (do=${doCount}, end=${endCount})`,
      );
    }

    const armBlock = /on_arm\s+do([\s\S]*?)^\s*end/m.exec(rb)?.[1] ?? "";
    const intelBlock = /on_intel\s+do([\s\S]*?)^\s*end/m.exec(rb)?.[1] ?? "";

    if (!armBlock) {
      failures.push("packaging/homebrew/astra-navi.rb missing `on_arm do ... end` block");
    } else {
      const armSha = /sha256\s+"([^"]+)"/.exec(armBlock)?.[1] ?? "";
      if (!SHA256_OR_PLACEHOLDER_RE.test(armSha)) {
        failures.push(`Homebrew on_arm sha256 invalid: "${armSha}"`);
      }
      if (!/arm64\.dmg/.test(armBlock) || !/https:\/\//.test(armBlock)) {
        failures.push("Homebrew on_arm block must reference HTTPS arm64 DMG URL");
      }
    }

    if (!intelBlock) {
      failures.push("packaging/homebrew/astra-navi.rb missing `on_intel do ... end` block");
    } else {
      const intelSha = /sha256\s+"([^"]+)"/.exec(intelBlock)?.[1] ?? "";
      if (!SHA256_OR_PLACEHOLDER_RE.test(intelSha)) {
        failures.push(`Homebrew on_intel sha256 invalid: "${intelSha}"`);
      }
      if (
        !intelBlock.includes("Astra.Navi.Desktop-#{version}.dmg") ||
        /-x64\.dmg/.test(intelBlock) ||
        !/https:\/\//.test(intelBlock)
      ) {
        failures.push(
          "Homebrew on_intel block must reference HTTPS Astra.Navi.Desktop-#{version}.dmg (no -x64 suffix)",
        );
      }
    }

    if (!rb.includes(`app "${EXPECTED_PRODUCT_NAME}.app"`)) {
      failures.push(`packaging/homebrew/astra-navi.rb missing app "${EXPECTED_PRODUCT_NAME}.app"`);
    }
    if (!/zap\s+trash:\s*\[/.test(rb)) {
      failures.push("packaging/homebrew/astra-navi.rb missing `zap trash: [...]` cleanup list");
    }
    if (!rb.includes(CANONICAL_APP_ID)) {
      failures.push(`packaging/homebrew/astra-navi.rb must reference canonical ID ${CANONICAL_APP_ID}`);
    }
    if (!/^\s*auto_updates\s+false\s*$/m.test(rb)) {
      failures.push("packaging/homebrew/astra-navi.rb must declare `auto_updates false`");
    }
  }

  return {
    id: "homebrew",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `Homebrew Cask valid (${semver}, on_arm arm64 + on_intel x64, app + zap trash)`
        : failures.join("; "),
    failures,
  };
}

/**
 * Checks Arch AUR `packaging/aur/PKGBUILD`.
 * @param {string} root
 * @param {string} semver
 */
async function checkAur(root, semver) {
  const failures = [];
  const expectedAurVer = semverToAurPkgver(semver);
  const pkgbuildPath = join(root, "packaging", "aur", "PKGBUILD");
  const content = await readTextIfExists(pkgbuildPath);

  if (!content) {
    failures.push("Missing packaging/aur/PKGBUILD");
  } else {
    const pkgname = /^pkgname=['"]?([^\s'"]+)['"]?/m.exec(content)?.[1];
    const upstreamVer = /^_upstream_ver=['"]?([^\s'"]+)['"]?/m.exec(content)?.[1];
    const pkgver = /^pkgver=['"]?([^\s'"]+)['"]?/m.exec(content)?.[1];

    if (pkgname !== "astra-navi-desktop") {
      failures.push(`PKGBUILD pkgname must be "astra-navi-desktop" (got "${pkgname ?? "missing"}")`);
    }
    if (upstreamVer !== semver) {
      failures.push(`PKGBUILD _upstream_ver must match "${semver}" (got "${upstreamVer ?? "missing"}")`);
    }
    if (pkgver !== expectedAurVer) {
      failures.push(`PKGBUILD pkgver must be "${expectedAurVer}" (got "${pkgver ?? "missing"}")`);
    }
    if (pkgver && pkgver.includes("-")) {
      failures.push(`PKGBUILD pkgver must not contain '-' (got "${pkgver}")`);
    }
    if (!/^license=\(\s*['"]MIT['"]\s*\)/m.test(content)) {
      failures.push("PKGBUILD must declare license=('MIT')");
    }
    const archLine = /^arch=\(([^)]+)\)/m.exec(content)?.[1] ?? "";
    if (!archLine.includes("x86_64") || !archLine.includes("aarch64")) {
      failures.push("PKGBUILD arch=() must include both x86_64 and aarch64");
    }
    for (const marker of [
      "source_x86_64=",
      "source_aarch64=",
      "sha256sums_x86_64=",
      "sha256sums_aarch64=",
      `${CANONICAL_APP_ID}.desktop`,
      `${CANONICAL_APP_ID}.metainfo.xml`,
      ".aur-managed",
      "package()",
    ]) {
      if (!content.includes(marker)) {
        failures.push(`PKGBUILD missing required declaration: ${marker}`);
      }
    }
  }

  return {
    id: "aur",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `Arch AUR PKGBUILD valid (upstream=${semver}, pkgver=${expectedAurVer}, x86_64+aarch64)`
        : failures.join("; "),
    failures,
  };
}

/**
 * Checks Fedora/RHEL RPM spec (`packaging/rpm/astra-navi.spec`).
 * @param {string} root
 * @param {string} semver
 */
async function checkRpm(root, semver) {
  const failures = [];
  const expectedRpmVer = semverToRpmVersion(semver);
  const specPath = join(root, "packaging", "rpm", "astra-navi.spec");
  const content = await readTextIfExists(specPath);

  if (!content) {
    failures.push("Missing packaging/rpm/astra-navi.spec");
  } else {
    const upstreamVer = /^%global\s+upstream_version\s+(\S+)/m.exec(content)?.[1];
    const rpmVer = /^Version:\s*(\S+)/m.exec(content)?.[1];
    const license = /^License:\s*(\S+)/m.exec(content)?.[1];
    const exclusiveArch = /^ExclusiveArch:\s*(.+)$/m.exec(content)?.[1] ?? "";

    if (upstreamVer !== semver) {
      failures.push(`RPM spec %global upstream_version must match "${semver}" (got "${upstreamVer ?? "missing"}")`);
    }
    if (rpmVer !== expectedRpmVer) {
      failures.push(`RPM spec Version must be "${expectedRpmVer}" (got "${rpmVer ?? "missing"}")`);
    }
    if (rpmVer && rpmVer.includes("-")) {
      failures.push(`RPM spec Version must not contain '-' (got "${rpmVer}")`);
    }
    if (license !== EXPECTED_LICENSE) {
      failures.push(`RPM spec License must be ${EXPECTED_LICENSE} (got "${license ?? "missing"}")`);
    }
    if (!exclusiveArch.includes("x86_64") || !exclusiveArch.includes("aarch64")) {
      failures.push("RPM spec ExclusiveArch must include both x86_64 and aarch64");
    }
    for (const marker of [
      CANONICAL_APP_ID,
      `${CANONICAL_APP_ID}.desktop`,
      `${CANONICAL_APP_ID}.metainfo.xml`,
      ".rpm-managed",
      "%prep",
      "%install",
      "%check",
      "%files",
      "%license LICENSE",
      "%changelog",
    ]) {
      if (!content.includes(marker)) {
        failures.push(`RPM spec missing required section/entry: ${marker}`);
      }
    }
  }

  return {
    id: "rpm",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `Fedora/RHEL RPM spec valid (upstream=${semver}, Version=${expectedRpmVer}, x86_64+aarch64)`
        : failures.join("; "),
    failures,
  };
}

/**
 * Checks FreeDesktop AppStream XML & `.desktop` entry under `packaging/linux/`.
 * @param {string} root
 * @param {string} semver
 */
async function checkLinuxAppStream(root, semver) {
  const failures = [];
  const metainfoPath = join(root, "packaging", "linux", `${CANONICAL_APP_ID}.metainfo.xml`);
  const desktopPath = join(root, "packaging", "linux", `${CANONICAL_APP_ID}.desktop`);
  const xml = await readTextIfExists(metainfoPath);
  const desktop = await readTextIfExists(desktopPath);

  if (!xml) {
    failures.push(`Missing packaging/linux/${CANONICAL_APP_ID}.metainfo.xml`);
  } else {
    const parsed = validateXmlWellFormedness(xml);
    if (!parsed.ok) {
      failures.push(`AppStream metainfo.xml invalid XML: ${parsed.error}`);
    } else if (parsed.rootTag !== "component") {
      failures.push(`AppStream root tag must be <component> (got <${parsed.rootTag}>)`);
    }

    if (!xml.includes(`<id>${CANONICAL_APP_ID}</id>`)) {
      failures.push(`AppStream metainfo.xml missing <id>${CANONICAL_APP_ID}</id>`);
    }
    if (!xml.includes("<metadata_license>CC0-1.0</metadata_license>")) {
      failures.push("AppStream metainfo.xml missing <metadata_license>CC0-1.0</metadata_license>");
    }
    if (!xml.includes(`<project_license>${EXPECTED_LICENSE}</project_license>`)) {
      failures.push(`AppStream metainfo.xml missing <project_license>${EXPECTED_LICENSE}</project_license>`);
    }
    if (!xml.includes(`<launchable type="desktop-id">${CANONICAL_APP_ID}.desktop</launchable>`)) {
      failures.push(`AppStream metainfo.xml missing desktop-id launchable ${CANONICAL_APP_ID}.desktop`);
    }
    if (!new RegExp(`<release\\s+version="${semver.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`).test(xml)) {
      failures.push(`AppStream metainfo.xml missing <release version="${semver}" ...>`);
    }
  }

  if (!desktop) {
    failures.push(`Missing packaging/linux/${CANONICAL_APP_ID}.desktop`);
  } else {
    for (const marker of [
      "[Desktop Entry]",
      "Type=Application",
      `Name=${EXPECTED_PRODUCT_NAME}`,
      `Icon=${CANONICAL_APP_ID}`,
      "StartupWMClass=astra-navi-desktop",
    ]) {
      if (!desktop.includes(marker)) {
        failures.push(`Desktop entry missing required field: ${marker}`);
      }
    }
  }

  return {
    id: "linux-appstream",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `FreeDesktop AppStream XML + .desktop valid (${CANONICAL_APP_ID}, CC0-1.0/MIT, ${semver})`
        : failures.join("; "),
    failures,
  };
}

/**
 * Checks Linux `arm64` build matrix & packaging verification wiring in `electron-builder.yml`
 * and `.github/workflows/release.yml`.
 * @param {string} root
 */
async function checkLinuxArm64Pipeline(root) {
  const failures = [];
  const builderYml = await readTextIfExists(join(root, "electron-builder.yml"));
  const releaseYml = await readTextIfExists(join(root, ".github", "workflows", "release.yml"));

  if (!builderYml) {
    failures.push("Missing electron-builder.yml");
  } else {
    if (!new RegExp(`^appId:\\s*${CANONICAL_APP_ID.replace(/\./g, "\\.")}$`, "m").test(builderYml)) {
      failures.push(`electron-builder.yml appId must be ${CANONICAL_APP_ID}`);
    }
    const linuxBlock =
      /^linux:\n([\s\S]*?)(?=^[A-Za-z0-9_-]+:|(?![\s\S]))/m.exec(builderYml)?.[1] ?? "";
    if (!linuxBlock) {
      failures.push("electron-builder.yml missing linux: block");
    } else {
      for (const target of ["AppImage", "deb", "rpm"]) {
        if (!new RegExp(`target:\\s*${target}\\b`).test(linuxBlock)) {
          failures.push(`electron-builder.yml linux block missing target: ${target}`);
        }
      }
      if (!/-\s*x64\b/.test(linuxBlock) || !/-\s*arm64\b/.test(linuxBlock)) {
        failures.push("electron-builder.yml linux targets must declare both x64 and arm64");
      }
    }
  }

  if (!releaseYml) {
    failures.push("Missing .github/workflows/release.yml");
  } else {
    if (!releaseYml.includes("node scripts/verify-packaging-manifests.mjs")) {
      failures.push(".github/workflows/release.yml must run `node scripts/verify-packaging-manifests.mjs`");
    }
    const linuxJobStart = releaseYml.indexOf("\n  package-linux:\n");
    if (linuxJobStart === -1) {
      failures.push(".github/workflows/release.yml missing package-linux job");
    } else {
      const rest = releaseYml.slice(linuxJobStart + 1);
      const nextJob = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
      const linuxJob = nextJob === -1 ? rest : rest.slice(0, nextJob + 1);

      if (!linuxJob.includes("arch: x64") || !linuxJob.includes("arch: arm64")) {
        failures.push("release.yml package-linux matrix must include both arch: x64 and arch: arm64");
      }
      if (!linuxJob.includes("ubuntu-24.04-arm")) {
        failures.push("release.yml package-linux arm64 leg should run on ubuntu-24.04-arm");
      }
      if (!linuxJob.includes("--rpm") && !linuxJob.includes("--linux rpm")) {
        failures.push("release.yml package-linux should build .rpm packages alongside AppImage and .deb");
      }
      if (!linuxJob.includes("dist/*.rpm")) {
        failures.push("release.yml package-linux artifact upload must include dist/*.rpm");
      }
    }
    if (!releaseYml.includes("-name '*.rpm'")) {
      failures.push("release.yml draft-github-release must consolidate *.rpm artifacts");
    }
  }

  return {
    id: "linux-arm64-pipeline",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? "electron-builder.yml + release.yml Linux x64/arm64 (AppImage, deb, rpm) + manifest verification wired"
        : failures.join("; "),
    failures,
  };
}

/**
 * Hygiene scan across all files in `packaging/**` for secrets, forbidden bloat, and SVG hacks.
 * @param {string} root
 */
async function checkPackagingHygiene(root) {
  const failures = [];
  const packagingDir = join(root, "packaging");
  const files = await walkFiles(packagingDir);
  if (files.length === 0) {
    failures.push("No files found under packaging/");
  }

  for (const fullPath of files) {
    const rel = relative(root, fullPath).split("\\").join("/");
    const text = await readFile(fullPath, "utf8");

    if (RAW_SECRET_RE.test(text)) {
      failures.push(`${rel}: detected raw secret or private key material`);
    }
    if (FORBIDDEN_BLOAT_RE.test(text)) {
      failures.push(`${rel}: detected forbidden browser-automation bloat reference`);
    }
    if (FORBIDDEN_MODEL_EXT_RE.test(text)) {
      failures.push(`${rel}: detected forbidden bundled model weight extension`);
    }
    if (FORBIDDEN_SVG_HACK_RE.test(text)) {
      failures.push(`${rel}: detected forbidden .svg asset hack`);
    }
  }

  return {
    id: "packaging-hygiene",
    ok: failures.length === 0,
    detail:
      failures.length === 0
        ? `${files.length} packaging files scanned: 0 raw secrets, 0 forbidden bloat, 0 .svg hacks`
        : failures.join("; "),
    failures,
    meta: { filesScanned: files.length },
  };
}

/**
 * Runs all offline storefront & distro packaging manifest checks against `rootDir`.
 * @param {{ rootDir?: string }} [options]
 */
export async function verifyPackagingManifests(options = {}) {
  const rootDir = resolve(options.rootDir ?? DEFAULT_REPO_ROOT);
  const pkgText = await readTextIfExists(join(rootDir, "package.json"));
  if (!pkgText) {
    return {
      ok: false,
      passed: 0,
      total: 1,
      rootDir,
      version: null,
      appId: CANONICAL_APP_ID,
      checks: [
        {
          id: "package-json",
          ok: false,
          detail: "Missing package.json",
          failures: ["Missing package.json"],
        },
      ],
    };
  }

  const pkg = JSON.parse(pkgText);
  const semver = typeof pkg.version === "string" ? pkg.version.trim() : "";
  const pkgFailures = [];
  if (!semver) pkgFailures.push("package.json missing valid version");
  if (pkg.license !== EXPECTED_LICENSE) {
    pkgFailures.push(`package.json license must remain ${EXPECTED_LICENSE} (got "${pkg.license}")`);
  }

  const pkgCheck = {
    id: "package-metadata",
    ok: pkgFailures.length === 0,
    detail:
      pkgFailures.length === 0
        ? `package.json synced (version=${semver}, license=${pkg.license}, appId=${CANONICAL_APP_ID})`
        : pkgFailures.join("; "),
    failures: pkgFailures,
  };

  const checks = [
    pkgCheck,
    ...(await Promise.all([
      checkMsix(rootDir, semver),
      checkWinget(rootDir, semver),
      checkHomebrew(rootDir, semver),
      checkAur(rootDir, semver),
      checkRpm(rootDir, semver),
      checkLinuxAppStream(rootDir, semver),
      checkLinuxArm64Pipeline(rootDir),
      checkPackagingHygiene(rootDir),
    ])),
  ];

  const passed = checks.filter((c) => c.ok).length;
  return {
    ok: passed === checks.length,
    passed,
    total: checks.length,
    rootDir,
    version: semver,
    appId: CANONICAL_APP_ID,
    checks,
  };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const asJson = argv.includes("--json");
  const rootIdx = argv.indexOf("--root");
  const rootDir = rootIdx !== -1 && argv[rootIdx + 1] ? argv[rootIdx + 1] : DEFAULT_REPO_ROOT;

  const report = await verifyPackagingManifests({ rootDir });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Packaging Manifests Audit: ${report.ok ? "PASS" : "FAIL"} (${report.passed}/${report.total} gates, version=${report.version}, appId=${report.appId})`,
    );
    for (const check of report.checks) {
      console.log(`  [${check.ok ? "PASS" : "FAIL"}] ${check.id}: ${check.detail}`);
    }
  }

  if (!report.ok) {
    process.exitCode = 1;
  }
}
