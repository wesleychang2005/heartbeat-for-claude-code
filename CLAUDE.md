# Setting up Heartbeat on this computer

You are installing Heartbeat for the person who opened this folder. Work through these steps in order. Say in one plain line what each step will do before you do it. Run the commands yourself; the person should not need to type any.

Never open, print or copy `state/device.json`, `state/telegram.json` or `state/telegram-token.txt`. They hold private tokens.

There are two ways to connect, and step 3 depends on which one the person wants:

- **Hosted** (two clicks, no bot to build): they have a connect code from their Heartbeat page at club.reinventing.ai. Use step 3.
- **Standalone** (their own Telegram bot, no club account): they have no connect code. Use step 3S instead of step 3.

If they have no connect code and have not said which they want, say in two lines what each takes: hosted is a code from club.reinventing.ai/heartbeat and nothing else; standalone means creating a Telegram bot with BotFather and saving its token in a file. Then ask.

## 1. Check the computer

Run `node install.mjs check`.

- If `node` is not found, or it is older than 18, ask the person to install the current version from nodejs.org, then continue. Do not install it for them without asking.
- Heartbeat runs on **Windows** (Claude desktop app) and **macOS** (installed Claude Code CLI). On any other system, say so and stop.
- On Windows: if "Claude desktop app" says NO, say so and stop.
- On macOS: if "Claude Code CLI" says NO, ask the person to install and authenticate Claude Code CLI (`claude auth` or `ANTHROPIC_API_KEY`) and stop.

## 2. Install the files

Run `node install.mjs files` (or preview first with `node install.mjs files --dry-run`). The program now lives in the `Heartbeat` folder in the person's user folder (`~/Heartbeat` on macOS, `%USERPROFILE%\Heartbeat` on Windows). Existing files in `state` are preserved; on macOS `state/` is set to `0700` and config/credential files to `0600`. Run `node install.mjs status` any time for a safe summary (it never prints tokens). Run the remaining commands from the Heartbeat folder.

## 3. Connect to the club account

The person's message holds a connect code like `ABCD-1234`. If it does not, ask them to get one from the Heartbeat page in their club account (Software library, Heartbeat). Run `node connect.mjs <CODE>`. A code lasts 10 minutes and works once.

## 3S. Connect to their own Telegram bot (standalone only)

If the bot token is already saved securely outside the workspace:
1. Inspect candidate private chats (read-only: `getMe` + `getUpdates` only, no writes or webhook deletion): `node telegram-setup.mjs --token-file /abs/path/to/token --inspect`
2. Bind the verified private chat ID (stores only the `tokenFile` path reference in `state/telegram.json`, never copies or deletes the external token file): `node telegram-setup.mjs --token-file /abs/path/to/token --chat-id <CHAT_ID>`

Legacy flow (token inside `state/telegram-token.txt`):
1. Ask them to open @BotFather in Telegram, send `/newbot`, and answer its two questions.
2. Ask them to save the token BotFather gives them, alone, in a text file named `telegram-token.txt` inside the Heartbeat `state` folder. Tell them not to paste the token into this chat. If they paste it anyway, tell them to revoke it in BotFather (`/revoke`), make a new one, and save it in the file themselves.
3. Ask them to open their new bot in Telegram and press Start.
4. Run `node telegram-setup.mjs`. It checks the token, waits for their Start message, saves the connection and deletes the token file.

In standalone mode, "Start work by message" is the `workByMessage` setting in `state/config.json`. It is off until they ask for it. Every plain message starts a new session; follow ups into running work, and the two click setup, are the hosted version.

## 4. Start the listener

- **Windows**: Explain first: this adds one small file to the Windows Startup folder so Heartbeat can hear your replies after you sign in, and one Windows task named "Heartbeat Listener Watchdog" that checks once a minute and restarts the listener if it has stopped. Ask for a yes. Then run `node install.mjs autostart`.
- **macOS**: Explain first: `node install.mjs autostart` generates an opt-in LaunchAgent plist (`~/Library/LaunchAgents/ai.heartbeat.listener.plist`) for the background listener only (`KeepAlive` with fixed absolute `node` and `claude` paths, no check-in schedule) and does **not** enable it automatically. To enable it, the user runs the printed `launchctl bootstrap` command themselves, or runs `node listener.mjs` in a terminal. Never run `launchctl bootstrap` without explicit user consent.

## 5. Check-ins

- **Windows**: Explain first: a scheduled task reads what your sessions did and writes you a short brief. It uses your Claude plan every time it runs. Ask how often they want it. Suggest every 30 minutes from 7 AM to 10 PM, cron `7,37 7-22 * * *`; hourly uses about half as much. Read `routine.md`, replace `{{HOME_DIR}}` with the full path of the Heartbeat folder, and create a scheduled task named `heartbeat-check-in` with that text, on a Sonnet model.
- **macOS**: Do **not** create a cron job, launchd timer, or provider scheduled task. Instead, use the one-shot runner `node check-in.mjs` (preview with `node check-in.mjs --dry-run`, or prepare digest context for an OpenBot routine with `node check-in.mjs --prepare`) whenever an external orchestrator or the user triggers a check-in.

It starts in shadow mode: briefs are written to `state/brief-latest.md` and nothing is sent.

## 6. Choose the folder for new work

- **Windows**: Ask which folder new work from their phone should open in. It must already appear in the desktop app's recent folders. Put its name, exactly as the app shows it, in `state/config.json` under `direct.folder`.
- **macOS**: Ask for the **full absolute path** to an existing project directory (for example `/Users/name/Projects/app`). Ambiguous folder names and `~` are rejected by the CLI backend. Put that absolute path in `state/config.json` under `direct.folder`.

Then tell them, in these words or close to them:

- **Windows**: Sessions started from your phone run under the permission mode your app is set to. The limits Heartbeat gives each session are instructions, not a lock. Do not leave the app in a mode that skips all permission prompts.
- **macOS**: Non-interactive CLI sessions have no unattended permission prompts. Heartbeat enforces explicit tool permissions (`--permission-mode dontAsk`, `--permission-prompts none`, explicit `--tools`, `--allowed-tools`, and `--disallowed-tools`) and never bypasses permissions. Any tool not explicitly allowed in `state/config.json` under `cli` is denied automatically, and CLI runs use your Claude CLI subscription or API billing.
- If you never want a push or a deploy to be approved by message, say so and I will set `deployByMessage` to false in `state/config.json`.

## 7. Goals and Ambitious mode

Every setup asks for goals. Ambitious mode is their choice.

1. Run `node ambition.mjs goals`. It creates `state/goals.md`.
2. Ask for their goals in their own words, one question at a time: what they are building and what finished looks like (the project goal), then who it is for and how they plan to reach them (the go to market goal). Either may be left out, and they may add others. Write each under its own `## ` heading in `state/goals.md`, in their words, replacing the lines in brackets. Keep a heading to 20 characters or fewer. If a goal's work lives in a folder other than the one from step 6, put that folder's name, exactly as the app shows it, on that goal's `Folder:` line.
3. Ask whether there is anything they never want suggested and list it under `## Do not suggest`.
4. Ask, in these words or close to them: "Do you want Ambitious mode on? With it, Heartbeat suggests 1 to 3 next steps toward your goals, 1 to 3 times a day, each with a Start button. Nothing starts until you press Start. It uses your Claude plan on each of those runs." On a no, leave it off and go to step 8; the goals are kept for later.
5. On a yes, ask at what times they want suggestions, 1 to 3 times a day. Run `node ambition.mjs on --times 09:00,15:00` with their times on a 24 hour clock. A time is served by the first check in at or after it, so with a check in every 30 minutes the suggestions arrive within 30 minutes of the time.
6. Run `node ambition.mjs status` and read it back to them. The first suggestions arrive at the next time they chose, once Heartbeat is live (step 8).

If Ambitious mode is on, tell them, in these words or close to them:

- Nothing is suggested twice. A suggestion you skip is not offered again for 14 days.
- A suggestion starts work only when you press Start, and that session has the same limits as every other: it cannot spend, post, message other people, or change settings, ad accounts, scheduled tasks or credentials.
- Your goals stay in a file on this computer. Say "Update my Heartbeat goals" here any time.
- To turn it off, say "Turn off Ambitious mode" here (`node ambition.mjs off`; the goals are kept). To turn it on later, say "Turn on Ambitious mode" here. It cannot be turned on or off by message.

## 8. Prove it

1. Run the check in once and show them `state/brief-latest.md`.
2. Ask whether to switch to live. Only on a yes, set `"mode": "live"` in `state/config.json`.
3. Ask them to turn on "Start work by message" (hosted: on the Heartbeat page; standalone: on their yes, set `"workByMessage": true` in `state/config.json`) and send: "Make a file called hello.txt that says it works". A new session should open within a minute.

If it does not, read `state/listener.alive` (rewritten every 10 seconds while the listener is healthy, with the time of its last good poll), then `state/listener.log` and `state/watchdog.log`, and say what they show. If the club says the computer is off or asleep while it is on, the listener is not polling: those three files say why.

## Updating

Download the newest package (from the Heartbeat page, or from GitHub for the open source version), open it, and run steps 2 and 4. Settings in `state` are kept. If `state/goals.md` does not exist yet, run step 7. Then replace the text of the `heartbeat-check-in` scheduled task with the new `routine.md` (with `{{HOME_DIR}}` filled in as in step 5), because the task holds its own copy. `CHANGELOG.md` says what changed.

## Removing

Run `node install.mjs stop` (on Windows it also removes the watchdog task; on macOS it boots out an owned loaded LaunchAgent via `launchctl bootout` before stopping only this Heartbeat's listener and removing only its own plist), delete any `heartbeat-check-in` scheduled task (Windows) or external routine, and remove the computer on the Heartbeat page.
