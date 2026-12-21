# Astra Navi Desktop

**A friendly 3D AI companion and personal assistant that lives on your own computer.**

> **Public Beta:** Astra Navi Desktop is in active public beta (`pre-release`). All downloads on
> the Releases page are signed beta builds that are still evolving.

Astra Navi talks with you by text or natural voice, remembers what you tell her, helps organize
files, notes, reminders, and daily tasks, and connects to your phone — all **without an account, a
subscription, or sending your private life to the cloud**.

[![Watch the Astra Navi Desktop live demo](docs/media/astra-navi-demo.gif)](docs/media/astra-navi-demo.mp4)

*Click the preview above for the full HD video
([docs/media/astra-navi-demo.mp4](docs/media/astra-navi-demo.mp4)) — showing Guided Setup with the
Small brain (~2.7 GB, ~4 min download at 100 Mbps), Settings comfort modes, and a finished everyday
task (saving a grocery list with the ask-first preview card and one-click Undo).*

---

## Why People Use Astra Navi

- **Private by default:** The AI brain, voice, memory, and screen helpers run directly on your own
  computer. No account, no subscription, and no API key required.
- **Friendly 3D companion on your desktop:** Ships ready with the built-in **Astra Navi** 3D
  character (or drop in your own VRM, MMD, or 2D avatar anytime).
- **Talk or type naturally:** Chat in a quiet corner window, speak out loud, or interrupt her
  mid-sentence just like talking to a real person.
- **Helpful with real everyday work:** Save lists, summarize notes, check your schedule, set
  reminders, search your files, or walk through unfamiliar apps step by step with on-screen
  **"Show Me How"** hints.
- **Always asks before changing anything:** Before Astra edits a file or runs an action, she shows
  a clear preview card and saves a backup snapshot so you can undo with one click.
- **Stays out of your way during games and calls:** Automatic **Game Mode** frees your graphics
  card and quiets notifications while you play, present, or focus.
- **Works across your devices:** Pair your Android phone or iPhone with a quick QR code so Astra
  can follow up with you away from your desk.

---

## Install and Start in 3 Simple Steps

You do **not** need programming experience, a terminal, or a developer account to use Astra Navi.

### 1. Download the Beta Installer

Open the [GitHub Releases page](https://github.com/bwiemz/astra-navi-desktop/releases) and download
the file for your computer (desktop installers are roughly **300–670 MB**):

| Your Computer | File to Download | How to Open |
| --- | --- | --- |
| **Windows 11** (64-bit) | `Astra.Navi.Desktop.Setup.*.exe` | Double-click to install |
| **Mac** (Apple Silicon M1–M4) | `Astra.Navi.Desktop-*-arm64.dmg` | Open and drag to Applications |
| **Mac** (Intel) | `Astra.Navi.Desktop-*.dmg` | Open and drag to Applications |
| **Linux** (Ubuntu / Mint / Pop!_OS) | `astra-navi-desktop_*_amd64.deb` | Double-click or install with your package app |
| **Linux** (Any distro) | `Astra.Navi.Desktop-*.AppImage` | Allow executing as a program, then double-click |
| **Android Phone** *(optional)* | `astra-navi.apk` | Install and scan the QR code in Settings |

Need help with Windows SmartScreen, macOS Gatekeeper, or Linux AppImages? Follow the illustrated
walkthrough in **[Getting Started](docs/GETTING_STARTED.md)**.

### 2. Run Guided Setup (Under a Minute to Pick, Plus One-Time Brain Download)

The first time you open Astra Navi, a short 4-step wizard walks you through setup:

1. **Pick Your AI Brain:** Astra checks your computer and recommends a local brain size in plain
   English. Click **Download & Prepare Brain** (pausable and resumable anytime), use **Quick-Start
   Download** to begin chatting in under a minute while the full brain finishes in the background,
   or connect Ollama or LM Studio if you already use them.
2. **Choose Character & Voice:** Keep the built-in **Astra Navi** 3D companion or import your own
   avatar, pick your language, and preview voices.
3. **Optional Hands-Free Voice & Helpers:** Extra helpers (wake word, hearing, voice, screen
   description, memory search) stay **Off** until you choose to enable them.
4. **Safety & Ready Check:** Astra runs a quick built-in policy audit to verify your local-first
   privacy defaults before launching.

Right after setup, you can switch comfort modes anytime on the **Settings** page under **Quick
Posture Presets**: **Companion** (chat & voice only), **Desktop Helper** (+ screen & calendar), or
**Full Ship AI** (+ desktop tools and background missions).

### 3. Say Hello!

Click Astra's chat bubble or microphone button and try asking things like:

- *"Save a 3-item grocery list (apples, coffee, oatmeal) to ~/Desktop/grocery-list.txt."*
- *"Remind me in 20 minutes to stretch and grab water."*
- *"Remember that I prefer metric units and short checklists."*
- *"Check my schedule for today and summarize what's coming up."*
- *"Show me how to export a PDF without clicking anything for me."*

---

## Will It Run on My Computer?

The desktop app installer is **300–670 MB** (~1–1.5 GB installed). Your one-time local brain
download depends on your computer — even ordinary laptops without a gaming graphics card work:

| Computer Type | Min RAM | Graphics Card | Free Disk Space | Brain Download & Typical Time (100 Mbps) |
| --- | --- | --- | --- | --- |
| **Everyday Laptop / Older PC** | 8 GB *(16 GB rec.)* | Not required *(or 6–8 GB GPU)* | **~6 GB free** | **Small** (~2.7 GB, **~4 min**) |
| **Modern Gaming PC** | 16 GB | 12–16 GB GPU | **~10 GB free** | **Standard** (~5.7 GB, **~8 min**) |
| **High-End PC / Workstation** | 32 GB | 24–32+ GB GPU | **~22 GB free** | **Large** (~16.6 GB, **~22 min**) |

Optional helpers (voice, hearing, screen description, memory search) add up to **~1.2 GB** only if
you enable them (optional Python voices add ~8.5 GB). Already use Ollama or LM Studio, or want to
connect your own Claude, ChatGPT, or Gemini key for specific tasks? You can turn those on anytime
in **Settings** — they stay completely **Off by default**.

---

## Privacy & Safety, Explained Simply

- **Your memories belong to you:** Open **Settings → Memory & Files** anytime to read, edit, pin,
  export, or delete anything Astra remembers — including one-click **Forget Last Turn**.
- **Locked on your drive:** Your notes, chats, and settings are encrypted locally on your computer
  and unlocked by your OS keyring or passphrase, with printable recovery options when switching
  PCs.
- **Automatic private zones:** Password managers, private/incognito browser windows, banking
  sites, and sensitive folders are excluded automatically and never sent to any cloud service.
- **No silent cloud uploads:** If you ever opt into a cloud model, Astra asks your permission
  first, scrubs passwords and personal details, and shows a clear badge whenever a turn leaves
  your PC.
- **Honest answers & healthy boundaries:** Astra checks her own actions before claiming she did
  something, admits when she is unsure, and avoids manipulative or needy companion behavior.

---

## Where Astra Navi Runs

| Device | Current Beta Support |
| --- | --- |
| **Linux** (Wayland & X11) | Full desktop companion, voice, desktop tools, and optional sandboxes |
| **Windows 11** (64-bit) | Full desktop companion, voice, desktop tools, and backup snapshots |
| **macOS** | Desktop companion, voice, and snapshots (Apple Silicon GPU tuning ongoing) |
| **Android & iPhone** | Android companion APK + iPhone web app for chat, alerts, and camera share |
| **Watches & XR** *(experimental)* | Wear OS, watchOS, and Android XR companion apps built in CI |

Optional bundled add-on plugins (**<!-- counts:plugins -->7<!-- /counts -->** packs, all **Off by
default**) are signed and sandboxed: native JS plugins are **Linux-only**, while cross-platform
WebAssembly plugins run on Windows, macOS, and Linux.

---

## Explore Deeper Guides

Want step-by-step screenshots, a full feature breakdown, or the engineering details under the hood?
Every topic has its own dedicated page:

| Guide | Best For |
| --- | --- |
| **[Getting Started Guide](docs/GETTING_STARTED.md)** | Illustrated walkthrough: installing, Guided Setup, voice, phone pairing, backups, and FAQ |
| **[Full Capabilities Guide](docs/CAPABILITIES.md)** | Everything Astra can do across voice, memory, automation, smart home, and devices |
| **[How It Works & Technical Architecture](docs/HOW_IT_WORKS.md)** | Power users & developers: architecture diagrams, AI engines, GPU benchmarks, cryptography, CLI, and building from source |
| **[Security Model](SECURITY.md)** | Threat model, permission boundaries, prompt-injection defenses, and sandboxing |
| **[Privacy Policy](PRIVACY.md)** | Exact file-by-file breakdown of local storage and opt-in network behavior |
| **[Verified Claims Ledger](docs/CLAIMS.md)** | Every feature claim mapped to source code, proving tests, and honest boundaries |
| **[Live GPU Benchmarks](evals/results/BENCHMARKS.md)** | Measured local model accuracy, speed, safety scores, and VRAM footprints |

---

## For Developers & Contributors

Astra Navi Desktop is open-source (**MIT license** for code; see [LICENSE](LICENSE) and
[NOTICE.md](NOTICE.md) for the bundled **Astra Navi** v3.0.0 avatar license). Local storage seals
user state at rest with AES-256-GCM (`EncryptedStore`, Live (M2)), and offline CI verifies
**<!-- counts:unit -->1,000<!-- /counts -->** unit test files and
**<!-- counts:e2e -->116<!-- /counts -->** end-to-end security and runtime files.

To run from source, use the `astra` terminal CLI, or contribute code, see
**[How It Works — Building & Developing from Source](docs/HOW_IT_WORKS.md#5-building-and-developing-from-source)**
and **[CONTRIBUTING.md](CONTRIBUTING.md)**.
