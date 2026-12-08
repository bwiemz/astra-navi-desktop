# Wear OS 6 ProtoLayout Material 3 Flavor (Optional Gradle Spec)

The default Wear OS APK built by `scripts/build-wear.sh` is intentionally zero-Gradle,
under `80 KB`, and compiles straight against `android-35/android.jar` for fast,
reproducible offline builds and CI verification.

When building a Play Store / Wear OS 6 (API 36) Material 3 Expressive flavor with
Jetpack ProtoLayout, Watch Face Complications, Hardware `AmbientLifecycleObserver`,
and `Wearable.getMessageClient()` / `OngoingActivity`, use the optional
`build.gradle.kts` spec in this directory.

## Shared Contracts Across Both Flavors

- **ProtoLayout v1.2+ Tile Schema** (`AstraWatchTileService.java`): emits canonical
  `PrimaryLayout` / `EdgeContentLayout` JSON descriptors with action slots for
  `recovery`, `handoff`, and `ptt` while strictly omitting `approve` / `approve_recovery`
  for `pcOnly` approvals.
- **Complication Data Source** (`WatchComplicationProvider.java`): implements
  `SHORT_TEXT` and `RANGED_VALUE` mission progress slots (`doneSteps` / `totalSteps`).
- **Hardware Ambient & Burn-In Protection** (`WatchAmbientController.java`): enforces
  `#000000` OLED monochrome background, deterministic burn-in pixel shift cycle, and
  `OngoingActivity` status chip metadata.
- **Phone Bluetooth / Companion Relay** (`WearPhoneRelayClient.java` <-> `PhoneWearRelayService.java`):
  relays `ptt`, `approve`/`deny`, `decide_recovery`, and `handoff_open` through the
  paired Android phone when the watch lacks direct Wi-Fi/Tailscale, while strictly
  refusing `pcOnly` approvals on both sides.
