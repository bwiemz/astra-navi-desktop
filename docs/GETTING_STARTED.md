# Getting Started with Astra Navi Desktop

Welcome! This illustrated, step-by-step guide is written for **everyone** — no coding, command
line, or AI experience needed. By the end of this page, you will have Astra Navi installed, talking
with you on your desktop, and optionally paired with your phone.

> **Public Beta Notice:** Astra Navi Desktop is currently in active public beta (`pre-release`).
> Releases on GitHub are signed beta builds that are regularly improved.
>
> **Looking for deeper feature breakdowns or technical details?**
> - See **[Full Capabilities](CAPABILITIES.md)** for everything Astra can do.
> - See **[How It Works](HOW_IT_WORKS.md)** for architecture, benchmarks, security internals, and CLI
>   commands.

---

## Before You Start: Space, Memory & Download Time

The desktop app installer is roughly **300–670 MB** (~1–1.5 GB installed). On first run, Astra
downloads one local AI brain tailored to your computer:

| Computer Type | Min RAM | Graphics Card | Free Disk Space | Brain Download & Typical Time (100 Mbps) |
| --- | --- | --- | --- | --- |
| **Everyday Laptop / Older PC** | 8 GB *(16 GB rec.)* | Not required *(or 6–8 GB GPU)* | **~6 GB free** | **Small** (~2.7 GB, **~4 min**) |
| **Modern Gaming PC** | 16 GB | 12–16 GB GPU | **~10 GB free** | **Standard** (~5.7 GB, **~8 min**) |
| **High-End PC / Workstation** | 32 GB | 24–32+ GB GPU | **~22 GB free** | **Large** (~16.6 GB, **~22 min**) |

Optional helpers (local voice, hearing, screen description, memory search) add up to **~1.2 GB**
total only if you turn them on later. Downloads can be paused and resumed at any time.

---

## Step 1: Download and Install Astra Navi

Go to the [Astra Navi Releases page](https://github.com/bwiemz/astra-navi-desktop/releases), open
the latest beta release, scroll to **Assets**, and download the file for your computer.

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

## Step 2: Walk Through Guided Setup

When Astra Navi opens for the first time, the 4-step **Guided Setup** wizard takes under a minute
to pick your preferences (plus your one-time brain download):

![Set-up, step 1 of 4: Astra suggests the standard brain, 5.7 GB from Hugging Face, with 14 GB free, and a Download her brain button](media/guide-wizard.png)

### 1. A brain

- Astra looks at your graphics card, memory and free disk space and suggests one brain (**Small**,
  **Standard**, or **Large**), with its exact size and the space that is left.
- **Download her brain** starts it. Nothing is downloaded before that, and you can **Pause** and
  **Go on** anytime.
- **Let me talk sooner:** on a computer that suits a larger brain, a small one can come first
  (2.7 GB more). She answers with it while the better one downloads, and changes over by herself.
- **Already use Ollama or LM Studio?** Under **More options**, **Look for them** finds local models
  on your computer. Another brain size and a first look at her 3D picture are there as well.

### 2. Her look

- Astra Navi comes with her own 3D character. **Bring my own character…** takes a VRoid Studio
  (`.vrm`) or MMD (`.pmx`) model you own.
- Tell her what she should call you.

### 3. Her voice

- Pick your language and a voice; **Listen** plays a sample.
- **Listen for my name** lets Astra hear her name without the microphone button. It is off until
  you switch it on, and the sound is checked on your computer only.
- **Helper models and extras** lists the small models for hearing, her voice, seeing pictures and
  finding notes. Each one says its size, and is downloaded only after you allow that one.

### 4. Ready

- Astra checks her own safety rules, says whether she can answer already, and offers three things
  to try. Pick one, or press **Finish**.

You can press **Do this later** at any step. **Run set-up again**, at the bottom left of Settings,
goes on where you left it.

---

## Step 3: Everyday Ways to Use Astra

### Typing and Talking

- **Open Chat:** Click the speech-bubble icon next to Astra (or click directly on her) to open the
  Conversation drawer and input box.
- **Talk by Voice:** Click the **Microphone** button (or say *"Astra"* if you enabled the wake
  word). You can interrupt her naturally mid-sentence — say *"Stop talking and keep going"* to
  silence her voice without canceling a task, or *"Wait, change that to Tuesday"* to steer her.
- **Quick Controls:** Point at Astra to see four buttons above her head: **Quiet** (for one hour),
  **Hands off** (immediately stops all desktop actions), **Settings**, and **More**. Behind **More**
  are **Only show her**, **Let clicks go through her**, subtitles, her light and her moves.
- **What can I ask?** The message box shows examples that work with what you have set up: one about
  your day appears once you add a calendar, for instance. The **+** button
  adds files; you can also drop them on her or paste them.

### Everyday Prompts to Try

| What You Want | Example Prompt |
| --- | --- |
| **Save a quick list** | *"Save a 3-item grocery list (apples, coffee, oatmeal) to ~/Desktop/grocery-list.txt."* |
| **Remember a preference** | *"Remember that I'm vegetarian and prefer Celsius temperatures."* |
| **Quick reminder** | *"Remind me in 30 minutes to take the laundry out."* |
| **Summarize text** | *"Summarize the text on my clipboard into 3 bullet points."* |
| **Guided learning** | *"Show me how to turn on Dark Mode — guide me step by step, don't click for me."* |
| **Screen question** | *"What's on my screen right now? Explain this error message in plain English."* |

### Understanding the Ask-First Permission Card & One-Click Undo

Whenever Astra wants to create, edit, or delete a file — or run a system action — she pauses and
shows a **question card** before changing anything:

<img src="media/guide-ask-permission.png" alt="Her question before saving grocery-list.txt: what it touches, can it be undone, is anything sent, and the text of the new file" width="420">

1. **What it touches:** Which files or folders, and how many.
2. **Can it be undone?** Whether she keeps a copy first (so you can click **Undo**).
3. **Is anything sent?** Whether something leaves your PC, and where to. "Not by her" means that she
   sends nothing, but a program that syncs the folder, if you use one, takes the file along.
4. **Exactly what will run or change:** The whole text. **Allow once** only works after you have seen
   its end; **Don't allow** always works.

When she cannot tell one of these, the card says so instead of guessing.

Once you click **Allow once**, Astra completes the task and puts an **Undo** button under her
reply:

<img src="media/guide-task-done.png" alt="Her reply that the list is saved, with a button Undo grocery-list.txt" width="420">

---

## Step 4: Pick Your Comfort Level on the Settings Page

Open **Settings** anytime (from the system tray icon or the Settings button) and choose under
**Privacy & safety** how much she may do:

![Settings, page Privacy & safety: Just with you, Beside you and At the controls, with Just with you chosen](media/guide-settings-postures.png)

- **Just with you *(default)*:** Chat, voice, memory, and tools only when you ask. Watching the
  screen and hearing what your PC plays stay completely off.
- **Beside you:** She also knows which window you are in and hears what your PC plays. She still
  asks before she acts.
- **At the controls:** She also reads notifications and may work inside your programs. You are
  asked for each program.

You can change it in one click at any time. **Find a setting** (Ctrl+K) finds every setting by the
word you use for it; everything technical is under **Advanced**.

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
2. On your computer, open **Settings → Phone & devices**, switch on **Let my other devices talk to
   her** and press **Show a pairing code**. It works once, for five minutes.
3. **On Android:** Download `astra-navi.apk` from the
   [Releases page](https://github.com/bwiemz/astra-navi-desktop/releases), open the app, and scan
   the QR code.
4. **On iPhone, or in any browser:** Choose **iPhone, or any browser** above the code and scan it with
   your camera. The browser warns about a certificate it does not know: Astra made it herself. Go
   on only if its SHA-256 fingerprint ends in the characters Settings shows above the code. In
   Safari, **Share → Add to Home Screen** keeps her as an app.
5. Choose a name and a password under **Signing in on your phone**; the phone asks for them.

Your phone connects directly to your PC over encrypted local Wi-Fi — no cloud middleman.

---

## Step 6: Your Memories, Recovery Key & Backups

### Viewing, Editing, or Forgetting Memories

Open **Settings → Memory** anytime:

- Read every note Astra has saved about your preferences, projects, and reminders.
- **Pin** important facts so she always keeps them in mind, or **edit** anything she misheard.
- Click **Why?** on any memory to see when and where she learned it.
- Delete individual memories, click **Forget Last Turn** in chat, or wipe everything with **Forget
  them all…**.

### Save Your Recovery Key (Important!)

Because all your chats, notes, and settings are encrypted on your computer, Settings shows a
one-time **Recovery Key (`ANRK1-...`)** on first setup. Write it down or save it in a password
manager — if you ever reinstall your OS or move to a new computer, that key unlocks your data.

For extra peace of mind, **Settings → Updates & backup** makes an encrypted backup, and
**Advanced → Memory & sync** also lets you:

- Export an encrypted backup bundle (`.anprof` or quantum-safe `.anlife`) to move Astra to a new
  PC.
- Split your vault recovery key into printable paper word lists (**SLIP-0039 Recovery Shards**),
  for example keeping one copy at home and sharing backup copies with trusted family members.

---

## Step 7: Common Questions & Troubleshooting

### "Astra is taking a long time to reply."

- Your computer may be running a brain larger than your graphics card memory. Open **Settings →
  Brain & speed** and switch one tier smaller (for example, **Large → Standard**, or
  **Standard → Small**).
- If a game or video editor is open, Astra automatically yields graphics memory so your other app
  stays smooth.

### "My microphone isn't working."

- Check that your microphone is selected in your operating system's Sound settings and not muted.
- Open **Settings → Voice → Microphone and sound check**, and under **Brain & speed → Helper
  models** check that you allowed the models for hearing.
- On macOS and Windows, confirm Astra Navi has Microphone permission in System Settings.

### "Does Astra work without the internet?"

- **Yes!** Once your local brain (and any voice helpers you want) are downloaded, chat, voice,
  memory, reminders, file tools, and local workflows all work completely offline. You can also
  switch on **Stay offline** under **Settings → Privacy & safety** anytime.

### "Will Astra ever use ChatGPT, Claude, or Gemini without telling me?"

- **Never.** Cloud providers are completely **Off by default**. Even if you choose to add an API
  key later, Astra asks your permission before sending anything off your PC, hides private/excluded
  folders automatically, and shows a clear off-machine badge on screen.

### "How do I move Astra to a new computer?"

1. On your old PC, open **Settings → Updates & backup** and press **Make a backup…**. Lock the
   file with a password you remember.
2. Copy that single backup file to your new PC (USB drive, local network, etc.).
3. Install Astra Navi on your new PC and press **Restore a backup…** on the same page.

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
