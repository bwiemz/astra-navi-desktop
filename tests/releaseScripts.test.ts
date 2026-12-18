import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  extractReleaseNotes,
  MAX_RELEASE_NOTES_CHARS,
} from "../scripts/extract-release-notes.mjs";

const ROOT = resolve(import.meta.dirname, "..");

describe("release asset, legal, community & workflow completeness", () => {
  it("contains non-empty Windows ICO, extension PNGs, workflows, issue templates, legal docs & asset license", () => {
    const requiredFiles = [
      "assets/icon.ico",
      "assets/models/ai-navigator/LICENSE.txt",
      "browser-bridge/icons/icon-16.png",
      "browser-bridge/icons/icon-32.png",
      "browser-bridge/icons/icon-48.png",
      "browser-bridge/icons/icon-128.png",
      "browser-bridge/STORE_LISTING.md",
      ".github/workflows/release.yml",
      ".github/ISSUE_TEMPLATE/bug_report.yml",
      ".github/ISSUE_TEMPLATE/feature_request.yml",
      ".github/ISSUE_TEMPLATE/config.yml",
      "PRIVACY.md",
      "CHANGELOG.md",
      "NOTICE.md",
      "scripts/verify-clean-windows.ps1",
    ];
    for (const rel of requiredFiles) {
      const full = join(ROOT, rel);
      expect(existsSync(full), `Missing release file: ${rel}`).toBe(true);
      expect(statSync(full).size, `Empty release file: ${rel}`).toBeGreaterThan(0);
    }

    const notice = readFileSync(join(ROOT, "NOTICE.md"), "utf8");
    expect(notice).not.toContain("voice actresses");
    expect(notice).toContain("OFL-1.1");
    expect(notice).toContain("Apache-2.0");
    expect(notice).toContain("BSD-3-Clause");
    expect(notice).toContain("Qwen3.5 4B / 9B / 72B");

    const privacy = readFileSync(join(ROOT, "PRIVACY.md"), "utf8");
    expect(privacy).toContain("Export Support Bundle (Redacted)");
    expect(privacy).toContain("app.astranavi.dom_bridge");

    const releaseYml = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
    expect(releaseYml).not.toContain("astra-navi-supporter");
    expect(releaseYml).not.toContain("SUPPORTER_OVERLAY_TOKEN");
    expect(releaseYml).toContain("id-token: write");
    expect(releaseYml).toContain("signing_mode");
    expect(releaseYml).toContain("--stage unpacked");
    expect(releaseYml).toContain("--stage installers");
    expect(releaseYml).toContain("-VerifyOnly");

    const androidManifest = readFileSync(join(ROOT, "phone-app", "AndroidManifest.xml"), "utf8");
    expect(androidManifest).toContain("android.permission.ACCESS_NETWORK_STATE");

    const extManifest = JSON.parse(readFileSync(join(ROOT, "browser-bridge", "manifest.json"), "utf8")) as {
      browser_specific_settings?: {
        gecko?: { data_collection_permissions?: { required?: string[] } };
      };
    };
    expect(extManifest.browser_specific_settings?.gecko?.data_collection_permissions?.required).toContain("none");

    const signPs1 = readFileSync(join(ROOT, "scripts", "sign-windows.ps1"), "utf8");
    expect(signPs1).toContain("Get-AuthenticodeSignature");
    expect(signPs1).toContain("TimeStamperCertificate");
    expect(signPs1).toContain("AZURE_CODE_SIGNING_CERT_PROFILE_PRIVATE");
    expect(signPs1).toContain("AssertNoThirdPartyResignDir");
    expect(signPs1).toContain("RequireAllTargets");

    const builderYml = readFileSync(join(ROOT, "electron-builder.yml"), "utf8");
    expect(builderYml).not.toContain("!win-hands-native/bin/**/!(win-hands.exe)");

    expect(releaseYml).toContain("-RequireAllTargets");
    expect(releaseYml).toContain("isTrustedReleaseRef");
    expect(releaseYml).toContain("refs/heads/main");
    expect(releaseYml).toContain("refs/tags/v*");
    expect(releaseYml).toContain(
      "dist\\win-unpacked\\resources\\hands\\win-hands-native\\bin\\Release\\net9.0\\win-x64\\publish\\win-hands.exe",
    );

    const extBackground = readFileSync(join(ROOT, "browser-bridge", "background.js"), "utf8");
    expect(extBackground).toContain("tab.incognito");

    const pkgExtScript = readFileSync(join(ROOT, "scripts", "package-extension.ts"), "utf8");
    expect(pkgExtScript).toContain('delete chromiumManifest["browser_specific_settings"]');
    expect(pkgExtScript).toContain('background: { service_worker: "background.js" }');
    expect(pkgExtScript).toContain('background: { scripts: ["background.js"] }');
  });

  it("attaches SHA256SUMS.txt of the release files and its release-key signature to the draft GitHub release (workflow source)", () => {
    const job = jobOf(workflow("release.yml"), "draft-github-release");
    expect(job).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(job).toContain("(cd upload && sha256sum * > SHA256SUMS.txt)");
    expect(job).toContain('gh release create "${TAG}" upload/*');
    expect(job).toContain("--draft");
    // Written, then signed, then checked without the key, then published: `upload/*` is
    // read last, so the signature file goes up with the list it signs.
    expectInOrder(job, [
      "(cd upload && sha256sum * > SHA256SUMS.txt)",
      "sign-release.ts sign-checksums --key-file",
      "sign-release.ts verify-checksums --file upload/SHA256SUMS.txt",
      'gh release create "${TAG}" upload/*',
    ]);
  });

  it("holds the release key in one job of the release environment, in a private file deleted before anything is published (workflow source)", () => {
    const release = workflow("release.yml");
    const job = jobOf(release, "draft-github-release");
    const SECRET = "PLUGIN_RELEASE_KEY_PEM";

    // One job, one workflow, and the job is in the environment that owns the secret.
    expect(release.split(SECRET).length - 1).toBe(job.split(SECRET).length - 1);
    for (const name of readdirSync(join(ROOT, ".github", "workflows"))) {
      if (name !== "release.yml") expect(workflow(name), name).not.toContain(SECRET);
    }
    expect(job).toMatch(/\n {4}environment: release\n/);

    // The secret comes in through one `env:` entry of one step, never inside a script.
    const fromSecrets = job.split("\n").filter((line) => line.includes(`secrets.${SECRET}`));
    expect(fromSecrets.map((line) => line.trim())).toEqual([
      `${SECRET}: \${{ secrets.${SECRET} }}`,
    ]);

    // Its value is used on two lines: the test for "absent", and the write to the file.
    const expanded = job
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => new RegExp(`\\$\\{?${SECRET}\\b`).test(line));
    expect(expanded).toEqual([
      `if [[ -z "\${${SECRET}}" ]]; then`,
      `printf '%s\\n' "\${${SECRET}}" > "\${RELEASE_KEY_FILE}"`,
    ]);
    // Nothing shows a script's commands as they run, and nothing reads the file back out.
    expect(job).not.toMatch(
      /set -[a-z]*x|xtrace|\b(?:cat|tee|base64|od|xxd)\b[^\n]*RELEASE_KEY_FILE/,
    );
    for (const line of job.split("\n").filter((entry) => entry.includes("RELEASE_KEY_FILE:"))) {
      expect(line.trim()).toBe("RELEASE_KEY_FILE: ${{ runner.temp }}/plugin-release-key.pem");
    }

    const steps = stepsOf(job);
    const stepWith = (needle: string): number => {
      const found = steps.findIndex((step) => step.includes(needle));
      expect(found, `no step with: ${needle}`).toBeGreaterThanOrEqual(0);
      return found;
    };
    const write = stepWith('> "${RELEASE_KEY_FILE}"');
    const checkKey = stepWith("sign-release.ts check-key --key-file");
    const signPlugins = stepWith("sign-plugins.ts --key-file");
    const signSums = stepWith("sign-release.ts sign-checksums --key-file");
    const remove = stepWith('rm -f "${RELEASE_KEY_FILE}"');
    const publish = stepWith("gh release create");

    // No key: the step fails, and every later step but the delete is skipped.
    expectInOrder(steps[write] ?? "", [
      `if [[ -z "\${${SECRET}}" ]]; then`,
      "exit 1",
      "umask 077",
      `> "\${RELEASE_KEY_FILE}"`,
      'chmod 600 "${RELEASE_KEY_FILE}"',
    ]);
    // Wrong key: stopped before it signs anything.
    expect(write).toBeLessThan(checkKey);
    expect(checkKey).toBeLessThan(signPlugins);
    expect(checkKey).toBeLessThan(signSums);
    // The plugins signed again must be exactly what the tag holds, and verify. A changed
    // file and a new one both count: `git diff` alone would not see a new signature file.
    expectInOrder(steps[signPlugins] ?? "", [
      "sign-plugins.ts --key-file",
      'changed="$(git status --porcelain -- plugins)"',
      'if [[ -n "${changed}" ]]; then',
      "exit 1",
      "npm run verify:plugins",
    ]);
    // A signature file must be there before it is checked and published.
    expectInOrder(job, [
      "sign-release.ts sign-checksums --key-file",
      "test -s upload/SHA256SUMS.txt.sig",
      "sign-release.ts verify-checksums",
      "gh release create",
    ]);
    // Deleted whatever happened before, and before the release is created.
    expect(steps[remove]).toMatch(/\n\s+if: always\(\)\n/);
    expect(signSums).toBeLessThan(remove);
    expect(signPlugins).toBeLessThan(remove);
    expect(remove).toBeLessThan(publish);
    // Only the delete runs after a failure: the publish step has no condition of its own.
    for (const [index, step] of steps.entries()) {
      if (index !== remove) expect(step, step.slice(0, 80)).not.toMatch(/\n\s+if:/);
    }
    // The job that holds the key runs no package's install script.
    expect(job).toContain("npm ci --ignore-scripts");
    expect(job).not.toMatch(/npm (?:ci|install)\s*\n/);
  });

  it("checks every plugin's build and signature on each CI run and before an installer is packaged (workflow source)", () => {
    for (const file of ["ci.yml", "release.yml"]) {
      const job = jobOf(workflow(file), "verify-plugins");
      expectInOrder(job, ["node scripts/build-plugins.ts --check", "npm run verify:plugins"]);
      // It holds no secret: the check is against the public key in the repository.
      expect(job, file).not.toContain("secrets.");
    }
    const release = workflow("release.yml");
    expect(jobOf(release, "package-linux")).toMatch(/\n {4}needs: \[[^\]]*\bverify-plugins\b/);
    expect(jobOf(release, "package-windows")).toMatch(/\n {4}needs: \[[^\]]*\bverify-plugins\b/);

    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["verify:plugins"]).toBe("node scripts/sign-plugins.ts --verify");
  });

  it("runs npm run build before npm run check in package-linux so out/main exists for Linux CI tests (workflow source)", () => {
    const release = workflow("release.yml");
    const stepLineMatches = (step: string, pattern: RegExp): boolean =>
      step.split("\n").some((line) => pattern.test(line.trim()));

    const linuxSteps = stepsOf(jobOf(release, "package-linux"));
    const linuxCi = linuxSteps.findIndex((s) => stepLineMatches(s, /^(?:run:\s*)?npm ci$/));
    const linuxBuild = linuxSteps.findIndex((s) =>
      stepLineMatches(s, /^(?:run:\s*)?npm run build$/),
    );
    const linuxCheck = linuxSteps.findIndex((s) =>
      stepLineMatches(s, /^(?:run:\s*)?npm run check$/),
    );
    expect(linuxCi, "package-linux must run npm ci").toBeGreaterThanOrEqual(0);
    expect(linuxBuild, "package-linux must run npm run build after npm ci").toBeGreaterThan(
      linuxCi,
    );
    expect(
      linuxCheck,
      "package-linux must run npm run build before npm run check",
    ).toBeGreaterThan(linuxBuild);

    for (const name of ["package-windows", "package-macos"] as const) {
      const steps = stepsOf(jobOf(release, name));
      const buildIdx = steps.findIndex((s) => stepLineMatches(s, /^(?:run:\s*)?npm run build$/));
      const checkIdx = steps.findIndex((s) =>
        stepLineMatches(
          s,
          /^(?:run:\s*)?(?:npm run check(?:\s|$)|npm (?:run )?test(?:\s|$)|npx vitest(?:\s|$))/,
        ),
      );
      expect(buildIdx, `${name} must run npm run build`).toBeGreaterThanOrEqual(0);
      if (checkIdx !== -1) {
        expect(buildIdx, `${name} must run npm run build before unit tests`).toBeLessThan(checkIdx);
      }
    }
  });

  it("installs python3-z3 and libglib2.0-bin in package-linux and handles missing GLibUnix.signal_add in test-desktop-notify.py", () => {
    const releaseLinuxSteps = stepsOf(jobOf(workflow("release.yml"), "package-linux"));
    const installStep = releaseLinuxSteps.find((step) =>
      step.includes("Install Linux dependencies"),
    );
    expect(installStep, "package-linux must have Install Linux dependencies step").toBeDefined();
    const aptLine = (installStep ?? "")
      .split("\n")
      .find((line) => line.includes("apt-get install"));
    expect(aptLine, "package-linux must run apt-get install").toBeDefined();
    expect(aptLine).toMatch(/\bpython3-z3\b/);
    expect(aptLine).toMatch(/\blibglib2\.0-bin\b/);

    const notifyPy = readFileSync(join(ROOT, "scripts", "test-desktop-notify.py"), "utf8");
    expect(notifyPy).toContain('getattr(glib_unix, "signal_add", None)');
    expect(notifyPy).toMatch(/except\s*\([^)]*\bAttributeError\b[^)]*\)/);
    expect(notifyPy).toContain(
      "self.GLib.unix_signal_add(self.GLib.PRIORITY_DEFAULT, signum, handler)",
    );
  });

  it("extracts bounded per-version release notes (<= 120,000 chars) and wires release-notes.md into release.yml", () => {
    const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
    const beta4 = extractReleaseNotes({
      changelogText: changelog,
      tag: "v1.0.0-beta.4",
      repo: "bwiemz/astra-navi-desktop",
    });
    expect(beta4.matchedSection).toBe("1.0.0-beta.4");
    expect(beta4.truncated).toBe(false);
    expect(beta4.notes.length).toBeGreaterThan(200);
    expect(beta4.notes.length).toBeLessThan(MAX_RELEASE_NOTES_CHARS);
    expect(beta4.notes).toContain("## [1.0.0-beta.4]");
    expect(beta4.notes).not.toContain("## [1.0.0-beta.3]");
    expect(beta4.notes).toContain(
      "https://github.com/bwiemz/astra-navi-desktop/blob/v1.0.0-beta.4/CHANGELOG.md",
    );

    const beta3 = extractReleaseNotes({
      changelogText: changelog,
      tag: "v1.0.0-beta.3",
      repo: "bwiemz/astra-navi-desktop",
    });
    expect(beta3.matchedSection).toBe("1.0.0-beta.3");
    expect(beta3.truncated).toBe(false);
    expect(beta3.notes.length).toBeGreaterThan(200);
    expect(beta3.notes.length).toBeLessThan(MAX_RELEASE_NOTES_CHARS);
    expect(beta3.notes).toContain("## [1.0.0-beta.3]");
    expect(beta3.notes).not.toContain("## [1.0.0-beta.2]");
    expect(beta3.notes).toContain(
      "https://github.com/bwiemz/astra-navi-desktop/blob/v1.0.0-beta.3/CHANGELOG.md",
    );

    // Fallback when no exact tag section exists: selects latest non-Unreleased section.
    const fallback = extractReleaseNotes({
      changelogText: changelog,
      tag: "v9.9.9-nonexistent",
      repo: "bwiemz/astra-navi-desktop",
    });
    expect(fallback.matchedSection).toBe("1.0.0-beta.4");
    expect(fallback.notes.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);

    // Hard-cap oversized synthetic changelog (200,000 chars) to <= 120,000 chars.
    const hugeBody = `${"A".repeat(100)}\n`.repeat(2_000);
    const hugeChangelog = `# Changelog\n\n## [2.0.0] - 2026-12-31\n\n${hugeBody}\n## [1.0.0]\n\nOld.\n`;
    expect(hugeChangelog.length).toBeGreaterThan(200_000);
    const capped = extractReleaseNotes({
      changelogText: hugeChangelog,
      tag: "v2.0.0",
      repo: "bwiemz/astra-navi-desktop",
    });
    expect(capped.matchedSection).toBe("2.0.0");
    expect(capped.truncated).toBe(true);
    expect(capped.notes.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
    expect(capped.notes).toContain("truncated");
    expect(capped.notes).toContain("CHANGELOG.md");

    // CLI round-trip on both real CHANGELOG.md and synthetic oversized changelog.
    const tmp = mkdtempSync(join(tmpdir(), "astra-release-notes-"));
    try {
      const outPath = join(tmp, "release-notes.md");
      execFileSync(
        process.execPath,
        [
          join(ROOT, "scripts", "extract-release-notes.mjs"),
          "--tag",
          "v1.0.0-beta.4",
          "--changelog",
          join(ROOT, "CHANGELOG.md"),
          "--out",
          outPath,
        ],
        { cwd: ROOT, encoding: "utf8", timeout: 15_000 },
      );
      const written = readFileSync(outPath, "utf8");
      expect(written).toBe(beta4.notes);

      const hugePath = join(tmp, "HUGE_CHANGELOG.md");
      const hugeOut = join(tmp, "huge-notes.md");
      writeFileSync(hugePath, hugeChangelog, "utf8");
      execFileSync(
        process.execPath,
        [
          join(ROOT, "scripts", "extract-release-notes.mjs"),
          "--tag",
          "v2.0.0",
          "--changelog",
          hugePath,
          "--out",
          hugeOut,
        ],
        { cwd: ROOT, encoding: "utf8", timeout: 15_000 },
      );
      const writtenHuge = readFileSync(hugeOut, "utf8");
      expect(writtenHuge.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);
      expect(writtenHuge).toContain("## [2.0.0]");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    // Workflow source check: release.yml uses extract-release-notes and --notes-file release-notes.md
    const draftJob = jobOf(workflow("release.yml"), "draft-github-release");
    const createReleaseStep = stepsOf(draftJob).find((step) =>
      step.includes("Create Draft GitHub Release"),
    );
    expect(createReleaseStep, "draft-github-release must have Create Draft GitHub Release step").toBeDefined();
    expect(createReleaseStep).toContain("scripts/extract-release-notes.mjs");
    expect(createReleaseStep).toContain("--out release-notes.md");
    expect(createReleaseStep).toContain("--notes-file release-notes.md");
    expect(createReleaseStep).not.toContain("--notes-file CHANGELOG.md");
    expect(createReleaseStep).not.toContain("--out upload/");
    expectInOrder(createReleaseStep ?? "", [
      "scripts/extract-release-notes.mjs",
      'gh release create "${TAG}" upload/*',
      "--notes-file release-notes.md",
    ]);
  });
});

function workflow(name: string): string {
  return readFileSync(join(ROOT, ".github", "workflows", name), "utf8");
}

/** One job of a workflow, from its name to the next job's, comments above it left out. */
function jobOf(yml: string, name: string): string {
  const start = yml.indexOf(`\n  ${name}:\n`);
  expect(start, `no job ${name}`).toBeGreaterThan(0);
  const rest = yml.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

/** The steps of a job, each from its `- ` to the next. */
function stepsOf(job: string): string[] {
  return job.split(/\n {6}- /).slice(1);
}

function expectInOrder(text: string, parts: readonly string[]): void {
  let from = 0;
  for (const part of parts) {
    const at = text.indexOf(part, from);
    expect(
      at,
      `"${part}" is missing, or comes before what should precede it`,
    ).toBeGreaterThanOrEqual(0);
    from = at + part.length;
  }
}
