# Publishing Astra Navi to Google Play

This guide covers building, signing, complying with Play Store policies (including the **Background Location Prominent Disclosure**), and automating uploads for **Astra Navi (`app.astranavi.station`)** and **Astra Navi Watch (`app.astranavi.watch`)**.

---

## 1. Local & CI App Bundle (`.aab`) Build

Google Play requires signed **Android App Bundles (`.aab`)** targeting **Android 16 (API 36)** for new phone apps and **API 35+** for Wear OS apps.

### First-Time Permanent Upload Key Setup (One Time Only)

```bash
bash scripts/setup-android.sh
bash scripts/build-android.sh --init-release-key ~/.local/share/astra-navi-release/android-play-upload.p12
```

Back up **both** `android-play-upload.p12` and `android-play-upload.pass` offline. This creates an **RSA 4096-bit (`SHA256withRSA`)** keystore required by Google Play App Signing as your **Google Play Upload Key** (Play App Signing manages the store signing key; ECDSA keys are rejected by Play Console AAB upload verification).

> **CRITICAL — Do NOT delete an existing EC APK signing key:** Earlier published GitHub Release APKs (`astra-navi.apk`) were signed with an EC (`secp256r1`) keystore. If you replace or delete that EC key, Android will refuse in-place upgrades of already-installed GitHub APKs and users will have to uninstall and re-pair. Keep your existing EC keystore for `.apk` signing (`ASTRA_NAVI_ANDROID_RELEASE_KEYSTORE` / `ANDROID_RELEASE_KEYSTORE_B64`), and create a **separate** RSA-4096 keystore (e.g., `android-play-upload.p12`) for Google Play `.aab` bundles via `ASTRA_NAVI_ANDROID_PLAY_KEYSTORE` / `ANDROID_PLAY_UPLOAD_KEYSTORE_B64`. If you have never published an EC-signed APK, you may use a single RSA-4096 keystore for both.

### Building Signed Release `.apk` + `.aab` Locally

```bash
# Direct GitHub APK signing key (preserve existing EC key if APKs were already published):
export ASTRA_NAVI_ANDROID_RELEASE_KEYSTORE=~/.local/share/astra-navi-release/android-release.p12
export ASTRA_NAVI_ANDROID_RELEASE_PASS_FILE=~/.local/share/astra-navi-release/android-release.pass
export ASTRA_NAVI_ANDROID_RELEASE_ALIAS=astranavi-release

# Separate RSA-4096 Google Play upload key for .aab bundles (optional when the release keystore is already RSA-4096):
export ASTRA_NAVI_ANDROID_PLAY_KEYSTORE=~/.local/share/astra-navi-release/android-play-upload.p12
export ASTRA_NAVI_ANDROID_PLAY_PASS_FILE=~/.local/share/astra-navi-release/android-play-upload.pass
export ASTRA_NAVI_ANDROID_PLAY_ALIAS=astranavi-release

bash scripts/build-android.sh --release --aab
bash scripts/build-wear.sh --release --aab
```

Outputs (automatically validated with `apksigner verify`, `jarsigner -verify`, `zipalign -c -P 16`, and `bundletool validate`):
- `phone-app/build/astra-navi.aab` (Google Play phone upload)
- `phone-app/build/astra-navi.apk` (GitHub Release / direct install)
- `wear-app/build/astra-navi-wear.aab` (Google Play Wear OS release track)
- `wear-app/build/astra-navi-wear.apk` (direct install)

---

## 2. Google Play Console First-Time Setup Checklist

1. **Developer Account:** Register at `play.google.com/console` ($25 one-time fee).
   - **Personal accounts created after Nov 2023** must complete a **Closed Test** with at least **12 testers opted in continuously for 14 days** before applying for public Production. (**Internal Testing** works immediately on Day 1 for your own phone.)
2. **Create App & Enroll in Play App Signing:**
   - Package ID: `app.astranavi.station`
   - Privacy Policy URL: `https://github.com/bwiemz/astra-navi-desktop/blob/main/docs/PRIVACY_POLICY.md` (or a GitHub Pages mirror of `docs/PRIVACY_POLICY.md`)
   - Upload your first `phone-app/build/astra-navi.aab` manually in **Testing → Internal testing** (or **Closed testing**). Play Console requires the very first `.aab` upload to be done in the web UI before the API publisher can push subsequent releases.
3. **Store Assets:**
   - App icon: `512×512` PNG
   - Feature graphic: `1024×500` PNG
   - At least 2 phone screenshots (plus Wear OS screenshots if enabling the Wear OS form factor under **Advanced settings → Form factors**).
4. **Data Safety Form (Recommended Answers):**
   - Does your app collect or share any required user data types? **No** (all Wi-Fi presence checks, voice, notifications, and chat stay strictly between the user's phone and the user's own local desktop PC over certificate-pinned LAN/Private Mesh TLS; zero developer servers, zero third-party sharing, zero ads).
5. **App Access (For Google Play Reviewers Without a Desktop PC):**
   - Select **"All or some functionality is restricted"** and explain clearly:
     - Astra Navi is a local-network companion for the open-source Astra Navi Desktop PC application.
     - Reviewers can immediately inspect the Setup screen, local LAN scanner, Private Mesh settings, Companion Settings (including the opt-in Home/Away Presence toggle & Background Location Prominent Disclosure modal), and Offline Mode without creating an account or connecting to a remote server.

---

## 3. Background Location Permission Declaration (`ACCESS_BACKGROUND_LOCATION`)

Astra Navi retains `ACCESS_BACKGROUND_LOCATION` strictly for **opt-in Home/Away Wi-Fi SSID/BSSID presence detection**. Before requesting the Android system permission, `MainActivity.showBackgroundLocationProminentDisclosure()` displays a non-cancelable in-app **Prominent Disclosure** dialog (`presence_bg_disclosure_title` / `presence_bg_disclosure_body`) explaining:
- What data is accessed (Wi-Fi network name / SHA-256 hashed BSSID via Android's location permission) and exactly what is transmitted to the user's own paired desktop PC over pinned TLS (`home`/`away` status, detection source, hashed Wi-Fi access point BSSID, phone manufacturer/model, and whether the phone is unlocked — never GPS coordinates or raw SSID),
- That access occurs **even when the app is closed or not in use**,
- The exact user-facing purpose (notifying the user's paired local desktop PC of Home/Away transitions such as auto-lock on away),
- That zero data is sent to third parties or used for advertising, and
- Explicit **Continue** / **Not now** choices.

In Play Console (**App content → Sensitive permissions → Location permissions**):
- **Core purpose:** Opt-in local Home/Away presence detection so Astra Navi Desktop automatically locks or adapts when the user leaves/returns home, even while the companion app is closed.
- **Why foreground-only is insufficient:** When the user locks their PC and walks away with their phone in their pocket, the companion app is not open in the foreground; `PresenceMonitorService` needs background Wi-Fi SSID/BSSID visibility to detect leaving/arriving on the home network.
- **Demo Video (required by Google Play, ~30–60 s screen recording):**
  1. Open Astra Navi → tap **Companion Settings** → scroll to **Home / Away Presence (opt-in)**.
  2. Show the inline notice, check **Report home/away transitions to PC Station**, enter a sample SSID, and tap **Save settings**.
  3. Grant foreground location (`While using the app`).
  4. Show the **Background location disclosure** modal clearly on screen for 3–5 seconds, then tap **Continue** and select **Allow all the time** in Android's system dialog.
  5. Show the Home/Away presence status updating cleanly.

---

## 4. Automating Future Play Store Uploads in GitHub Actions

Once the first `.aab` has been uploaded manually in Play Console:

1. In Google Cloud Console, create a Service Account with zero GCP project roles and download its JSON key.
2. In **Google Play Console → Users and permissions**, invite that service account email and grant **Release apps to testing tracks** (and **Release to production** once ready) for `app.astranavi.station`.
3. Add the following GitHub Repository secrets/variables:
   - Secret `ANDROID_RELEASE_KEYSTORE_B64`: single-line base64 of the direct GitHub APK keystore (`android-release.p12` — keep your existing EC key here if APKs were already published!)
   - Secret `ASTRA_NAVI_ANDROID_RELEASE_PASS`: contents of `android-release.pass`
   - Secret `ASTRA_NAVI_ANDROID_RELEASE_ALIAS`: `astranavi-release` (optional; default)
   - Secret `ANDROID_PLAY_UPLOAD_KEYSTORE_B64` *(optional; required when `ANDROID_RELEASE_KEYSTORE_B64` is an EC key)*: single-line base64 of the RSA-4096 Play upload keystore (`android-play-upload.p12`)
   - Secret `ASTRA_NAVI_ANDROID_PLAY_PASS` *(optional; required with `ANDROID_PLAY_UPLOAD_KEYSTORE_B64`)*: contents of `android-play-upload.pass`
   - Secret `ASTRA_NAVI_ANDROID_PLAY_ALIAS` *(optional; defaults to `astranavi-release`)*
   - Secret `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`: raw JSON contents of the Google Play service account key
   - Variable `GOOGLE_PLAY_TRACK` *(optional, default `internal`)*: `internal`, `alpha`, `beta`, or `production`
   - Variable `GOOGLE_PLAY_RELEASE_STATUS` *(optional, default `draft`)*: `draft` or `completed`

On every tagged release (`v*`), `.github/workflows/release.yml` automatically builds and validates `phone-app/build/astra-navi.aab` (plus `wear-app/build/astra-navi-wear.aab`), attaches them to the GitHub Release, and uploads `astra-navi.aab` via `scripts/publish-google-play.mjs` when `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` is set.
