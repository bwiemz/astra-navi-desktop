# Astra Navi Desktop

**A friendly 3D AI companion and personal assistant that lives on your own computer.**

Astra Navi talks with you by text or natural voice, remembers what you tell her, helps organize
files, notes, reminders, and daily tasks, and connects to your phone — all **without an account, a
subscription, or sending your private life to the cloud**.

[![Watch the Astra Navi Desktop live demo](docs/media/astra-navi-demo.gif)](docs/media/astra-navi-demo.mp4)

*Click the preview above to watch the full HD demo
([docs/media/astra-navi-demo.mp4](docs/media/astra-navi-demo.mp4)) — recorded live inside Astra
Navi Desktop running locally on a single PC.*

---

## Why People Use Astra Navi

- **Private by default:** The AI brain, voice, memory, and screen helpers run directly on your own
  computer. No account, no subscription, and no API key required.
- **Friendly 3D companion on your desktop:** Ships ready with the built-in **Astra Navi** 3D
  character (or drop in your own VRM, MMD, or 2D avatar anytime).
- **Talk or type naturally:** Chat in a quiet corner window, speak out loud, or interrupt her
  mid-sentence just like talking to a real person.
- **Helpful with real everyday work:** Summarize notes, check your schedule, set reminders, tidy
  messy folders, search your files, or walk you through tricky apps step by step with on-screen
  **"Show Me How"** hints.
- **Always asks before changing anything:** Before Astra edits a file or runs an action, she shows
  a clear plain-English preview card and saves a backup snapshot so you can undo with one click.
- **Stays out of your way during games and calls:** Automatic **Game Mode** frees your graphics
  card and quiets notifications while you play, present, or focus.
- **Works across your devices:** Pair your Android phone or iPhone with a quick QR code so Astra
  can follow up with you away from your desk.

---

## Install and Start in 3 Simple Steps

You do **not** need programming experience, a terminal, or a developer account to use Astra Navi.

### 1. Download the Installer

Open the [GitHub Releases page](https://github.com/bwiemz/astra-navi-desktop/releases) and download
the file for your computer:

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

### 2. Follow the 60-Second Setup Wizard

The first time you open Astra Navi, a short 4-step wizard handles everything for you:

1. **Pick Your AI Brain:** Astra checks your computer automatically and recommends a local AI
   model in plain English. Click **Download & Prepare Brain** (you can pause and resume anytime),
   or connect Ollama or LM Studio if you already use them.
2. **Choose Character & Voice:** Keep the built-in **Astra Navi** 3D companion or import your own
   avatar, pick your language, and preview voices.
3. **Optional Hands-Free Voice & Helpers:** Everything extra (wake word, voice recognition, screen
   description, memory search) stays **Off** until you choose to enable it.
4. **Safety Check:** Astra verifies your privacy defaults and lets you choose a comfort level:
   **Companion** (chat & voice only), **Desktop Helper** (+ screen & calendar), or **Full Ship AI**
   (+ desktop tools and background missions).

### 3. Say Hello!

Click Astra's chat bubble or microphone button and try asking things like:

- *"Remind me in 20 minutes to stretch and grab water."*
- *"Remember that I prefer metric units and short checklists."*
- *"Help me organize the files in my Downloads folder."*
- *"Check my schedule for today and summarize what's coming up."*
- *"Show me how to export a PDF without clicking anything for me."*

---

## Will It Run on My Computer?

Astra Navi adapts automatically to what you have — even laptops without a gaming graphics card:

| Computer Type | Recommended Brain | Experience |
| --- | --- | --- |
| **Everyday Laptop or Older PC** (CPU or 8 GB graphics card) | **Small** (~2.7 GB download) | Fast everyday chat, notes, reminders, and quick helpers |
| **Modern Gaming PC** (12–16 GB graphics card) | **Standard** (~5.7 GB download) | Great balance of speed, memory, and everyday desktop tasks |
| **High-End PC / Workstation** (24–32+ GB graphics card) | **Large** (~16.6 GB download) | Deep multi-step reasoning, long memory, and coding help |

Already run an AI server on your computer or home network (like Ollama or LM Studio), or prefer to
connect your own Claude, ChatGPT, or Gemini key for selected tasks? You can turn those on anytime
in **Settings** — they stay completely **Off by default**.

---

## Privacy & Safety, Explained Simply

- **Your memories belong to you:** Open **Settings → Memory & Files** anytime to read, edit, pin,
  export, or delete anything Astra remembers — including one-click **Forget Last Turn**.
- **Locked on your drive:** Local notes, chats, and settings stay sealed with AES-256-GCM (`EncryptedStore`, Live (M2))
  unlocked by your OS keyring or passphrase, with printable recovery options when switching PCs.
- **Automatic private zones:** Password managers, private/incognito browser windows, banking
  sites, and sensitive folders are excluded automatically and never sent to any cloud service.
- **No silent cloud uploads:** If you ever opt into a cloud model, Astra asks your permission
  first, scrubs passwords and personal details, and displays a clear badge whenever a turn leaves
  your PC.
- **Honest answers & healthy boundaries:** Astra checks her own actions before claiming she did
  something, admits when she is unsure, and avoids manipulative or needy companion behavior.

---

## Where Astra Navi Runs

| Device | Current Support |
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

Want step-by-step help, a full list of features, or the engineering details under the hood? Every
topic has its own dedicated page:

| Guide | Best For |
| --- | --- |
| **[Getting Started Guide](docs/GETTING_STARTED.md)** | First-time users: installing, setup wizard, voice, phone pairing, backups, and FAQ |
| **[Full Capabilities Guide](docs/CAPABILITIES.md)** | Exploring everything Astra can do across voice, memory, automation, smart home, and devices |
| **[How It Works & Technical Architecture](docs/HOW_IT_WORKS.md)** | Power users & developers: architecture diagrams, AI engines, GPU benchmarks, cryptography, CLI, and building from source |
| **[Security Model](SECURITY.md)** | Detailed threat model, permission boundaries, prompt-injection defenses, and sandboxing |
| **[Privacy Policy](PRIVACY.md)** | Exact file-by-file breakdown of what is stored locally and when anything leaves your PC |
| **[Verified Claims Ledger](docs/CLAIMS.md)** | Every feature claim mapped to exact source code, proving tests, and honest boundaries |
| **[Live GPU Benchmarks](evals/results/BENCHMARKS.md)** | Measured local model accuracy, speed, safety scores, and VRAM footprints |

---

## For Developers & Contributors

Astra Navi Desktop is open-source (**MIT license** for code; see [LICENSE](LICENSE) and
[NOTICE.md](NOTICE.md) for the bundled **Astra Navi** v3.0.0 avatar license). Automated CI checks
**<!-- counts:unit -->973<!-- /counts -->** unit test files and
**<!-- counts:e2e -->108<!-- /counts -->** end-to-end security and runtime files strictly offline.

To run from source, use the `astra` terminal CLI, or contribute code, see
**[How It Works — Building & Developing from Source](docs/HOW_IT_WORKS.md#5-building-and-developing-from-source)**
and **[CONTRIBUTING.md](CONTRIBUTING.md)**.
