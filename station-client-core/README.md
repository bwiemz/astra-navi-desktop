# `station-client-core/` — Shared Zero-XR Station Security & Wire Core

Pure-Java Android-compatible library shared across:
- `phone-app/` (Android Companion)
- `wear-app/` (Wear OS Watch Station)
- `xr-app/` (Thin 2D Android XR Glimmer HUD)

## Security & Isolation Invariants
- **Strictly ZERO `androidx.xr.*` dependencies**: alpha churn in `androidx.xr.glimmer` or `androidx.xr.projected` can never impact `phone-app/` or `wear-app/`.
- **`PinnedTls`**: pre-transmit DER SHA-256 certificate pinning (`X509TrustManager` + post-handshake constant-time `MessageDigest.isEqual`), `setInstanceFollowRedirects(false)`, `Connection: close`, never trusts system CA store.
- **`TokenVault`**: `AndroidKeyStore` AES-256-GCM (`256`-bit key, `12`-byte random IV, `128`-bit auth tag, logical key AAD binding), zero plaintext fallback, transparent legacy plaintext migration.
- **`PrivateMeshValidator`**: fail-closed validator accepting only private RFC1918, Tailscale CGNAT (`100.64.0.0/10`), Tailscale MagicDNS (`*.ts.net`), ULA IPv6 (`fc00::/7`), or loopback (`127.0.0.1` / `::1`) paired with a 64-hex DER SHA-256 fingerprint. Rejects link-local `169.254.0.0/16` and `fe80::/10`.
- **`StationWireHelper`**: shared 5-endpoint (`desktop`, `phone`, `watch`, `room_voice_pe`, `xr_hud`) constants, bounded stream reading, and fail-closed `pcOnly` high-impact action classification (`shell`, `file_write`, `credential`, `payment`).

## Also shared
- **`AstraFace`**: the small drawn face (widgets, notifications, watch), from shapes only: no picture files.
- **`QuestionFacts`**: what the PC has checked about a question (what it touches, whether it can be undone, whether anything is sent), read from its card for the notification and the watch. A card without all three answers has none, and nothing is added.
