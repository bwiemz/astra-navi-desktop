import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  extractReleaseNotes,
  MAX_RELEASE_NOTES_CHARS,
  parseChangelogSections,
} from "../scripts/extract-release-notes.mjs";
import { buildEffectiveElectronBuilderConfig } from "../scripts/package-release.ts";
import { pythonImportsGate } from "./helpers/pythonDbus.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ROOT = resolve(import.meta.dirname, "..");
const PY_YAML = pythonImportsGate("python-yaml", "PyYAML (python3-yaml)", "import yaml");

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

  it("renews signed runtime-manifest.json on a weekly schedule in the manifest-renewal environment with strict key hygiene (workflow source)", () => {
    const renew = workflow("renew-runtime-manifest.yml");
    const job = jobOf(renew, "renew-runtime-manifest");
    const SECRET = "MANIFEST_TIMESTAMP_KEY_PEM";

    expect(renew).not.toContain("PLUGIN_RELEASE_KEY_PEM");
    expect(renew).toContain('cron: "0 6 * * 1"');
    expect(renew).toContain("workflow_dispatch:");
    expect(job).toContain("resolve-release-tags");
    expect(job).toContain("runtime-manifest.backup.json");
    expect(renew).toContain("notify-renewal-failure:");
    expect(renew).toContain("issues: write");
    expect(job).toMatch(/\n {4}environment: manifest-renewal\n/);
    expect(job).toContain("npm ci --ignore-scripts");
    expect(job).not.toMatch(/npm (?:ci|install)\s*\n/);
    // From day 150 the job stays green, so the warning has to be seen somewhere: on the run's
    // page and in an issue, opened by a job that holds no key.
    const verifyStep = stepsOf(job).find((step) => step.includes("verify-runtime-manifest"));
    expect(verifyStep).toContain("--warnings-file renew-work/root-age-warnings.txt");
    expect(verifyStep).toContain("GITHUB_STEP_SUMMARY");
    expect(verifyStep).toContain("GITHUB_OUTPUT");
    const ageJob = jobOf(renew, "notify-root-signature-age");
    expect(ageJob).toContain("needs.renew-runtime-manifest.outputs.root_age_warnings != ''");
    expect(ageJob).toContain("issues: write");
    expect(ageJob).toContain("GH_REPO: ${{ github.repository }}");
    expect(ageJob).not.toContain("environment:");
    expect(ageJob).not.toContain(SECRET);

    // The app looks for the exact asset name, and "file#label" in gh changes only the label.
    const releasing = readFileSync(join(ROOT, "docs", "RELEASING.md"), "utf8");
    const uploads = releasing.match(/^gh release upload .*$/gm) ?? [];
    expect(uploads).toContain("gh release upload <tag> runtime-manifest.json --clobber");
    for (const upload of uploads) expect(upload).not.toContain("#");
    expectInOrder(releasing, [
      "mv runtime-manifest.renewed.json runtime-manifest.json",
      "gh release upload <tag> runtime-manifest.json --clobber",
    ]);

    // Never interpolate workflow inputs directly inside shell run scripts.
    for (const line of job.split("\n")) {
      if (!line.trim().startsWith("INPUT_")) {
        expect(line, `unsafe inline inputs interpolation: ${line}`).not.toContain("${{ inputs.");
      }
    }

    const fromSecrets = job.split("\n").filter((line) => line.includes(`secrets.${SECRET}`));
    expect(fromSecrets.map((line) => line.trim())).toEqual([
      `${SECRET}: \${{ secrets.${SECRET} }}`,
    ]);
    const expanded = job
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => new RegExp(`\\$\\{?${SECRET}\\b`).test(line));
    expect(expanded).toEqual([
      `if [[ -z "\${${SECRET}}" ]]; then`,
      `printf '%s\\n' "\${${SECRET}}" > "\${TIMESTAMP_KEY_FILE}"`,
    ]);
    expect(job).not.toMatch(
      /set -[a-z]*x|xtrace|\b(?:cat|tee|base64|od|xxd)\b[^\n]*TIMESTAMP_KEY_FILE/,
    );
    for (const line of job.split("\n").filter((entry) => entry.includes("TIMESTAMP_KEY_FILE:"))) {
      expect(line.trim()).toBe("TIMESTAMP_KEY_FILE: ${{ runner.temp }}/manifest-timestamp-key.pem");
    }

    const steps = stepsOf(job);
    const stepWith = (needle: string): number => {
      const found = steps.findIndex((step) => step.includes(needle));
      expect(found, `no step with: ${needle}`).toBeGreaterThanOrEqual(0);
      return found;
    };
    const write = stepWith('> "${TIMESTAMP_KEY_FILE}"');
    const checkKey = stepWith("sign-release.ts check-timestamp-key --key-file");
    const renewStep = stepWith("--timestamp-key-file");
    const remove = stepWith('rm -f "${TIMESTAMP_KEY_FILE}"');
    const verify = stepWith("sign-release.ts verify-runtime-manifest");
    const upload = stepWith("gh release upload");

    expect(write).toBeLessThan(checkKey);
    expect(checkKey).toBeLessThan(renewStep);
    expect(renewStep).toBeLessThan(remove);
    expect(remove).toBeLessThan(verify);
    expect(verify).toBeLessThan(upload);
    expect(steps[remove]).toMatch(/\n\s+if: always\(\)\n/);
    for (const [index, step] of steps.entries()) {
      if (index !== remove) expect(step, step.slice(0, 80)).not.toMatch(/\n\s+if:/);
    }
    expect(steps[verify]).toContain("--manifest-only");
    expect(steps[verify]).toContain('--checksums "${TAG_DIR}/SHA256SUMS.txt"');
    expect(steps[upload]).toContain("--clobber");
  });

  it("pins deterministic browser-bridge Chromium ID, Firefox auto-update URL, and packages clean Firefox staging trees", async () => {
    const { buildFirefoxUpdatesManifest, computeChromiumExtensionIdFromKey } = await import(
      "../scripts/package-extension.ts"
    );
    const manifest = JSON.parse(readFileSync(join(ROOT, "browser-bridge", "manifest.json"), "utf8")) as {
      version: string;
      key: string;
      browser_specific_settings?: { gecko?: { id?: string; update_url?: string } };
    };
    expect(manifest.version).toBe("0.2.0");
    expect(manifest.browser_specific_settings?.gecko?.id).toBe("dom-bridge@astranavi.app");
    expect(manifest.browser_specific_settings?.gecko?.update_url).toBe(
      "https://github.com/bwiemz/astra-navi-desktop/releases/latest/download/firefox-updates.json",
    );
    const derivedId = computeChromiumExtensionIdFromKey(manifest.key);
    expect(derivedId).toMatch(/^[a-p]{32}$/);

    const nativeHost = JSON.parse(
      readFileSync(join(ROOT, "browser-bridge", "native-host.json"), "utf8"),
    ) as { allowed_origins: string[] };
    expect(nativeHost.allowed_origins).toEqual([`chrome-extension://${derivedId}/`]);

    const installHostSrc = readFileSync(join(ROOT, "browser-bridge", "install-host.mjs"), "utf8");
    expect(installHostSrc).not.toContain("astranavidombridgeplaceholderid");
    expect(installHostSrc).toContain(derivedId);

    const tmp = mkdtempSync(join(tmpdir(), "astra-ext-stage-"));
    try {
      const stageDir = join(tmp, "ff");
      execFileSync(process.execPath, [
        join(ROOT, "scripts", "package-extension.ts"),
        "--stage-firefox-dir",
        stageDir,
      ]);
      const stagedManifest = JSON.parse(readFileSync(join(stageDir, "manifest.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(stagedManifest["key"]).toBeUndefined();
      expect(stagedManifest["background"]).toEqual({ scripts: ["background.js"] });
      expect(
        (stagedManifest["browser_specific_settings"] as { gecko?: { update_url?: string } })?.gecko
          ?.update_url,
      ).toBe("https://github.com/bwiemz/astra-navi-desktop/releases/latest/download/firefox-updates.json");

      const fakeXpi = join(tmp, "astra-navi-browser-bridge-firefox-0.2.0.xpi");
      writeFileSync(fakeXpi, "signed-xpi-placeholder-bytes");
      const updatesOut = join(tmp, "firefox-updates.json");
      execFileSync(process.execPath, [
        join(ROOT, "scripts", "package-extension.ts"),
        "--write-firefox-updates",
        "--xpi",
        fakeXpi,
        "--tag",
        "v1.0.0-beta.7",
        "--out",
        updatesOut,
      ]);
      const updates = JSON.parse(readFileSync(updatesOut, "utf8")) as {
        addons: Record<
          string,
          { updates: Array<{ version: string; update_link: string; update_hash: string }> }
        >;
      };
      const entry = updates.addons["dom-bridge@astranavi.app"]?.updates[0];
      expect(entry?.version).toBe("0.2.0");
      expect(entry?.update_link).toBe(
        "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.0.0-beta.7/astra-navi-browser-bridge-firefox-0.2.0.xpi",
      );
      expect(entry?.update_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(() =>
        buildFirefoxUpdatesManifest({
          version: "0.2.0",
          xpiUrl: "https://evil.example/ext.xpi",
          xpiSha256: "a".repeat(64),
        }),
      ).toThrow(/non-GitHub/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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
    const beta5 = extractReleaseNotes({
      changelogText: changelog,
      tag: "v1.0.0-beta.5",
      repo: "bwiemz/astra-navi-desktop",
    });
    expect(beta5.matchedSection).toBe("1.0.0-beta.5");
    expect(beta5.truncated).toBe(false);
    expect(beta5.notes.length).toBeGreaterThan(200);
    expect(beta5.notes.length).toBeLessThan(MAX_RELEASE_NOTES_CHARS);
    expect(beta5.notes).toContain("## [1.0.0-beta.5]");
    expect(beta5.notes).not.toContain("## [1.0.0-beta.4]");
    expect(beta5.notes).toContain(
      "https://github.com/bwiemz/astra-navi-desktop/blob/v1.0.0-beta.5/CHANGELOG.md",
    );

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

    // A tag without its own section is an error: notes of another version would mislead.
    expect(() =>
      extractReleaseNotes({ changelogText: changelog, tag: "v9.9.9-nonexistent" }),
    ).toThrow(/no "## \[9\.9\.9-nonexistent\]" section.*\[Unreleased\]/);
    for (const empty of ["", "### Added\n\n### Fixed\n"]) {
      expect(() =>
        extractReleaseNotes({
          changelogText: `# Changelog\n\n## [2.0.0]\n\n${empty}\n## [1.0.0]\n\nOld.\n`,
          tag: "v2.0.0",
        }),
      ).toThrow(/an empty "## \[2\.0\.0\]" section/);
    }
    // Every version that has a section still gets its own notes, however short.
    for (const { label } of parseChangelogSections(changelog)) {
      if (label === "Unreleased") continue;
      expect(extractReleaseNotes({ changelogText: changelog, tag: `v${label}` }).matchedSection).toBe(label);
    }
    expect(
      extractReleaseNotes({ changelogText: "## [2.0.0]\n\nFixes.\n", tag: "V2.0.0" }).notes,
    ).toContain("Fixes.");
    // Without a tag, the latest released section is used.
    const latest = extractReleaseNotes({ changelogText: changelog });
    expect(latest.matchedSection).toBe("1.0.0-beta.7");
    expect(latest.notes.length).toBeLessThanOrEqual(MAX_RELEASE_NOTES_CHARS);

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
          "v1.0.0-beta.5",
          "--changelog",
          join(ROOT, "CHANGELOG.md"),
          "--out",
          outPath,
        ],
        { cwd: ROOT, encoding: "utf8", timeout: 15_000 },
      );
      const written = readFileSync(outPath, "utf8");
      expect(written).toBe(beta5.notes);

      // The release stops on a missing section, and no notes are written.
      const missingOut = join(tmp, "missing-notes.md");
      const missing = spawnSync(
        process.execPath,
        [
          join(ROOT, "scripts", "extract-release-notes.mjs"),
          "--tag",
          "v9.9.9",
          "--changelog",
          join(ROOT, "CHANGELOG.md"),
          "--out",
          missingOut,
        ],
        { cwd: ROOT, encoding: "utf8", timeout: 15_000 },
      );
      expect(missing.status).toBe(1);
      expect(missing.stderr).toContain("[9.9.9]");
      expect(existsSync(missingOut)).toBe(false);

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

    // The missing section is found before anything is built, for a version tag only.
    const firstJob = jobOf(workflow("release.yml"), "verify-plugins");
    const notesStep = stepsOf(firstJob).find((step) => step.includes("extract-release-notes.mjs"));
    expect(notesStep).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(notesStep).toContain('--tag "${GITHUB_REF_NAME}"');
    for (const job of ["package-linux", "package-windows", "package-macos"]) {
      expect(jobOf(workflow("release.yml"), job)).toMatch(/needs: \[[^\]]*verify-plugins/);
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

  it(
    "validates electron-builder.yml (raw and effective configs) strictly against electron-builder@26.18.0 scheme.json",
    () => {
      const rawYaml = readFileSync(join(ROOT, "electron-builder.yml"), "utf8");
      const strippedAzureYaml = buildEffectiveElectronBuilderConfig(rawYaml, {
        stripAzureSignOptions: true,
        disableMacNotarize: false,
      });
      const unsignedMacYaml = buildEffectiveElectronBuilderConfig(rawYaml, {
        stripAzureSignOptions: true,
        disableMacNotarize: true,
      });

      const variants = [
        ["electron-builder.yml", rawYaml],
        ["effective(stripAzureSignOptions)", strippedAzureYaml],
        ["effective(stripAzureSignOptions+disableMacNotarize)", unsignedMacYaml],
      ] as const;

      const parsedByLabel = new Map<string, Record<string, unknown>>();
      for (const [label, yamlText] of variants) {
        const parsed = parseSimpleYamlObject(yamlText);
        parsedByLabel.set(label, parsed);

        if (PY_YAML.run) {
          PY_YAML.require();
          const pyOut = execFileSync(
            "python3",
            ["-c", "import json, sys, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))"],
            { input: yamlText, encoding: "utf8", timeout: 15_000 },
          );
          expect(parsed, `${label} parser must match PyYAML`).toEqual(JSON.parse(pyOut));
        }

        const zodRes = ELECTRON_BUILDER_26_SCHEMA.safeParse(parsed);
        expect(
          zodRes.success,
          `${label} failed electron-builder@26.18.0 schema: ${
            zodRes.success ? "" : JSON.stringify(zodRes.error.issues, null, 2)
          }`,
        ).toBe(true);

        validateAgainstInstalledAppBuilderSchema(parsed, label);
      }

      // Regression guard for v1.0.0-beta.4 release.yml Run 50204844089:
      // signingHashAlgorithms must live under win.signtoolOptions, never top-level win.
      const rawParsed = parsedByLabel.get("electron-builder.yml") as {
        win?: Record<string, unknown>;
      };
      expect(rawParsed.win).toBeDefined();
      expect(rawParsed.win?.["signingHashAlgorithms"]).toBeUndefined();
      expect(rawParsed.win?.["signtoolOptions"]).toEqual({
        signingHashAlgorithms: ["sha256"],
      });
      expect(rawParsed.win?.["azureSignOptions"]).toBeDefined();

      const strippedParsed = parsedByLabel.get("effective(stripAzureSignOptions)") as {
        win?: Record<string, unknown>;
      };
      expect(strippedParsed.win?.["azureSignOptions"]).toBeUndefined();
      expect(strippedParsed.win?.["signtoolOptions"]).toEqual({
        signingHashAlgorithms: ["sha256"],
      });

      // Negative non-tautological assertions: invalid / misplaced keys must fail closed.
      const brokenTopLevelWinHash = structuredClone(rawParsed) as {
        win: Record<string, unknown>;
      };
      brokenTopLevelWinHash.win["signingHashAlgorithms"] = ["sha256"];
      expect(ELECTRON_BUILDER_26_SCHEMA.safeParse(brokenTopLevelWinHash).success).toBe(false);

      const brokenInvalidAlg = structuredClone(rawParsed) as {
        win: { signtoolOptions: { signingHashAlgorithms: string[] } };
      };
      brokenInvalidAlg.win.signtoolOptions.signingHashAlgorithms = ["md5"];
      expect(ELECTRON_BUILDER_26_SCHEMA.safeParse(brokenInvalidAlg).success).toBe(false);

      const brokenAzureMissingRequired = structuredClone(rawParsed) as {
        win: { azureSignOptions: Record<string, unknown> };
      };
      delete brokenAzureMissingRequired.win.azureSignOptions["publisherName"];
      expect(ELECTRON_BUILDER_26_SCHEMA.safeParse(brokenAzureMissingRequired).success).toBe(false);

      for (const section of ["win", "mac", "linux", "appx", "nsis"] as const) {
        const mutated = structuredClone(rawParsed) as Record<string, Record<string, unknown>>;
        const targetSection = mutated[section];
        if (!targetSection) throw new Error(`Expected section ${section}`);
        targetSection["nonExistentInvalidOption"] = true;
        expect(
          ELECTRON_BUILDER_26_SCHEMA.safeParse(mutated).success,
          `unknown key under ${section} must fail schema validation`,
        ).toBe(false);
      }

      const mutatedRoot = { ...structuredClone(rawParsed), unknownTopLevelOption: true };
      expect(ELECTRON_BUILDER_26_SCHEMA.safeParse(mutatedRoot).success).toBe(false);
    },
    testLimit(20_000),
  );
});

/** Mirrors `app-builder-lib@26.18.0/scheme.json` (`additionalProperties: false` on every object). */
function optionalKeysSchema(keys: readonly string[]): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const key of keys) {
    shape[key] = z.unknown().optional();
  }
  return shape;
}

const ARCH_ENUM = z.enum(["arm64", "armv7l", "ia32", "universal", "x64"]);

const FILE_SET_SCHEMA = z.strictObject({
  from: z.string().optional(),
  to: z.string().optional(),
  filter: z.union([z.string(), z.array(z.string())]).optional(),
});

const TARGET_CONFIG_SCHEMA = z.strictObject({
  target: z.string(),
  arch: z.union([ARCH_ENUM, z.array(ARCH_ENUM)]).optional(),
});

const TARGET_LIST_SCHEMA = z.union([
  z.string(),
  TARGET_CONFIG_SCHEMA,
  z.array(z.union([z.string(), TARGET_CONFIG_SCHEMA])),
  z.null(),
]);

const LINUX_DESKTOP_FILE_SCHEMA = z.strictObject({
  entry: z.record(z.string(), z.unknown()).nullable().optional(),
  desktopActions: z.record(z.string(), z.unknown()).nullable().optional(),
});

const METADATA_DIRECTORIES_SCHEMA = z.strictObject({
  app: z.string().nullable().optional(),
  buildResources: z.string().nullable().optional(),
  output: z.string().nullable().optional(),
});

const WINDOWS_SIGNTOOL_OPTIONS_SCHEMA = z.strictObject({
  additionalCertificateFile: z.string().nullable().optional(),
  certificateFile: z.string().nullable().optional(),
  certificatePassword: z.string().nullable().optional(),
  certificateSha1: z.string().nullable().optional(),
  certificateSubjectName: z.string().nullable().optional(),
  publisherName: z.union([z.string(), z.array(z.string()), z.null()]).optional(),
  rfc3161TimeStampServer: z.string().nullable().optional(),
  sign: z.string().nullable().optional(),
  signingHashAlgorithms: z.array(z.enum(["sha1", "sha256"])).nullable().optional(),
  timeStampServer: z.string().nullable().optional(),
});

const WINDOWS_AZURE_SIGN_OPTIONS_SCHEMA = z
  .object({
    certificateProfileName: z.string(),
    codeSigningAccountName: z.string(),
    endpoint: z.string(),
    publisherName: z.string(),
    fileDigest: z.string().optional(),
    timestampDigest: z.string().optional(),
    timestampRfc3161: z.string().optional(),
  })
  .catchall(z.string().nullable());

const WINDOWS_CONFIG_SCHEMA = z.strictObject({
  ...optionalKeysSchema([
    "appId",
    "artifactName",
    "asar",
    "asarUnpack",
    "compression",
    "cscKeyPassword",
    "cscLink",
    "defaultArch",
    "detectUpdateChannel",
    "disableDefaultIgnoredFiles",
    "electronLanguages",
    "electronUpdaterCompatibility",
    "executableName",
    "extraFiles",
    "extraResources",
    "fileAssociations",
    "files",
    "forceCodeSigning",
    "generateUpdatesFilesForAllChannels",
    "icon",
    "legalTrademarks",
    "protocols",
    "publish",
    "releaseInfo",
    "requestedExecutionLevel",
    "signAndEditExecutable",
    "signExecutable",
    "signExts",
    "verifyUpdateCodeSignature",
  ]),
  target: TARGET_LIST_SCHEMA.optional(),
  signAndEditExecutable: z.boolean().optional(),
  verifyUpdateCodeSignature: z.boolean().optional(),
  signtoolOptions: WINDOWS_SIGNTOOL_OPTIONS_SCHEMA.nullable().optional(),
  azureSignOptions: WINDOWS_AZURE_SIGN_OPTIONS_SCHEMA.nullable().optional(),
});

const LINUX_CONFIG_SCHEMA = z.strictObject({
  ...optionalKeysSchema([
    "appId",
    "artifactName",
    "asar",
    "asarUnpack",
    "category",
    "compression",
    "cscKeyPassword",
    "cscLink",
    "defaultArch",
    "description",
    "detectUpdateChannel",
    "disableDefaultIgnoredFiles",
    "electronLanguages",
    "electronUpdaterCompatibility",
    "executableArgs",
    "executableName",
    "extraFiles",
    "extraResources",
    "fileAssociations",
    "files",
    "forceCodeSigning",
    "generateUpdatesFilesForAllChannels",
    "icon",
    "maintainer",
    "mimeTypes",
    "packageCategory",
    "protocols",
    "publish",
    "releaseInfo",
    "syncDesktopName",
    "synopsis",
    "vendor",
  ]),
  target: TARGET_LIST_SCHEMA.optional(),
  desktop: LINUX_DESKTOP_FILE_SCHEMA.nullable().optional(),
});

const APPX_OPTIONS_SCHEMA = z.strictObject({
  ...optionalKeysSchema([
    "addAutoLaunchExtension",
    "applicationId",
    "artifactName",
    "backgroundColor",
    "capabilities",
    "customExtensionsPath",
    "customManifestPath",
    "displayName",
    "electronUpdaterAware",
    "identityName",
    "languages",
    "makeappxArgs",
    "maxVersionTested",
    "minVersion",
    "publish",
    "publisher",
    "publisherDisplayName",
    "setBuildNumber",
    "showNameOnTiles",
  ]),
});

const NSIS_OPTIONS_SCHEMA = z.strictObject({
  ...optionalKeysSchema([
    "allowElevation",
    "allowToChangeInstallationDirectory",
    "artifactName",
    "buildUniversalInstaller",
    "createDesktopShortcut",
    "createStartMenuShortcut",
    "customNsisBinary",
    "customNsisResources",
    "deleteAppDataOnUninstall",
    "differentialPackage",
    "displayLanguageSelector",
    "guid",
    "include",
    "installerHeader",
    "installerHeaderIcon",
    "installerIcon",
    "installerLanguages",
    "installerSidebar",
    "language",
    "license",
    "menuCategory",
    "multiLanguageInstaller",
    "oneClick",
    "packElevateHelper",
    "perMachine",
    "preCompressedFileExtensions",
    "publish",
    "removeDefaultUninstallWelcomePage",
    "runAfterFinish",
    "script",
    "selectPerMachineByDefault",
    "shortcutName",
    "unicode",
    "uninstallDisplayName",
    "uninstallUrlHelp",
    "uninstallUrlInfoAbout",
    "uninstallUrlReadme",
    "uninstallUrlUpdateInfo",
    "uninstallerIcon",
    "uninstallerSidebar",
    "useZip",
    "warningsAsErrors",
  ]),
});

const MAC_CONFIG_SCHEMA = z.strictObject({
  ...optionalKeysSchema([
    "additionalArguments",
    "appId",
    "artifactName",
    "asar",
    "asarUnpack",
    "binaries",
    "bundleShortVersion",
    "bundleVersion",
    "category",
    "compression",
    "cscInstallerKeyPassword",
    "cscInstallerLink",
    "cscKeyPassword",
    "cscLink",
    "darkModeSupport",
    "defaultArch",
    "detectUpdateChannel",
    "disableDefaultIgnoredFiles",
    "electronLanguages",
    "electronUpdaterCompatibility",
    "entitlements",
    "entitlementsInherit",
    "entitlementsLoginHelper",
    "executableName",
    "extendInfo",
    "extraDistFiles",
    "extraFiles",
    "extraResources",
    "fileAssociations",
    "files",
    "forceCodeSigning",
    "gatekeeperAssess",
    "generateUpdatesFilesForAllChannels",
    "hardenedRuntime",
    "helperBundleId",
    "helperEHBundleId",
    "helperGPUBundleId",
    "helperNPBundleId",
    "helperPluginBundleId",
    "helperRendererBundleId",
    "icon",
    "identity",
    "mergeASARs",
    "minimumSystemVersion",
    "notarize",
    "preAutoEntitlements",
    "protocols",
    "provisioningProfile",
    "publish",
    "releaseInfo",
    "requirements",
    "sign",
    "signIgnore",
    "singleArchFiles",
    "strictVerify",
    "timestamp",
    "type",
    "x64ArchFiles",
  ]),
  target: TARGET_LIST_SCHEMA.optional(),
});

const ELECTRON_BUILDER_26_SCHEMA = z.strictObject({
  ...optionalKeysSchema([
    "afterAllArtifactBuild",
    "afterExtract",
    "afterPack",
    "afterSign",
    "allowMissingDependencies",
    "apk",
    "appId",
    "appImage",
    "appxManifestCreated",
    "artifactBuildCompleted",
    "artifactBuildStarted",
    "artifactName",
    "asar",
    "asarUnpack",
    "beforeBuild",
    "beforePack",
    "buildDependenciesFromSource",
    "buildNumber",
    "buildVersion",
    "compression",
    "concurrency",
    "copyright",
    "cscKeyPassword",
    "cscLink",
    "deb",
    "defaultArch",
    "detectUpdateChannel",
    "disableAsarIntegrity",
    "disableDefaultIgnoredFiles",
    "disableSanityCheckAsar",
    "dmg",
    "downloadAlternateFFmpeg",
    "electronBranding",
    "electronCompile",
    "electronDist",
    "electronDownload",
    "electronFuses",
    "electronLanguages",
    "electronUpdaterCompatibility",
    "electronVersion",
    "executableName",
    "extends",
    "extraFiles",
    "extraMetadata",
    "fileAssociations",
    "flatpak",
    "forceCodeSigning",
    "framework",
    "freebsd",
    "generateUpdatesFilesForAllChannels",
    "icon",
    "includePdb",
    "launchUiVersion",
    "mas",
    "masDev",
    "msi",
    "msiProjectCreated",
    "msiWrapped",
    "nativeRebuilder",
    "nodeGypRebuild",
    "nodeVersion",
    "npmArgs",
    "npmRebuild",
    "nsisWeb",
    "onNodeModuleFile",
    "p5p",
    "pacman",
    "pkg",
    "portable",
    "productName",
    "protocols",
    "publish",
    "releaseInfo",
    "removePackageKeywords",
    "removePackageScripts",
    "rpm",
    "snap",
    "snapcraft",
    "squirrelWindows",
    "target",
    "toolsets",
    "$schema",
  ]),
  directories: METADATA_DIRECTORIES_SCHEMA.nullable().optional(),
  files: z.union([z.string(), FILE_SET_SCHEMA, z.array(z.union([z.string(), FILE_SET_SCHEMA]))]).nullable().optional(),
  extraResources: z
    .union([z.string(), FILE_SET_SCHEMA, z.array(z.union([z.string(), FILE_SET_SCHEMA]))])
    .nullable()
    .optional(),
  linux: LINUX_CONFIG_SCHEMA.nullable().optional(),
  win: WINDOWS_CONFIG_SCHEMA.nullable().optional(),
  appx: APPX_OPTIONS_SCHEMA.nullable().optional(),
  nsis: NSIS_OPTIONS_SCHEMA.nullable().optional(),
  mac: MAC_CONFIG_SCHEMA.nullable().optional(),
});

/** If `node_modules/app-builder-lib/scheme.json` is installed locally, also validate directly with it. */
function validateAgainstInstalledAppBuilderSchema(
  config: Record<string, unknown>,
  label: string,
): void {
  const schemePath = join(ROOT, "node_modules", "app-builder-lib", "scheme.json");
  if (!existsSync(schemePath)) return;
  const req = createRequire(import.meta.url);
  const schema = JSON.parse(readFileSync(schemePath, "utf8")) as Record<string, unknown>;
  const validatorPath = join(
    ROOT,
    "node_modules",
    "app-builder-lib",
    "out",
    "util",
    "config",
    "schemaValidator.js",
  );
  if (existsSync(validatorPath)) {
    const mod = req(validatorPath) as {
      validateSchema: (s: Record<string, unknown>, d: unknown, c?: { name?: string }) => void;
    };
    mod.validateSchema(schema, config, { name: label });
    return;
  }
  const AjvCtor = req("ajv") as new (opts: Record<string, unknown>) => {
    compile: (s: Record<string, unknown>) => { (d: unknown): boolean; errors?: unknown[] };
  };
  const ajv = new AjvCtor({ allErrors: true, verbose: true, coerceTypes: true, strict: false });
  const validate = ajv.compile(schema);
  expect(
    validate(config),
    `${label} failed app-builder-lib/scheme.json Ajv validation: ${JSON.stringify(validate.errors)}`,
  ).toBe(true);
}

/** Deterministic zero-dependency parser for the block-YAML subset used by `electron-builder.yml`. */
function parseSimpleYamlObject(text: string): Record<string, unknown> {
  interface YamlLine {
    indent: number;
    content: string;
  }

  const lines: YamlLine[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const stripped = stripYamlComment(rawLine);
    if (stripped.trim().length === 0) continue;
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ indent, content: stripped.trim() });
  }

  let idx = 0;

  function parseBlock(minIndent: number): unknown {
    if (idx >= lines.length) return null;
    const first = lines[idx];
    if (!first || first.indent < minIndent) return null;
    return first.content.startsWith("- ") || first.content === "-"
      ? parseSeq(first.indent)
      : parseMap(first.indent);
  }

  function parseSeq(seqIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (idx < lines.length) {
      const line = lines[idx];
      if (!line || line.indent !== seqIndent) break;
      if (!line.content.startsWith("- ") && line.content !== "-") break;
      const rest = line.content === "-" ? "" : line.content.slice(2).trim();
      idx += 1;

      if (rest.length === 0) {
        arr.push(parseBlock(seqIndent + 1));
        continue;
      }

      const inlinePair = splitYamlKeyValue(rest);
      if (inlinePair) {
        const item: Record<string, unknown> = {};
        const itemIndent = seqIndent + 2;
        if (inlinePair.value.length > 0) {
          item[inlinePair.key] = parseYamlScalar(inlinePair.value);
        } else {
          item[inlinePair.key] = parseBlock(itemIndent + 1);
        }
        while (idx < lines.length) {
          const next = lines[idx];
          if (!next || next.indent < itemIndent) break;
          if (next.indent === itemIndent) {
            const pair = splitYamlKeyValue(next.content);
            if (!pair) break;
            idx += 1;
            item[pair.key] =
              pair.value.length > 0 ? parseYamlScalar(pair.value) : parseBlock(itemIndent + 1);
          } else {
            break;
          }
        }
        arr.push(item);
      } else {
        arr.push(parseYamlScalar(rest));
      }
    }
    return arr;
  }

  function parseMap(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (idx < lines.length) {
      const line = lines[idx];
      if (!line || line.indent !== mapIndent) break;
      if (line.content.startsWith("- ") || line.content === "-") break;
      const pair = splitYamlKeyValue(line.content);
      if (!pair) {
        throw new Error(`Invalid YAML mapping line: ${line.content}`);
      }
      idx += 1;
      obj[pair.key] =
        pair.value.length > 0 ? parseYamlScalar(pair.value) : parseBlock(mapIndent + 1);
    }
    return obj;
  }

  const parsed = parseBlock(0);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Expected top-level YAML mapping in electron-builder.yml");
  }
  return parsed as Record<string, unknown>;
}

function stripYamlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (ch === "'" && line[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1] ?? ""))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function splitYamlKeyValue(content: string): { key: string; value: string } | null {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'" && content[i + 1] === "'") i += 1;
      else if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ":" && (i + 1 === content.length || /\s/.test(content[i + 1] ?? ""))) {
      const rawKey = content.slice(0, i).trim();
      const key =
        rawKey.startsWith('"') && rawKey.endsWith('"')
          ? (JSON.parse(rawKey) as string)
          : rawKey.startsWith("'") && rawKey.endsWith("'")
            ? rawKey.slice(1, -1).replace(/''/g, "'")
            : rawKey;
      return { key, value: content.slice(i + 1).trim() };
    }
  }
  return null;
}

function parseYamlScalar(raw: string): unknown {
  if (raw.startsWith('"') && raw.endsWith('"')) return JSON.parse(raw) as string;
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const inner = raw.slice(1, -1).trim();
    if (inner.length === 0) return [];
    const items: unknown[] = [];
    let current = "";
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote === '"') {
        current += ch;
        if (ch === "\\" && i + 1 < inner.length) {
          i += 1;
          current += inner[i];
        } else if (ch === '"') {
          quote = null;
        }
      } else if (quote === "'") {
        current += ch;
        if (ch === "'" && inner[i + 1] === "'") {
          i += 1;
          current += inner[i];
        } else if (ch === "'") {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
      } else if (ch === ",") {
        items.push(parseYamlScalar(current.trim()));
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim().length > 0) items.push(parseYamlScalar(current.trim()));
    return items;
  }
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw === "null" || raw === "~") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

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
