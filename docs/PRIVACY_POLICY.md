# Astra Navi Companion Apps — Privacy Policy

**Effective Date:** December 22, 2026  
**Applications Covered:** Astra Navi (`app.astranavi.station`) for Android and Astra Navi Watch (`app.astranavi.watch`) for Wear OS.

## 1. Local-First Design — Zero Developer Servers, Zero Ads, Zero Tracking

Astra Navi is an open-source, local-first companion app designed to connect exclusively to **your own desktop computer** running Astra Navi Desktop over your local network (LAN) or your own private mesh (Tailscale / WireGuard) using certificate-pinned HTTPS/TLS.

- **We do not operate any cloud servers** that receive, store, or process your conversations, files, location, voice, notifications, or personal data.
- **No advertising SDKs, analytics trackers, or third-party data brokers** are included in the app.
- **No data is sold or shared** with third parties.

## 2. Permissions Used and Exactly Why

Every sensitive permission is **opt-in** and off by default unless you explicitly enable its feature:

| Permission | Feature & Purpose | Where Data Goes |
| :--- | :--- | :--- |
| **Location (`ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`, `ACCESS_BACKGROUND_LOCATION`)** | Used solely when you opt in to **Home/Away Presence** to read your current Wi-Fi network name (SSID) — **even when the app is closed or not in use** — so your paired desktop PC knows when you arrive or leave (e.g. auto-locking on away). GPS coordinates are never collected or stored. | The name is compared with your home Wi-Fi on the phone. Only your `"home"` / `"away"` status, the time, whether Wi-Fi or Bluetooth showed it, phone manufacturer/model, and whether the phone is unlocked go over certificate-pinned TLS strictly to your own paired desktop PC (never GPS coordinates, never the name of a Wi-Fi or a Bluetooth device, never a router's address or a hash of one, never to developer or third-party servers). |
| **Bluetooth (`BLUETOOTH_CONNECT`)** | Optional Home/Away presence proximity check against your paired desktop PC's Bluetooth device name and Wear OS companion relay. | Local device and paired PC / watch only. |
| **Microphone (`RECORD_AUDIO`)** | Used only when you press Push-to-Talk or start a voice note / 20 ms Opus voice stream. | Sent over pinned TLS directly to your paired desktop PC (or processed locally on-device in Offline Mode). |
| **Camera (`CAMERA`)** | Used only when scanning a pairing QR code or during an explicit single-use camera capture requested by you. | Processed locally or sent directly to your paired desktop PC over pinned TLS. |
| **Notifications (`POST_NOTIFICATIONS`, `POST_PROMOTED_NOTIFICATIONS`)** | Displays alerts, approval requests, handoff cards, and ongoing mission progress updates from your paired desktop PC. | On-device only. |
| **Notification Access (`NotificationListenerService`, opt-in)** | Disabled by default. When explicitly enabled in Companion Settings, forwards notifications from your allowlisted apps to your paired desktop PC. | Sent directly to your paired desktop PC over pinned TLS. |
| **Biometric (`USE_BIOMETRIC`)** | Protects local sign-in keys and step-up approval confirmation using Android KeyStore. | Biometric data never leaves Android's hardware keystore. |

The iPhone app (`ios-app/`, not in a store) has its own Home/Away switch, also off by default. It compares the Wi-Fi's router with your home one on the phone and sends your PC only `"home"` or `"away"`, the time, whether Wi-Fi or Bluetooth showed it, and the phone's name: no Wi-Fi name, no router and no hash of one.

What you write or say in the iPhone app and on the Apple Watch goes to your paired PC only, from the watch also by way of your iPhone. When you use Siri or dictation, Apple turns your speech into words under its own terms. Each message carries a random number (what you say on the page in the iPhone app does not), so that the PC takes it once when it has to be sent again; the PC keeps the last few hundred of them in its memory until Astra closes, and they say nothing about you. The microphone is on only while you talk to her. The watch reads her answers aloud with its own voice, on the watch.

## 3. Data Storage, Security & Deletion

- Pairing tokens and session credentials are encrypted at rest inside **Android KeyStore (AES-256-GCM)** with `android:allowBackup="false"` (no Android cloud backup) and `android:usesCleartextTraffic="false"` (no unencrypted HTTP).
- A watch that you allowed to talk to Astra notes on the watch since when it has been off your wrist, where it has a sensor for that, and gives the permission back after two hours. Nothing about that is sent anywhere.
- You can revoke any permission at any time in **Android Settings → Apps → Astra Navi → Permissions**, disable opt-in senses in **Companion Settings**, unpair your PC via **Start over**, or uninstall the app to delete all local app data immediately.

## 4. Children's Privacy

Astra Navi is a general-purpose desktop companion utility and is not directed to children under 13.

## 5. Contact & Source Code

Astra Navi is open source at <https://github.com/bwiemz/astra-navi-desktop>. Privacy questions or bug reports can be filed via GitHub Issues on that repository.
