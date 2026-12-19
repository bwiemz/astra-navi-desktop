# Getting Started with Astra Navi Desktop

Welcome! This step-by-step guide is written for **everyone** — no coding, command line, or AI
experience needed. By the end of this page, you will have Astra Navi installed, talking with you on
your desktop, and optionally paired with your phone.

> **Looking for deeper feature breakdowns or technical details?**
> - See **[Full Capabilities](CAPABILITIES.md)** for everything Astra can do.
> - See **[How It Works](HOW_IT_WORKS.md)** for architecture, benchmarks, security internals, and CLI
>   commands.

---

## Step 1: Download and Install Astra Navi

Go to the [Astra Navi Releases page](https://github.com/bwiemz/astra-navi-desktop/releases), click
the latest release, scroll to **Assets**, and download the file for your computer.

### Windows 11 (64-bit)

1. Download **`Astra.Navi.Desktop.Setup.<version>.exe`** (recommended installer) — or
   **`Astra.Navi.Desktop.<version>.exe`** if you prefer a portable app without installing.
2. Double-click the downloaded `.exe` file.
3. **If Windows SmartScreen shows "Windows protected your PC":**
   Because Astra Navi is a free, community beta app, Windows may ask you to confirm the first time
   you run a new beta build. Click **More info** → **Run anyway** (only if you downloaded directly
   from the official GitHub Releases page).
4. Once installed, open **Astra Navi Desktop** from the Start Menu.

### macOS (Apple Silicon & Intel)

1. Check which Mac you have: click the **Apple menu () → About This Mac**.
   - If **Chip** says *Apple M1 / M2 / M3 / M4*, download **`Astra.Navi.Desktop-<version>-arm64.dmg`**.
   - If **Processor** says *Intel*, download **`Astra.Navi.Desktop-<version>.dmg`**.
2. Open the downloaded `.dmg` file and drag **Astra Navi Desktop** into your **Applications**
   folder.
3. **If macOS says the app is from an unidentified developer:**
   Right-click (or Control-click) **Astra Navi Desktop** in Applications, choose **Open**, and
   click **Open** to confirm.

### Linux (Ubuntu, Mint, Pop!_OS, Fedora, Arch & Others)

Pick whichever format matches your system:

- **Ubuntu / Debian / Linux Mint / Pop!_OS:** Download **`astra-navi-desktop_<version>_amd64.deb`**
  and double-click it (or install via your Software app).
- **Fedora / Nobara / openSUSE:** Download **`astra-navi-desktop-<version>.x86_64.rpm`** and
  double-click it.
- **Any Linux distribution (no install required):** Download **`Astra.Navi.Desktop-<version>.AppImage`**,
  right-click it → **Properties** → **Permissions** → enable **Allow executing file as program**,
  then double-click to launch.

---

## Step 2: Walk Through the 60-Second Setup Wizard

When Astra Navi opens for the first time, the **60-Second Setup Wizard** guides you through four
quick screens:

### 1. Hardware & Brain

- Astra automatically checks your graphics card, system memory, and free disk space.
- You'll see a plain-English recommendation — for example, **Small** for everyday laptops,
  **Standard** for most gaming PCs, or **Large** for high-end workstations — along with a green
  **"Fits 100% in VRAM"** badge when it fits smoothly on your graphics card.
- Click **Download & Prepare Brain**. Downloads run directly from Hugging Face with a live
  progress bar, speed, time remaining, and **Pause / Resume** buttons.
- **Want to start chatting in under 90 seconds?** Click **Start <90s Two-Stage Warmup** to fetch a
  tiny starter brain (~500 MB) first so you can talk immediately while your full brain finishes in
  the background.
- **Already use Ollama or LM Studio?** Click **Scan 127.0.0.1 Local Servers** to detect local
  models already on your computer with one click.

> **Tip:** You can click **Preview 3D Avatar** right away while your brain downloads!

### 2. Character & Voice

- **Avatar:** Astra Navi ships ready with her built-in 3D anime navigator model. You can also
  click **Import VRM / PMX Avatar…** anytime to load a VRoid Studio (`.vrm`), MMD (`.pmx`/`.pmd`),
  or 2D layered sprite character you own.
- **Language & Voice:** Pick your preferred language and click **Play sample** to test voices.

### 3. Wake Word & Optional Local Helpers

Every optional helper starts **Off** so nothing downloads behind your back:

- **Hands-free wake word ("Astra"):** Let Astra listen locally for her name so you don't need to
  click the microphone button.
- **Voice, Hearing, Screen Description & Memory Search:** Toggle only the helpers you want. Each
  helper clearly shows its download size before fetching anything.

### 4. Safety & Ready Check

- Astra runs a built-in safety check and confirms all local-first defaults (`PASS — 0 critical, 0
  warnings`).
- Click **Finish & Launch** to meet Astra on your desktop!

---

## Step 3: Everyday Ways to Use Astra

### Typing and Talking

- **Open Chat:** Click the speech-bubble icon next to Astra (or click directly on her) to open the
  Conversation drawer and input box.
- **Talk by Voice:** Click the **Microphone** button (or say *"Astra"* if you enabled the wake
  word). You can interrupt her naturally mid-sentence — say *"Stop talking and keep going"* to
  silence her voice without canceling a task, or *"Wait, change that to Tuesday"* to steer her.
- **Quick Controls:** Hover over Astra to see quick toggles for **Push-to-Talk**, **Avatar-Only
  Mode**, **Quiet 1h / Tuck**, **Click-Through Lock** (so clicks pass through her window), and the
  instant **Hands-Off Kill Switch** (immediately stops all desktop actions).

### Everyday Prompts to Try

| What You Want | Example Prompt |
| --- | --- |
| **Remember a preference** | *"Remember that I'm vegetarian and prefer Celsius temperatures."* |
| **Quick reminder** | *"Remind me in 30 minutes to take the laundry out."* |
| **Summarize & organize** | *"Summarize the text on my clipboard into 3 bullet points."* |
| **Safe file help** | *"Organize my Downloads folder into Documents, Images, and Installers."* |
| **Guided learning** | *"Show me how to turn on Dark Mode — guide me step by step, don't click for me."* |
| **Screen question** | *"What's on my screen right now? Explain this error message in plain English."* |

### Understanding the Permission Card

Whenever Astra wants to create, edit, or delete a file — or run a system action — she pauses and
shows a **4-row preview card**:

1. **Action & target:** Exactly what she wants to change and where.
2. **Reversibility:** Whether an instant backup snapshot is ready (so you can click **Undo**).
3. **Blast radius:** How many files are affected and confirmation that nothing is sent online.
4. **Preview diff:** Expand to inspect the exact lines before clicking **Allow once** or **Don't**.

Nothing changes on your computer until you say yes.

---

## Step 4: Pick Your Comfort Level (Quick Posture Presets)

Open **Ship's Settings** anytime (from the system tray icon or Settings button). Near the top, pick
the comfort level that fits how you want to use Astra:

- **Companion *(default)*:** Chat, voice, memory, and tools only when you ask. Background screen
  and audio watchers stay completely off.
- **Desktop Helper:** Adds opt-in screen context, PC audio awareness, and calendar help.
- **Full Ship AI:** Unlocks desktop automation hands, proactive alerts, and advanced tools.

You can switch between these presets in one click at any time — or flip the **Advanced** switch in
the top-right corner if you ever want fine-grained controls.

### Playing Games or Giving a Presentation?

Turn on **Game Mode** (or let Astra detect fullscreen games automatically in Settings). In Game
Mode:

- Astra pauses screen watching and frees your graphics card memory for your game.
- Notifications are quietly held until you finish playing.
- Desktop click/keyboard automation is locked completely off so anti-cheat systems are never
  touched.

---

## Step 5: Pair Your Phone (Optional)

Want Astra to send task updates to your phone, let you approve actions from the couch, or borrow
your phone's camera to look at a receipt or textbook?

1. Make sure your computer and phone are on the same home Wi-Fi (or Tailscale).
2. On your computer, open **Settings → Devices & Sync** and click **Pair a Device** to display a
   QR code.
3. **On Android:** Download `astra-navi.apk` from the
   [Releases page](https://github.com/bwiemz/astra-navi-desktop/releases), open the app, and scan
   the QR code.
4. **On iPhone:** Scan the QR code with your camera to open Astra's private web app in Safari, then
   tap **Share → Add to Home Screen**.

Your phone connects directly to your PC over encrypted local Wi-Fi — no cloud middleman.

---

## Step 6: Your Memories, Recovery Key & Backups

### Viewing, Editing, or Forgetting Memories

Open **Settings → Memory & Files** anytime:

- Read every note Astra has saved about your preferences, projects, and reminders.
- **Pin** important facts so she always keeps them in mind, or **edit** anything she misheard.
- Click **Why?** on any memory to see when and where she learned it.
- Delete individual memories, click **Forget Last Turn** in chat, or wipe everything with **Forget
  them all…**.

### Save Your Recovery Key (Important!)

Because all your chats, notes, and settings are encrypted on your computer, Settings shows a
one-time **Recovery Key (`ANRK1-...`)** on first setup. Write it down or save it in a password
manager — if you ever reinstall your OS or move to a new computer, that key unlocks your data.

For extra peace of mind, **Settings → Sovereign Recovery** also lets you:

- Export an encrypted backup bundle (`.anprof` or quantum-safe `.anlife`) to move Astra to a new
  PC.
- Split your vault recovery key into printable paper word lists (**SLIP-0039 Recovery Shards**),
  for example keeping one copy at home and sharing backup copies with trusted family members.

---

## Step 7: Common Questions & Troubleshooting

### "Astra is taking a long time to reply."

- Your computer may be running a brain larger than your graphics card memory. Open **Settings →
  Brain & Performance** and switch one tier smaller (for example, **Large → Standard**, or
  **Standard → Small**).
- If a game or video editor is open, Astra automatically yields graphics memory so your other app
  stays smooth.

### "My microphone isn't working."

- Check that your microphone is selected in your operating system's Sound settings and not muted.
- Open **Settings → Companion → Her voice and ears** and verify you allowed the voice-hearing
  helper model to download.
- On macOS and Windows, confirm Astra Navi has Microphone permission in System Settings.

### "Does Astra work without the internet?"

- **Yes!** Once your local brain (and any voice helpers you want) are downloaded, chat, voice,
  memory, reminders, file tools, and local workflows all work completely offline. You can also
  toggle **Offline Mode** in Settings anytime.

### "Will Astra ever use ChatGPT, Claude, or Gemini without telling me?"

- **Never.** Cloud providers are completely **Off by default**. Even if you choose to add an API
  key later, Astra asks your permission before sending anything off your PC, hides private/excluded
  folders automatically, and shows a clear off-machine badge on screen.

### "How do I move Astra to a new computer?"

1. On your old PC, open **Settings → Memory & Files** (or **Sovereign Recovery**) and export an
   encrypted backup (`.anprof` or `.anlife`) with a passphrase you remember.
2. Copy that single backup file to your new PC (USB drive, local network, etc.).
3. Install Astra Navi on your new PC and choose **Restore Backup** in Settings.

### "How do I uninstall Astra Navi cleanly?"

- Uninstall the app like any normal Windows, macOS, or Linux application.
- If you also want to delete all saved memories and downloaded AI models, remove your local data
  folder:
  - **Linux:** `~/.local/share/astra-navi/`
  - **Windows:** `%USERPROFILE%\.local\share\astra-navi\`
  - **macOS:** `~/Library/Application Support/astra-navi/` (or `~/.local/share/astra-navi/`)

---

**Ready to see everything else Astra can do?** Head over to the
**[Full Capabilities Guide](CAPABILITIES.md)**, or dive under the hood in
**[How It Works](HOW_IT_WORKS.md)**.
