<p align="center">
  <img src="src-tauri/icons/128x128.png" width="96" alt="whatRust app icon">
</p>

# whatRust

whatRust is a desktop app for WhatsApp Web, built with Rust and Tauri. It uses your system's webview and keeps each WhatsApp account signed in separately. This fork adds tools for catching up on chats, keeping track of replies, and answering directly from an alert.

[Install whatRust](#install-whatrust) · [What this fork adds](#what-this-fork-adds) · [What stays on your computer](#what-stays-on-your-computer) · [Build from source](#build-from-source)

## Install whatRust

These **0.7.23** installers are built from this fork. Pick the one for your computer.

| Your computer | Download |
| --- | --- |
| Windows 10 or 11, Intel or AMD | [Windows x64 installer](https://github.com/evdev/whatRust/raw/refs/heads/master/installers/whatRust_0.7.23_x64-setup.exe) |
| Windows 10 or 11, ARM64 | [Windows ARM64 installer](https://github.com/evdev/whatRust/raw/refs/heads/master/installers/whatRust_0.7.23_arm64-setup.exe) |
| Mac with Apple Silicon | [macOS disk image](https://github.com/evdev/whatRust/releases/download/v0.7.23/whatRust_0.7.23_aarch64.dmg) |

[SHA-256 checksums](installers/SHA256SUMS)

**Windows.** Run the installer over your existing copy to upgrade. You can also run this in PowerShell to let the script choose the installer for your CPU and verify its checksum before opening it.

```powershell
irm https://raw.githubusercontent.com/evdev/whatRust/master/install.ps1 | iex
```

The Windows wizard offers to install transcription tools. On x64 it downloads and tests Cohere Transcribe 2; on ARM64 it offers GenieX and Qwen3-ASR. Existing configurations are kept. For a silent install use `/S`, and add `/TRANSCRIBE` to include the optional tools. If you skip this step, run the installer again to add them later.

**macOS.** Open the disk image and drag whatRust into Applications. The app is unsigned. If macOS says the downloaded app is damaged, run the following in Terminal for this copy of whatRust, then open it again.

```bash
xattr -dr com.apple.quarantine /Applications/whatRust.app
```

**Linux.** Build this fork from source for the features described below. The original project also publishes Linux Flatpak, AppImage, `.deb`, and `.rpm` downloads. [Upstream releases](https://github.com/karem505/whatRust/releases/latest)

When whatRust opens, scan the QR code from **WhatsApp → Linked Devices → Link a Device** on your phone. The app keeps the login for next time.

## What this fork adds

### Open maps, dialers, email, and calendar events from messages

**Message actions** are on by default. You can turn them off in **Settings → Appearance → Message actions**. whatRust keeps WhatsApp's own message menus and copy actions available.

- **Addresses.** Click an underlined street address to open Google Maps in your default browser.
- **Phone numbers.** Click a number to open WhatsApp's usual menu. When whatRust recognizes it, **Open dialer** appears beside that menu and passes the number to your system's calling app.
- **Email addresses.** Select an email address in a message and right-click it. Choose **Compose email** beside WhatsApp's menu to open a draft in your default email app.
- **Dates and times.** On Windows and current macOS builds, click a date and time such as **December 4, 2026 at 3 PM**. The preview lets you edit the title, start, and end and check the time zone. Choose **Open in Calendar** to hand the event to the app your system uses for `.ics` files, or **Cancel** to close the preview. If the calendar app cannot be opened, you can choose **Save .ics**. Older macOS webviews show a **Calendar** button beside the message.

Recognition runs locally on visible messages and up to one chat viewport above and below. Calendar phrases follow your whatRust language setting (English or Brazilian Portuguese). Relative phrases such as “tomorrow at 3 PM” use the message's sent date when whatRust can read it. Dates without a clear time and ambiguous numeric dates stay as plain text.

### See the message and reply from the alert

Open **Settings → Notifications**, choose an account, and turn on alerts for the events you care about: a personal mention, a reply to one of your messages, a direct message, or a group `@everyone` tag. You can choose the sound and reply popup separately for each account, and use a custom sound. These alerts work in muted chats and while whatRust is in the foreground.

Use **Do not disturb** to pause whatRust notifications during a daily time window, including overnight hours. Turn off **Notification sound** to silence message alerts while keeping calls audible.

Choose the smiley beside the attachment button to add an emoji to your reply, or the smiley at the bottom right of the message to react to it. The picker includes categories, search, and frequently used emoji.

Choose **Mark as read** on a reply popup to mark its WhatsApp chat as read without opening it.

Switching to a WhatsApp chat closes its existing reply popups. New messages can still show popups while that chat is open.

On Windows and macOS, reply popups appear in the top-right corner of the display containing the foreground window. They float above other app windows and leave keyboard focus where it is until you interact with the popup.
Drag the title bar to move a popup, or drag an edge or corner to resize it.

### Pause other media

On macOS and Windows, **Settings → Notifications → Pause other media** is on by default. When you play a WhatsApp voice message or video, whatRust attempts to pause other supported players and resumes the same media after the voice messages finish or the video viewer closes. Pausing a voice message keeps the other media paused. Turning the setting off or quitting whatRust leaves paused players paused.

On macOS, when a playing app cannot be paused, whatRust may temporarily mute that app instead; its playback continues silently. When WhatsApp media finishes, or when the feature is turned off or whatRust exits, the app is unmuted. This fallback requires macOS 14.2 or later and may request **System Audio Recording** permission. It discards the audio without saving it. Apps that were already muted remain muted.

On Windows, the fallback can instead mute an individual active audio session when it cannot pause that player. It restores sessions it muted when WhatsApp media finishes, the feature is turned off, or whatRust exits; sessions that were already muted remain muted.

Coverage depends on whether the player exposes a controllable media session; some apps, browser tabs, or simultaneous sessions may not be controllable. On macOS, browser playback can also use Automation permission and the browser's **Allow JavaScript from Apple Events** setting. whatRust checks supported running browsers so it can find playing video even when it is muted; macOS may ask for permission when a browser is first checked. In Chrome the browser setting is under **View → Developer**; in Safari it is in the Develop menu, which can be shown in Safari's Advanced settings. This setting permits applications with Automation access to run scripts in browser pages. whatRust uses it to find and control playing audio and video elements.

macOS support uses the private MediaRemote interface and may be affected by system updates. The macOS integration uses the [Stop Please helper](https://github.com/chengandre/stop-please) and adapts browser handling from [SmartPause](https://github.com/yasinozmeen/smartpause). Both platforms adapt per-app mute handling from [minSolo](https://github.com/cbkow/minSolo); Windows media-session handling also adapts techniques from [rightkit-media-control](https://github.com/bogusyogi/rightkit). Their license notices are included with the app.

Messages from the same chat and account share a popup; other chats get separate popups. The popup shows who wrote each message and photo previews when available. Select an earlier message to reply to it or play its voice note. You can also read a voice transcript when transcription is enabled, or reply with text, a file, a photo, or a recorded voice note. **Open Chat** takes you to the conversation for that account. The popup replaces the ordinary notification for that message. Repeat reports of the same photo are filtered, and different photos are included separately.

### Transcribe voice notes and videos

In **Settings → Transcription**, turn on **Transcribe voice notes** to see the words under each note. New incoming and outgoing voice notes can start transcribing while whatRust is running, even before you open their chat. Enable **Transcribe videos** to add a **Transcribe** button to supported videos. By default whatRust transcribes the audio locally. The transcripts stay on this computer, separately for each account.

Needs Attention uses available voice transcripts to find items and to check whether later incoming or outgoing messages resolve them. Automatic clearing follows the Needs Attention settings. Transcripts used for these checks are sent to the configured Needs Attention provider.

- **Windows x64:** Select transcription tools during installation to download Cohere Transcribe 2 Nano. Computers with at least 24 GB of installed RAM can instead choose the full 2B model; setup tests DirectML and uses Nano if the full model cannot run on the GPU. The full model requires about 2.4 GB of downloads and several GB of free disk space; Nano requires about 0.4 GB of downloads. On computers with NVIDIA GPUs, setup also downloads approximately 1.8 GB of CUDA runtime packages and enables CUDA only if a model inference test succeeds. Model weights and runtime packages are checksum-verified. The decoder runs on the CPU; if CUDA fails, transcription retries with DirectML when available or on the CPU. Existing transcription configurations are kept when upgrading.
- **Windows ARM64:** Use the configured local Cohere Transcribe 2 bundle, or use **GenieX CLI** with **Qwen3-ASR 0.6B Q8** from Transcription settings. The GenieX setup requires a supported Snapdragon NPU and about 1.1 GiB for the model.
- **Other builds that use FluidVoice:** Run FluidVoice with its local API enabled. The default port is `47733`.

To use a cloud service instead, choose it under **Transcribe with**. Voice notes that arrive from then on are sent to that provider. Older ones show a **Transcribe** button and, like videos, are sent only when you press it. If a cloud service fails on a voice note, the note waits for **Try again**. Local transcription tries it again by itself, and stops once the note has failed twice. Recordings longer than four minutes are sent in parts. Save the API key in the field that appears there. **Test connection** sends a short built-in recording.

| Service | Models | Key or sign-in |
| --- | --- | --- |
| OpenRouter API | Qwen ASR 3.1 Flash, Cohere Transcribe 2, Cohere Transcribe 2 Nano, or any [transcription model ID](https://openrouter.ai/collections/speech-to-text-models) | Your OpenRouter key, shared with **AI provider** |
| OpenAI API | GPT Transcribe | Your OpenAI key, shared with **Needs Attention** |
| Gemini API | Gemini 3.5 Flash-Lite | Your Gemini key, shared with **AI provider** |
| Antigravity CLI | The lowest-cost Gemini model your account offers | Your CLI sign-in; needs a version that accepts audio |

Each service also accepts a custom model. Claude models do not take audio, and Codex takes it only with its largest model, so neither is offered.

To repair an existing Windows x64 transcription setup, change its model, or try CUDA after upgrading, rerun the installer and select both transcription tools and **Repair or replace existing transcription setup**. The prior configuration remains in place until the new setup succeeds.

For a local Windows ARM64 build, `%APPDATA%\com.karem.whatrust\cohere-asr.json` selects the prepared full 2B Cohere bundle. Set `bundle_dir` to the absolute directory containing the prepared `python/` runtime and `model/` from the [Cohere benchmark](scripts/cohere-asr-pilot.py). Set `qnn_encoder` to the stabilized encoder's filename within `model/encoder/`. The app tries QNN first and retries the same clip on CPU if the NPU worker or encoder fails. Transcription settings show which device the app is using.

The x64 setup downloads the pinned [Whisperian ONNX exports](https://huggingface.co/whisperian/cohere-transcribe-2.0-onnx) and an isolated Python runtime. DirectML can place unsupported operations on the CPU. Transcription settings show which model and device are configured.

Under **Settings → Transcription → AI provider**, choose Claude Code, Codex, or Antigravity CLI to translate transcripts and summarize messages, voice notes, or chats using your CLI sign-in. Sign in through the CLI first. These options require a native install. You can also select OpenRouter API, Gemini API, or Anthropic API and save an API key. You can choose separate models for translation and summaries. When you change the translation language, provider, or model, whatRust refreshes translations already on screen. To summarize a message or voice note, open its message menu and choose **Summarize** in the whatRust menu beside it. The summary appears beneath the message and is saved on this computer. Voice notes also require voice transcription to be enabled. Once you summarize a transcript, you can turn it into a to-do.

On Windows, whatRust can find the CLI bundled with the installed Codex desktop app if it cannot find a standalone Codex CLI. The same discovery works for a Codex stand-in.

### Search voice and video transcripts

Type in the regular chat search box and choose **Transcripts** below it to search saved voice-note and video transcripts for the active account. You can also open transcript search with **Ctrl+Alt+F** (**Cmd+Option+F** on Mac). Select a match to jump to the original message. Search runs locally and includes existing saved transcripts.

### Catch up on a chat

To catch up on a chat, click **Summarize** beside WhatsApp’s unread messages marker. It appears when you missed two or more messages. In a WhatsApp Business account, WhatsApp may not show that marker, so whatRust adds its own line, at the top of the chat unless the first missed message is already on screen. The chat scrolls to the end, where the summary shows up.

For any other period, open the chat header menu and choose **Create summary**. Enter a number of **Hours** or **Days** (both start at 1), then select that unit. The result appears under the newest message it covers. It includes existing voice note and video transcripts where available. If the available history or the selected model's context limit shortens the range, the summary shows the period actually covered. Every summary has the time it covers at the top.

The summary is a local card you can copy, refresh, or delete. Cancelling a refresh keeps the previous summary. whatRust asks before sending chat text to the provider the first time. You can revoke access in **Settings → Transcription → Chat summaries**.

### Read a news channel or group like a feed

Open a channel or group that only sends news, open its header menu, and choose **Read as news**. From then on, clicking that chat shows a list of stories instead of the conversation. Each story has its own read mark, kept on this computer, so opening the chat on your phone does not clear your list.

- Filter by **Unread**, **All**, **Read**, or **Saved**, search the stories, and switch between titles only, magazine, cards, and expanded. **Mark all read** has an **Undo**.
- In **Unread** and **Saved**, click **Newest first** to switch to **Oldest first** and read the news in the order it happened. Each chat remembers your choice.
- **Expanded** shows every story in full. Stories are marked as read as you scroll past them. Turn that off in the reader's **⋮** menu.
- In the other views, open a story to read it on its own page. **J** and **K** move between stories, **M** toggles the read mark, **S** saves, and **Esc** goes back.
- **Copy message**, **Share by email**, and **Forward on WhatsApp** work from each story. An email draft carries the text, without WhatsApp invite links. On a Mac it also takes the story's photo, video, or file, up to 25 MB: attached in Apple Mail and Outlook, and copied for you to paste with **⌘V** in Gmail and other mail apps. On Windows and Linux, attach it yourself.
- **Listen** at the top of a story reads it aloud with the best voice installed for its language. The player moves 15 seconds back or forward, goes to the next or previous story and marks it as read, changes speed and voice, and can continue to the next story by itself. The headline and picture also appear in the system's media controls, with the media keys. Speech is made on this computer. On a Mac, Premium and Enhanced voices downloaded in **System Settings → Accessibility → Spoken Content** are used first; Apple does not let other apps use the Siri voices. On Linux, install `espeak-ng`. Listening stops when you leave the reader.
- Saving a story also stars the message in WhatsApp, and starring it on your phone saves it here.
- Click the pop-out button at the top of the reader to give it its own window, and keep using other chats beside it. News chats you click then open in that window. The same button puts the reader back, and the window opens next time where you left it.
- Opening a news chat clears WhatsApp's own count and sends read receipts, as opening any chat does. Your read marks for each story are separate. Turn that off in the reader's **⋮** menu, where you can also stop reading the chat as news.
- **Chat view** switches to the ordinary conversation.

### Keep track of who owes a reply

Right-click a message and choose **Add to To-Do**, **Waiting on them**, or **I owe a reply**. To-dos can have due dates, reminders, priorities, and repeats. Reply watches live in the separate **Replies** view. They can clear when the expected person sends a later message in that chat, and you can also clear them yourself.

Open **To-Do** or **Replies** near the account switcher to see what's outstanding and jump back to the message. Each account has its own lists. Reminders can fire while whatRust is in the tray. If the app was closed when a reminder came due, you'll see it next time you open the app.

Daily and weekly reminders follow the computer's local clock. If a daylight saving change skips the selected time, that occurrence moves forward by the size of the clock change; later occurrences return to the selected time.

**Settings → Appearance → Star task and follow-up messages** puts new message-linked tasks and follow-ups in WhatsApp's starred messages. whatRust removes stars it added when those items close.

### Schedule a message

Click the clock beside **Send** to schedule a draft. Use **+** to pick files and preview photos, videos, and supported PDFs before scheduling. The microphone records a voice note of up to two minutes. If whatRust cannot verify the files in WhatsApp’s attachment preview, select them again in the scheduling dialog. Choose a one-time send or a repeat in days, weeks, months, or years. A repeat keeps the time zone saved with it and can end on a date or after a set number of successful sends. Open **Scheduled messages** below **Create summary** in a chat’s menu for that conversation, or below **Replies** in the sidebar for the entire account.

Schedules and attachment copies stay on this computer across restarts. whatRust can deliver through its connected WhatsApp session while open or in the tray. If a send comes due while the app is closed or the session is unavailable, whatRust asks you to send or skip it when you return. For repeats, the review shows the latest missed send.

### Let the stand-in answer while you're away

Turn on **Allow stand-in** in **Settings → Stand-in**, then enable it from the header of an individual chat. Each chat starts off. You can write general instructions for how you like to reply and add notes for that particular conversation. In each chat, choose an AI reply or a canned reply using the shared default or a custom message. Edit the default in Stand-in settings. Canned replies are sent at most once every two hours per chat; messages arriving during that interval do not trigger a later reply. You can also restrict canned replies in each chat to a daily window in your computer’s local time, including overnight windows. Messages received outside that window are not answered later.

Stand-in rules are bound to the WhatsApp login in that profile. If the login changes, the rules are paused until you review each chat's saved instructions and resume it. Rules created before login binding are also paused once for review.

The stand-in can search available chat history and transcripts. It pauses when you reply yourself and can stay quiet and alert you when it isn't sure what to say. You can set a reply delay and hourly limit. Messages it sends are marked in the conversation. If delivery cannot be confirmed, the stand-in pauses that chat; check the conversation before resuming to avoid sending a duplicate. When the app starts, it checks for recent replies before answering anything that came in while it was opening.

Use the saved provider API key, a signed-in Claude Code, Grok, Codex, or Antigravity CLI, a Hermes service on your private network, or Grok Bot. The CLI options require a native install. For Hermes and Grok Bot, the per-chat tool choices are instructions to the agent, not enforced permissions. Configure tool permissions in the agent itself; it may still use its available tools or act separately. whatRust sends its selected reply through the linked WhatsApp session. The stand-in runs only while whatRust is open and the computer is awake.

### Accounts, language, and everyday use

- **Accounts.** Add, rename, reorder, remove, or pick the account that opens first in **Settings → Accounts**. Accounts have separate logins. whatRust loads the startup account first and opens other accounts when you switch to them or when a scheduled message needs them. With more than one account, use **Ctrl+1** through **Ctrl+9** (**Cmd** on Mac) to switch by position. In single-window mode, the title shows other accounts with unread chats, and Windows 11 uses an account-coloured border. Multiple accounts on macOS require macOS 14 or later. Removing an account also removes its saved summaries, transcripts, news stories, to-dos, and stand-in files.
- **Sleep unused accounts.** In single-window mode, choose an idle period under **Settings → Appearance → Sleep unused accounts** to free memory used by background accounts. A sleeping account resumes when opened and receives no notifications while asleep.
- **English by default.** Settings and the whatRust interface open in English by default. Brazilian Portuguese is available under **Settings → Appearance → Language**, and an existing choice is kept. The language for transcript translation is separate.
- **Source device.** The icon next to a message's timestamp can suggest Apple, Android, or a computer when the message ID gives a clue. You can turn it off under **Settings → Appearance**.
- **WhatsApp header.** On Windows and in single-window mode, use **Settings → Appearance → whatRust controls in WhatsApp's header** to choose whether the account switcher and settings button appear inside WhatsApp. You can also hide WhatsApp's desktop-app promotions in Appearance.
- **Fewer interruptions.** If WhatsApp goes offline or may have stopped syncing after sleep, a small button above the sidebar’s Media icon and the tray offer **Reconnect**. The tray indicates whether an account is offline or needs its sync checked. Connection recovery can also reload WhatsApp when its own Reconnect control gets stuck. **Messages that arrived while the app was offline are recovered when it comes back:** whatRust remembers where it had got to, and after reconnect keeps re-reading the conversations that moved (for a couple of minutes, because WhatsApp writes history after the page reloads). A chat whose unread count grew but whose messages are not in the store yet is named in that summary; whatRust does not open it, because opening it marks it read. The whole gap is one summary, not one alert per message. The app keeps opened accounts connected while hidden in the tray. On macOS, whatRust can import an existing WebKit key once to avoid repeated login keychain prompts.

## What stays on your computer

Transcription audio is processed locally unless you choose a cloud service under **Settings → Transcription → Transcribe with**. The resulting transcripts, saved summaries, news stories and their read marks, to-dos, reply watches, and stand-in instructions are stored on this computer. A saved chat summary is a card inside whatRust and won't appear on your phone or in the conversation.

Message actions read text locally. When you open an address or start a call, email, or calendar event, whatRust passes the corresponding details to the selected app or service. Calendar exports contain the reviewed title and times, without the chat transcript or invitees.

Translation sends the transcript text to your chosen provider. Summarizing a message or voice note sends its text or transcript to that provider. Summarizing a chat sends the text for the selected range, including other people's messages and any available transcripts in that range. The stand-in sends the context it uses to the backend you choose. A signed-in CLI uses its own account, and a connected agent may retain chat context or use tools according to its settings. Only enable these features in chats whose content you're comfortable sharing with that service.

## Desktop features and platform notes

- The tray shows the combined unread count. You can keep whatRust in the tray when you close its window, launch it at startup, and show or hide it with **Ctrl/Cmd+Shift+W**. On Wayland, set a desktop shortcut for `whatrust --toggle`. For Flatpak, use `flatpak run io.github.karem505.whatRust --toggle`.
- **Settings → Security** offers a password and, where supported, biometric unlock. You can lock on launch, on demand, when hiding to the tray, or after idle time. App lock protects access to the window. Use your operating system's disk encryption to protect data on disk.
- Drag files into a conversation to attach them. On Linux, you can also paste copied files, images, and screenshots into a chat. Download notices offer **Open** or **Show in folder**, and you can choose your download folder, app icon, and interface size in Settings. Ordinary web links open in your browser, and `whatsapp://` links can open a chat in whatRust.

  On Windows, choose **whatRust** for the WhatsApp protocol in **Settings → Apps → Default apps** if another app currently handles it. On macOS, the installed app declares the same protocol; the system determines which registered app opens it. Browser prompts typically show the current system handler rather than a list of every installed app. WhatsApp web links such as `wa.me` and group invitations open in the browser first; their **Open app** action uses the system's `whatsapp://` handler.
- In **Settings → Storage**, select an account and choose **Review local media**. Browse photos, videos, and voice messages cached on this computer. Play voice messages on their cards, or open photos and videos for a larger preview. Use **Open in chat** if a local preview is unavailable. Filter by date, type, or size and check your selection in **Review selected** before removing local copies. **Weekly cleanup** lets you save an age and media types for that account. Overdue runs wait until the account is open in whatRust. Cleanup keeps your chat messages. Copies you saved in your download folder are managed separately.
- **Settings → Network** supports HTTP and SOCKS5 proxies. Restart after changing the proxy. Proxies that require credentials need a local relay.
- Voice messages are supported. Voice and video calls work on Windows and macOS when WhatsApp enables browser calling for your account. Both call types were verified in this fork’s 0.6.16 Windows ARM64 test build. Screen sharing during calls also works on Windows. Choose **Move to New Window** during a call to open it in a movable, resizable window. Linux builds do not currently support calls. Press **Ctrl/Cmd+Shift+P** to open the privacy blur controls before sharing your screen.
- WhatsApp’s Acrobat-powered PDF tools work in whatRust on Windows, subject to WhatsApp’s feature availability.
- Settings → Updates checks this fork's GitHub releases and can download and verify updates automatically. On Windows, restart and install the staged update when prompted. Source builds and some package-managed installations must be updated manually. Existing builds without this feature need to be installed again once.
- The updater requires a published GitHub release with the installer for your platform and a matching `SHA256SUMS` file. Pushing commits alone does not publish an update; run the release workflow with the version tag to build and publish one.
- After checking for updates, choose **Reinstall this version** to download the current release again when its files have been replaced without changing the version. MSI installations need to be reinstalled manually.

whatRust uses WebView2 on Windows, WKWebView on macOS, and WebKitGTK on Linux. The Linux build needs WebKitGTK 2.46.1 or newer for WhatsApp's QR login. The macOS build targets Apple Silicon and requires macOS 12.1 or newer.

## Video and screenshots

The upstream demo shows the app layout, account windows, and privacy blur. [Watch the demo](docs/media/whatrust-video.mp4)

| WhatsApp with privacy blur | Privacy blur controls |
| --- | --- |
| ![WhatsApp Web in whatRust with chats blurred](docs/media/main.jpg) | ![Controls for choosing what to blur](docs/media/privacy-blur.jpg) |

## Settings backup

Settings → Appearance can save and restore upstream and fork preferences and the account list, including each account's notification switch. If account IDs in a backup already exist locally, choose whether to update those accounts or create separate accounts; matching IDs can refer to different accounts on different computers. Chat summary approval, custom alert sound files, credentials, logins, chats, scheduled messages and transcripts stay on this computer. Restored new accounts require a QR login after restarting. The local download folder, icon and alert sounds stay unchanged.

## Build from source

Clone this fork and install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your operating system. For Linux, the project's build dependencies are listed in the [check workflow](.github/workflows/check.yml).

```bash
git clone https://github.com/evdev/whatRust.git
cd whatRust
cargo install tauri-cli --version "^2.0" --locked
cargo tauri dev
```

Run `cargo tauri build` to package the app. See the [installer notes](installers/README.md) for how this fork publishes its downloads.

## Credits and license

This is a fork of [karem505/whatRust](https://github.com/karem505/whatRust). You can [support the original developer](https://github.com/sponsors/karem505) or [report an issue with this fork](https://github.com/evdev/whatRust/issues).

whatRust is independent of WhatsApp and Meta. It runs the official WhatsApp Web interface inside the desktop app. The code is available under the [MIT License](LICENSE).
