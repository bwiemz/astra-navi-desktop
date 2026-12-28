# Releasing: the release key and what it signs

This is for the person who cuts a release. It covers one key, what is signed with it, how
CI uses it, and what to do when it has to change.

## What the release key signs

One Ed25519 key signs two things:

1. **The seven bundled plugins.** Each `plugins/<name>/manifest.sig` is the key's signature
   of that plugin's `manifest.json`, and the manifest holds the SHA-256 of the built
   `index.mjs`. The app loads a bundled plugin only if the signature verifies against the
   public key pinned in `src/core/pluginSigning.ts`
   (`BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM`) and the file matches the hash.
2. **The checksum list of a release.** `SHA256SUMS.txt` on a GitHub release names every
   file of the release with its SHA-256. `SHA256SUMS.txt.sig` beside it is the key's
   signature of the line `astra-navi release checksums v1`, a newline, and then the bytes
   of `SHA256SUMS.txt`, as base64. The line in front keeps a plugin signature and a
   checksum signature from ever standing in for each other.

It signs nothing else. See [What a release does not sign](#what-a-release-does-not-sign).

## The key

- **Kind:** Ed25519, stored as an unencrypted PKCS#8 PEM file
  (`-----BEGIN PRIVATE KEY-----`).
- **How one is made:**

  ```bash
  umask 077
  openssl genpkey -algorithm ed25519 -out plugin-release-key.pem
  openssl pkey -in plugin-release-key.pem -pubout
  ```

  The second command prints the public half, which is what gets pinned in the repository.

- **Where it lives:** outside the repository, in a file only you can read (`chmod 600`).
  `.gitignore` leaves out `*.pem` and `*.key`, so a key copied into a checkout by mistake
  is not picked up by `git add`, and the signing scripts refuse a key file that other users
  of the machine can read.
- **Which key is the current one:** the public key in `src/core/pluginSigning.ts`. Its
  SHA-256 fingerprint (of the DER form) is
  `e917faf30deda5c74dd6b837f3a3f153692451b214d9cb3617e436902d674bc0`. Print it yourself:

  ```bash
  node scripts/sign-release.ts check-key --key-file /path/to/plugin-release-key.pem
  ```

  That command fails, and names both fingerprints, when the file is not the pinned key.

The key in place before this one was never kept, which is why every plugin had to be signed
again with a new one. Do not let that happen twice: see the next section.

## Back it up

Until a second copy exists, that file is the only copy. If it is lost,
no plugin can be changed and no checksum list can be signed without rotating the key, and a
rotated key means every installed copy of the app refuses the newly signed plugins until it
is updated.

Keep one more copy: **encrypted, offline, on separate media** (a USB stick or a printed
copy in a safe place, not a cloud drive and not another folder on the same disk).

```bash
# Make an encrypted copy. It asks for a passphrase; keep that somewhere other than the stick.
openssl pkcs8 -topk8 -v2 aes-256-cbc -in plugin-release-key.pem -out plugin-release-key.encrypted.pem

# Get the key back from the copy.
umask 077
openssl pkcs8 -in plugin-release-key.encrypted.pem -out plugin-release-key.pem
node scripts/sign-release.ts check-key --key-file plugin-release-key.pem
```

Test the restore once, on the day the copy is made. The GitHub secret described below is not
a backup: a secret can be replaced but never read back.

## What CI does

**On every pull request and every push to `main`** (`.github/workflows/ci.yml`, job
`verify-plugins`). No secret is involved; the check is against the pinned public key.

- `node scripts/build-plugins.ts --check` fails if a plugin's source was changed and its
  `index.mjs` and manifest hash were not rebuilt.
- `npm run verify:plugins` fails if any `index.mjs`, `manifest.json` or `manifest.sig` under
  `plugins/` does not verify against the pinned key.

So a change to anything under `plugins/` goes red until the plugins are rebuilt and signed
with the release key (see [Signing on your own machine](#signing-on-your-own-machine)).

**On a release** (`.github/workflows/release.yml`):

- Job `verify-plugins` runs the same two checks. Every packaging job waits for it, so no
  installer is built around a plugin that does not verify. For a `v*` tag it first stops the
  release when `CHANGELOG.md` has no section, or an empty one, for that version: rename
  `## [Unreleased]` to `## [<version>] - <date>` before tagging.
- Job `draft-github-release` runs for a `v*` tag only, in the `release` environment. It is
  the only job that is given the key. In order, it:
  1. stops if the secret `PLUGIN_RELEASE_KEY_PEM` is empty;
  2. writes the key to one file under `runner.temp`, mode 600;
  3. stops unless the key's public half is the pinned one (`sign-release.ts check-key`);
  4. signs the plugins and stops if that changed or added any file under `plugins/` (it
     asks `git status`). An Ed25519 signature of the same manifest is always the same
     bytes, so this proves the signatures in the tag were made by this key;
  5. signs `SHA256SUMS.txt`, writing `SHA256SUMS.txt.sig`;
  6. deletes the key file, in a step that runs whatever happened before it;
  7. checks the list, the signature and every file once more, without the key;
  8. creates the draft release with the files, the list and the signature.

  A failure in any step skips everything after it except the delete, so nothing is
  published. The key is never printed and never passed on a command line.

The release workflow has not run yet. What is written above is checked on the workflow's
source and by running the signing and verifying scripts with a throwaway key
(`tests/releaseScripts.test.ts`, `tests/releaseSigning.test.ts`), not by a real release.

## Setting it up on GitHub, once

None of this exists until the owner does it. Until then a tag build stops at step 1 above,
and nothing is published.

1. **Settings → Environments → New environment**, named exactly `release`.
2. Protect it:
   - **Deployment branches and tags:** selected tags only, with the rule `v*`. Without this
     rule a workflow on any branch that names the environment could ask for the key.
   - **Required reviewers:** the owner. Every use of the key then waits for a click.
3. In that environment, **Add environment secret**: name `PLUGIN_RELEASE_KEY_PEM`, value the
   whole contents of the private key file, from `-----BEGIN PRIVATE KEY-----` to
   `-----END PRIVATE KEY-----`, line breaks included.

   Add it as an _environment_ secret, not a repository secret. A repository secret can be
   read by every job of every workflow in the repository; an environment secret only by a
   job that names the environment and passes its rules.

4. Also worth doing under **Settings → Rules**: protect tags matching `v*` so only the owner
   can create them.

To put the secret in from a terminal instead (it reads the file; nothing is echoed):

```bash
gh secret set PLUGIN_RELEASE_KEY_PEM --env release < /path/to/plugin-release-key.pem
```

## Renewing the signed update manifest (`runtime-manifest.json` — TUF two-key split)

`runtime-manifest.json` enforces a strict `<= 30 days` validity window (`expiresAt - issuedAt`).
To keep renewal **100% unattended** without ever exposing `PLUGIN_RELEASE_KEY_PEM` to `main`,
manifest renewal uses a **TUF two-key split**:

- **Root / Release key (`PLUGIN_RELEASE_KEY_PEM`):** stays strictly in the `v*`-tag-only `release`
  environment. Signs the immutable base manifest (`appVersion`, `tag`, `releaseUrl`, `artifacts`,
  SHA-256 digests), `SHA256SUMS.txt`, and plugins.
- **Online timestamp key (`MANIFEST_TIMESTAMP_KEY_PEM`):** lives in the `main`-only, unattended
  `manifest-renewal` environment (`BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM`, SHA-256
  `15c91518474fe103663adfd57a0abfe7a83879f1785c787bc255838d1136c135`). It can **only** sign a
  domain-separated `timestampAttestation` (`manifestSha256`, `sequenceNumber`, `issuedAt`,
  `expiresAt`) over an already root-signed manifest — it can never alter artifacts, URLs, or plugins,
  cannot lower the separate sealed root-manifest `rootSequenceNumber` floor, and cannot extend any
  root-signed manifest older than 180 days (`MAX_ROOT_MANIFEST_AGE_DAYS`).

`.github/workflows/renew-runtime-manifest.yml` runs weekly (`cron: "0 6 * * 1"`, every Monday at
06:00 UTC) or on manual dispatch, without re-downloading installer binaries. It renews both the
latest published stable release and any newer published pre-release/beta (`resolve-release-tags`),
keeps a backup before uploading (restoring it if `--clobber` is interrupted), and opens an alert
issue if a run fails or, from day 150, when a root signature nears its 180-day cap.

- **Rotating the timestamp key without breaking older installs (two-release overlap):**
  1. Generate a new Ed25519 timestamp keypair and **add** the new public key alongside the existing
     key in `DEFAULT_TRUSTED_TIMESTAMP_PUBLIC_KEYS_PEM` in `src/core/signedRuntimeManifest.ts`
     (keep the previous key trusted during the overlap), then ship a release first.
  2. Once users have had an opportunity to update to a build that trusts both keys, update
     `BUNDLED_MANIFEST_TIMESTAMP_PUBLIC_KEY_PEM` (and the fingerprint above) and switch
     `MANIFEST_TIMESTAMP_KEY_PEM` in the `manifest-renewal` environment. Older installs that only
     trust the previous timestamp key still accept unexpired root-signed manifests during their
     30-day base window when encountering an unknown rotated timestamp `keyId`.
  3. Remove the retired timestamp public key from `DEFAULT_TRUSTED_TIMESTAMP_PUBLIC_KEYS_PEM` in a
     subsequent release after the overlap window.
- To countersign manually from downloaded `runtime-manifest.json`, `SHA256SUMS.txt`, and
  `SHA256SUMS.txt.sig`:

```bash
node scripts/sign-release.ts renew-runtime-manifest \
  --timestamp-key-file /path/to/manifest-timestamp-key.pem \
  --manifest runtime-manifest.json \
  --checksums SHA256SUMS.txt \
  --out runtime-manifest.renewed.json \
  --lifetime-days 30
```

- **180-day root-manifest renewal cap (warning from day 150):**
  Online timestamp renewals cannot extend a root-signed base manifest past **180 days**
  (`MAX_ROOT_MANIFEST_AGE_DAYS = 180`). Starting on **day 150** (`ROOT_MANIFEST_RENEWAL_WARNING_DAYS`),
  the weekly renewal run stays green but shows a warning and opens (or comments on) the issue
  _Update signature is close to its 180-day limit_, and **Check for Updates** in Settings tells
  people the date after which this app version can no longer check for updates. Before day 180,
  either publish a new tagged release (which signs a fresh base manifest with `PLUGIN_RELEASE_KEY_PEM`)
  or re-sign the current release's base manifest locally with your offline root release key and
  upload it. The app looks for the exact name `runtime-manifest.json`, so rename the new file before
  the upload (`file#label` in `gh release upload` changes only the label, not the name):

```bash
gh release download <tag> -p runtime-manifest.json -p SHA256SUMS.txt -p SHA256SUMS.txt.sig
node scripts/sign-release.ts renew-runtime-manifest \
  --key-file /path/to/plugin-release-key.pem \
  --manifest runtime-manifest.json \
  --checksums SHA256SUMS.txt \
  --out runtime-manifest.renewed.json \
  --lifetime-days 30
node scripts/sign-release.ts verify-runtime-manifest \
  --file runtime-manifest.renewed.json \
  --manifest-only \
  --checksums SHA256SUMS.txt
mv runtime-manifest.renewed.json runtime-manifest.json
gh release upload <tag> runtime-manifest.json --clobber
```

- To enable automated AMO unlisted Firefox `.xpi` signing and self-hosted `firefox-updates.json`
  generation in `.github/workflows/release.yml`, set `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` as
  repository secrets (issued from Mozilla Add-ons Developer Hub).

## Signing on your own machine

After changing anything under `plugins/`:

```bash
npm run build:plugins                                              # rebuild index.mjs, update the hash in each manifest
node scripts/sign-plugins.ts --key-file /path/to/plugin-release-key.pem
npm run verify:plugins                                             # all seven must verify
```

Commit the changed `index.mjs`, `manifest.json` and `manifest.sig` files together.
`sign-plugins.ts` checks the key against the pinned public key before it writes anything, so
the wrong key file cannot overwrite a good signature. The key can also be given in the
environment variable `ASTRA_PLUGIN_SIGNING_KEY_PEM`; a file is better, since a variable is
visible to every program the shell starts.

To sign a checksum list by hand (the release workflow normally does this):

```bash
node scripts/sign-release.ts sign-checksums --key-file /path/to/plugin-release-key.pem --file upload/SHA256SUMS.txt
```

## Checking a download

Anyone can do this; it needs no key but the public one. With the release's files,
`SHA256SUMS.txt` and `SHA256SUMS.txt.sig` in one folder and a checkout of the repository:

```bash
node scripts/sign-release.ts verify-checksums --file /path/to/downloads/SHA256SUMS.txt
```

It checks the signature against the pinned key, then every file the list names. A file that
is named and missing counts as a failure, so to check one file, use the tools below.

Without the repository, with OpenSSL 3 and the public key saved as `release-public-key.pem`:

```bash
printf 'astra-navi release checksums v1\n' | cat - SHA256SUMS.txt > signed-message.bin
base64 -d SHA256SUMS.txt.sig > signature.bin
openssl pkeyutl -verify -pubin -inkey release-public-key.pem -rawin -in signed-message.bin -sigfile signature.bin
sha256sum -c --ignore-missing SHA256SUMS.txt
```

The signature says the list is the one the release key signed. It says nothing about a file
the list does not name.

## Rotating the key

Do this when the key is lost, or may have been seen by anyone else.

1. Make a new key (see [The key](#the-key)) and back it up before anything else.
2. **Change the pinned value:** replace `BUNDLED_PLUGIN_RELEASE_PUBLIC_KEY_PEM` in
   `src/core/pluginSigning.ts` with the new public key. This is the only pinned value; the
   signing scripts, CI and the app all read it from there. Update the fingerprint in this
   file too.
3. **Sign again, with the new key:** all seven `plugins/*/manifest.sig`
   (`node scripts/sign-plugins.ts --key-file <new key>`), then `npm run verify:plugins`.
   To try the new key before changing the pinned value, both scripts take
   `--public-key-file <new public key>`.
4. Replace the `PLUGIN_RELEASE_KEY_PEM` secret in the `release` environment.
5. Commit steps 2 and 3 together and cut a release. Its `SHA256SUMS.txt.sig` is made with
   the new key.
6. Say so in `CHANGELOG.md`, with the new fingerprint.

What a rotation costs:

- An installed copy of the app trusts only the key it was built with. It goes on loading the
  plugins it came with. It refuses plugins signed with the new key until the app itself is
  updated.
- Checksum signatures on earlier releases stay as they are and verify only against the old
  public key. If the old key was exposed, they prove nothing any more; say that in the
  release notes rather than re-signing old releases quietly.
- If the old key was exposed, a plugin signed with it would still be accepted by every copy
  of the app built before the rotation. Removing the old public key from the source only
  protects copies built after it.

## What a release does not sign

Stated so nobody assumes more than there is:

- **Windows installer and binaries:** Authenticode signing exists (`scripts/sign-windows.ps1`,
  several providers) and runs only when its own secrets are set. With none set and
  `require_windows_signing` left off, the Windows build is published unsigned.
- **Android APK:** signed with the Android release keystore when that secret is set; when it
  is not, no APK is built for the release.
- **Linux AppImage and `.deb`:** not signed. There is no GPG key and no signed package
  repository. The signed checksum list is the only check.
- **Browser extension zips:** not signed here; the browser stores sign what they publish.
- **Update metadata:** there is none. The app does not download or install updates; it only
  reports that a newer release exists.
- **Git tags and commits:** not signed by this pipeline.

The checksum list covers every file attached to the release, so each of the above can at
least be checked against a list the release key signed.

## Upgrade note for pre-release beta 6 users

`v1.0.0-beta.6` predates the pre-release fallback in Settings → Check for Updates (it only
queries GitHub's `/releases/latest` endpoint, which excludes pre-releases). When publishing
the next beta release (`v1.0.0-beta.7`), include a prominent callout in the release notes
asking users on `v1.0.0-beta.6` to download and install the new build manually once so their
in-app update check switches to the fixed fallback path.
