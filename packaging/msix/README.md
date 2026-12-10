# Astra Navi Desktop — Microsoft Store & MSIX Packaging Guide

- **Canonical Identity:** `app.astranavi.Desktop`
- **Package Version Sync:** `package.json` `1.0.0-beta.1` maps to MSIX 4-part quad `1.0.0.0` (Microsoft Store requires `Major.Minor.Build.0` with a zero 4th component).
- **License:** MIT (open-core; zero paywalled security, memory, or local inference features).
- **Supported Architectures:** `x64` and `arm64` (packaged individually and combined into a `.msixbundle`).

## 1. Local-First Privacy & Policy 11.16 Posture

- All local inference, encrypted memory (`dataDir` sealed `.enc` stores), and desktop actions run on-device by default with **zero background telemetry**.
- Off-machine inference only activates when the user explicitly configures a cloud or LAN provider and displays the visible off-machine inference badge.
- In-app AI output reporting (`#live-report-output`) scrubs secrets locally and writes reports to Documents without silent upload.
- Large open-weight language models are downloaded **on demand** from Settings -> Mind and are **never bundled** inside the MSIX archive.
- Standalone in-app updates automatically disable whenever `detectManagedDistributionChannel()` detects MSIX / Microsoft Store (`WindowsApps`, `PACKAGE_FAMILY_NAME`, or `process.windowsStore`).

## 2. Building `x64` and `arm64` MSIX Packages

1. Build unpacked Windows staging directories (`dist/win-unpacked` for `x64`, `dist/win-arm64-unpacked` for `arm64`) with `node scripts/package-release.ts --platform win --stage unpacked`.
2. Copy `packaging/msix/AppxManifest.xml` into each architecture staging root:
   - Replace `Publisher="CN=REPLACE_WITH_AZURE_ARTIFACT_SIGNING_OR_STORE_PUBLISHER_SUBJECT"` with your Partner Center Publisher DN (`CN=...`) for Store uploads, or your Azure Artifact Signing Public Trust subject DN for direct sideloading.
   - Set `ProcessorArchitecture="x64"` for the `x64` package and `ProcessorArchitecture="arm64"` for the `arm64` package.
   - Generate PNG Store tile assets (`StoreLogo.png`, `Square44x44Logo.png`, `Square150x150Logo.png`, `Wide310x150Logo.png`, `SmallTile.png`, `LargeTile.png`, `SplashScreen.png`) from `assets/icon.png` into `Assets\`.
3. Pack each architecture and assemble the multi-arch bundle with the Windows SDK:

```powershell
makeappx.exe pack /d staging-x64   /p dist\AstraNaviDesktop_1.0.0.0_x64.msix   /o
makeappx.exe pack /d staging-arm64 /p dist\AstraNaviDesktop_1.0.0.0_arm64.msix /o
makeappx.exe bundle /d dist\msix-bundle-inputs /p dist\AstraNaviDesktop_1.0.0.0_x64_arm64.msixbundle /o
```

## 3. Signing (Azure Artifact Signing vs. Microsoft Store)

- **Microsoft Store Submission:** Partner Center re-signs validated `.msixbundle` uploads with Microsoft's Store certificate. Supply the Partner Center `CN=<PublisherId>` in `<Identity Publisher="..." />` and declare the `runFullTrust` restricted capability rationale (local desktop automation helper `win-hands.exe` and optional loopback inference runtime).
- **Direct / Sideload Distribution (Azure Artifact Signing):** Sign the `.msix` / `.msixbundle` with Azure Artifact Signing Public Trust using RFC 3161 timestamping (`http://timestamp.acs.microsoft.com`, SHA-256 digest) via `scripts/sign-windows.ps1` and verify with `Get-AuthenticodeSignature`. Never commit `.pfx`, `.cer`, or signing credentials into this repository.

## 4. Optional Windows On-Device Registry (ODR) MCP Extension

Astra's read-only outbound MCP server registration (`com.microsoft.windows.ai.mcpServer`) remains strictly opt-in and is generated dynamically via `src/core/windowsAgentPlatform/odrManifest.ts` rather than force-enabled in the base MSIX manifest.
