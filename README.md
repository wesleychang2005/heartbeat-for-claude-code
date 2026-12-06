<h1 align="center">Heartbeat for Claude Code — macOS-compatible fork</h1>

<h3 align="center">Claude Code comes to life. It messages you first.</h3>
<p align="center">It tells you what finished, what needs you and the next step worth doing.<br>Reply from your phone and a real session starts on your computer.</p>

> **Fork notice:** [`wesleychang2005/heartbeat-for-claude-code`](https://github.com/wesleychang2005/heartbeat-for-claude-code) is an independent community fork of [`markfulton/heartbeat-for-claude-code`](https://github.com/markfulton/heartbeat-for-claude-code) adding standalone macOS support via the Claude Code CLI. The upstream MIT license and copyright attribution are retained. The upstream hosted service linked in the original documentation below is **not** maintained or tested by this fork.

<p align="center">
  <a href="#standalone-macos-setup"><strong>Standalone macOS setup</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#testing--verification"><strong>Run tests</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#run-it-yourself"><strong>Upstream self-host steps</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="https://github.com/markfulton/heartbeat-for-claude-code"><strong>Upstream repo</strong></a>
</p>

<p align="center">
  <img alt="MIT license" src="https://img.shields.io/badge/License-MIT-3FB950?style=flat-square">
  <img alt="Works with Claude Code" src="https://img.shields.io/badge/Claude_Code-desktop_%2B_CLI-D97757?style=flat-square&logo=anthropic&logoColor=white">
  <img alt="Telegram" src="https://img.shields.io/badge/Telegram-ready-26A5E4?style=flat-square&logo=telegram&logoColor=white">
  <img alt="Windows and macOS" src="https://img.shields.io/badge/macOS_CLI_%2B_Windows-ready-2B2B2B?style=flat-square">
</p>

## Standalone macOS setup

This fork adds a standalone macOS backend powered by the **Claude Code CLI** (`claude -p --output-format json`) with no Claude Desktop GUI automation.

### Requirements (macOS)

- **macOS** with **Node.js 18+** and **Telegram** on your phone (with your own bot from `@BotFather`).
- A **recent Claude Code CLI (`claude`)** authenticated via your Claude subscription (`claude auth`) or `ANTHROPIC_API_KEY` that supports the isolation and permission flags used by this fork:
  - `--restricted`
  - `--strict-mcp-config`
  - `--safe-mode`
  - `--permission-prompts`
- **Compatibility note:** Tested locally on **Apple Silicon macOS** with **Claude Code CLI `2.1.337`**. Older Claude Code CLI versions that lack these flags will fail validation or invocation; this fork does not claim compatibility with older CLI releases.

### Quick setup & stop commands

Clone this fork and enter the repository directory first:

```bash
git clone https://github.com/wesleychang2005/heartbeat-for-claude-code.git
cd heartbeat-for-claude-code
```

Then install into `~/Heartbeat` and switch into `~/Heartbeat` before configuring or running `telegram-setup.mjs` and `check-in.mjs` so they use the installed runtime and `state/` directory:

```bash
node install.mjs check                  # verify macOS, Node 18+, and installed Claude Code CLI
node install.mjs files --dry-run        # preview exact files and state permissions without writing
node install.mjs files                  # install files into ~/Heartbeat (0700 state/, 0600 config.json; preserves existing state)
cd ~/Heartbeat                          # use the installed runtime/state rather than the clone directory
node install.mjs configure --mode live --work-by-message true --folder /abs/path/to/project --model sonnet --effort medium --check-in-model haiku --check-in-effort low
node install.mjs status                 # safe status overview (never prints tokens)
node telegram-setup.mjs --token-file /abs/path/to/telegram-token.txt --inspect
node telegram-setup.mjs --token-file /abs/path/to/telegram-token.txt --chat-id <CHAT_ID>
node smoke-session.mjs --folder /abs/path/to/project --file hello.txt --dry-run
node install.mjs autostart --dry-run    # preview opt-in LaunchAgent plist (KeepAlive listener only)
node install.mjs autostart              # generate LaunchAgent plist (does NOT enable it; prints launchctl bootstrap command)
node install.mjs stop                   # boots out owned loaded LaunchAgent first, then stops owned listener and removes plist
node check-in.mjs --dry-run             # preview one-shot check-in without launching Claude or changing state
node check-in.mjs --prepare             # run beat + ambition due once for an external orchestrator
node check-in.mjs                       # run one manual shell-free check-in
```

### Key macOS defaults & safety behavior

- **Safe initial state:** `state/config.json` starts in `"mode": "shadow"` with `"workByMessage": false`, with `0700` on `state/` directories and `0600` on `state/` config and credential files.
- **Work session tools restricted by default:** Non-interactive work sessions (`session-cli.mjs`) run with `--restricted`, `--strict-mcp-config`, `--safe-mode`, `--permission-mode dontAsk` (or `plan`/`acceptEdits`), and `--permission-prompts none`. Default work tools are limited to `Read`, `Glob`, `Grep`, `Edit`, and `Write` (no Bash/shell by default, and permission bypass flags are rejected). `direct.folder` must be an existing absolute directory path.
- **Manual check-ins with shell-free deterministic delivery (no schedules by default):** This fork creates **no autonomous schedules by default** (no cron, no launchd timer, no background check-in schedule). Running `node check-in.mjs` executes a single shell-free pipeline: trusted Node subprocesses gather `beat.mjs` and `ambition.mjs` outputs as data, one isolated **Read/Write-only** Claude CLI session writes a fresh `state/brief-latest.md`, the runner verifies the updated file and delivers deterministically via `send-brief.mjs` (in `live` mode) or logs in `shadow` mode, and `state/last-beat.json` advances only after full success.
- **External token path references:** Passing `--token-file /abs/path/to/telegram-token.txt` to `telegram-setup.mjs` stores only the external file path reference in `state/telegram.json` instead of copying the token into `state/`. External token files are never deleted, and tokens are never printed.

### Testing & verification

Run the test suite with:

```bash
node --test
```

- **Tested on macOS:** Verified locally on Apple Silicon macOS with Claude Code CLI `2.1.337` (CLI session backend, install/status/stop flows, Telegram setup, manual check-in pipeline, and unit tests).
- **Windows regressions (offline only):** Windows code paths and scripts are covered by offline regression tests in `node --test`, not live execution; **no Windows machine was tested** by this fork.

---

<p align="center">
  <a href="https://club.reinventing.ai/heartbeat?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=hero-image"><img src="assets/hero.png" width="900" alt="Heartbeat for Claude Code: a Telegram chat where Claude Code reports two finished sessions, suggests the next step with Start and Skip buttons, and starts the work on the computer after a reply"></a>
</p>

## What Heartbeat does

Claude Code is good at work and silent about it. It waits at your desk until you come back and ask.

Heartbeat changes that:

- **It messages you first.** Through the day it reads what your sessions and scheduled routines did and sends a short brief to Telegram: what finished and what needs you.
- **It proposes the next step.** When there is a next step worth doing, it arrives with a Start button and a Skip button.
- **Ambitious mode works toward your goals.** Setup asks what you are building and how you plan to reach customers. With Ambitious mode on, Heartbeat suggests 1 to 3 next steps toward those goals, 1 to 3 times a day at the times you pick. Each one names the goal it serves.
- **Your reply starts real work.** A tap or a plain sentence starts a real session on your own computer—in the Claude desktop app on Windows, or via the Claude Code CLI on macOS—on your own Claude plan. A summary comes back to the same chat.
- **You stay in control.** Every session started from your phone is told not to spend money, post, message other people or change settings, and a push or a deploy waits for your reply.

## Two ways to run it

This repository is the part of Heartbeat that runs on your computer. It is open source under the MIT license and you can run it by itself.

Most people should not. The hosted version is the same program with the setup done for you and the smart half switched on.

| | **Heartbeat hosted** | **This repository, by itself** |
|---|---|---|
| Price | **$9 a month.** Month to month, cancel any time | Free |
| Setup | **Two clicks.** Link your computer and Telegram from your account | Create a Telegram bot with BotFather, save its token on your computer, connect it yourself |
| Time to first message | About five minutes | As long as the steps below take you |
| Bot to build, keys to keep | **None** | Your own bot and its token |
| Briefs on what finished and what needs you | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes |
| Start and Skip buttons | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes |
| Start new work with a plain sentence | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes |
| Ambitious mode: next steps toward your goals, up to 3 times a day | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> Yes |
| Understands what a sentence means: new work, a follow up, or a yes | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> **Yes** | <img src="assets/no.svg" width="16" height="16" alt="No" align="top"> No. Every message starts a new session |
| Follow ups go into the session already doing that job | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> **Yes** | <img src="assets/no.svg" width="16" height="16" alt="No" align="top"> No |
| Approve a proposed step in your own words, with an instruction added | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> **Yes** | Buttons only |
| Daily request limit and quiet hours managed for you | <img src="assets/yes.svg" width="16" height="16" alt="Yes" align="top"> **Yes** | A daily limit you set in a file |
| Text message | Coming soon | <img src="assets/no.svg" width="16" height="16" alt="No" align="top"> No |
| Help when a step fails | **Setup help by email** | The issues page here |

<p align="center">
  <a href="https://club.reinventing.ai/heartbeat?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=hosted-card#pricing"><img src="assets/hosted-card.png" width="380" alt="Heartbeat hosted, $9 a month: no bot to build and no keys to copy, it understands plain sentences, follow ups go into the session already doing that job, month to month, cancel any time"></a>
</p>

<p align="center">
  <a href="https://club.reinventing.ai/heartbeat?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=cta-hosted#pricing"><strong>Get Heartbeat hosted for $9 a month 👉🏼 club.reinventing.ai/heartbeat</strong></a>
</p>

Hosted Heartbeat is also included with Pro and Lifetime in [Agent Ops Club](https://club.reinventing.ai/pricing?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=included), next to the AI Employees it reports on.

## What you need (both ways)

- **Windows** (unchanged; offline regression-tested only in this fork): A Windows computer that is on and signed in, the Claude desktop app with a Claude plan that includes Claude Code (set to English), Node.js 18+, and Telegram on your phone. A locked screen holds new work for up to an hour.
- **macOS** (Claude Code CLI backend): A Mac with a **recent Claude Code CLI** (`claude`) supporting `--restricted`, `--strict-mcp-config`, `--safe-mode`, and `--permission-prompts` (tested locally on Apple Silicon with CLI `2.1.337`; older CLI versions without these flags are not supported), authenticated on your Claude subscription (`claude auth`) or `ANTHROPIC_API_KEY` billing, Node.js 18+, and Telegram on your phone. macOS does **not** use Claude Desktop GUI automation.

## macOS differences

| Area | Windows (unchanged) | macOS (CLI backend) |
|---|---|---|
| Session engine | Opens sessions in the Claude desktop app via `start-session.ps1` / `send-to-session.ps1` | Runs non-interactive Claude Code CLI (`claude -p --output-format json`) via `session-cli.mjs` using argument arrays (no shell interpolation) |
| Billing & auth | Your Claude plan in the Claude desktop app | Installed recent `claude` CLI authenticated via your Claude subscription (`claude auth`) or `ANTHROPIC_API_KEY` |
| Work folder (`direct.folder`) | Recent folder display name shown in the desktop app | Must be an **existing absolute directory path** (for example `/Users/you/Projects/my-app`); ambiguous names are rejected |
| Permissions & tools | Controlled by the desktop app's permission prompts | Non-interactive CLI has **no unattended permission prompts**: runs with `--restricted`, `--strict-mcp-config`, `--safe-mode`, `--permission-mode dontAsk` (or `plan`/`acceptEdits`), `--permission-prompts none`, and default work tools limited to `Read`, `Glob`, `Grep`, `Edit`, `Write` (explicit `--tools`, `--allowed-tools`, `--disallowed-tools`). Permission bypass (`bypassPermissions` / `--dangerously-skip-permissions`) is never used and is rejected |
| Session resume | Scans desktop session records for up to 48s, then sends via UI automation | Uses deterministic CLI UUIDs (`--session-id` / `--resume`) immediately with no desktop scan |
| State & token permissions | Standard Windows user folder permissions | Enforces `0700` on `state/` directories and `0600` on `state/` config and credential files; `--token-file` stores an external path reference in `state/telegram.json` without copying the token into `state/` |
| Background listener | Windows Startup VBS + 1-minute watchdog scheduled task (`node install.mjs autostart`) | Optional opt-in LaunchAgent plist (`ai.heartbeat.listener.plist`) with `KeepAlive` and fixed absolute `node`/`claude` paths. `node install.mjs autostart` only generates the plist and does **not** enable it; enable manually with `launchctl bootstrap` |
| Periodic check-ins | Scheduled task (`heartbeat-check-in`) | **No schedules by default** (no cron, no launchd timer, no provider scheduled task). Use the manual one-shot runner `node check-in.mjs` (shell-free deterministic delivery with Read/Write-only CLI, or `--dry-run` / `--prepare`) |

See [Standalone macOS setup](#standalone-macos-setup) above for requirements, setup/stop commands, and running `node --test`.

## Hosted setup

1. [Get Heartbeat](https://club.reinventing.ai/heartbeat?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=setup-hosted#pricing). Your account is made at checkout.
2. On your Heartbeat page, download Heartbeat, open the folder in the Code tab of the Claude desktop app and paste the one line the page gives you.
3. Link Telegram from the same page.

That is the whole setup. The first message arrives a few seconds later.

## Run it yourself

The steps for the open source version. Your agent does most of them, and it will ask you before it adds anything to Windows startup.

1. Download this repository as a ZIP and extract it.
2. In Telegram, open **@BotFather**, send `/newbot` and answer its two questions. BotFather gives you a bot token.
3. Open the extracted folder in the Claude desktop app, in the Code tab, and send: **Set up Heartbeat in standalone mode with my own Telegram bot.**
4. When your agent asks, save the bot token, alone, in a text file named `telegram-token.txt` in the `Heartbeat\state` folder. Save the file yourself. Do not paste the token into the chat.
5. Open your new bot in Telegram and press Start, so the setup can learn which chat is yours.
6. Answer your agent's questions: a yes to start the listener when you sign in, how often the check in should run, which folder new work should open in, what your goals are, and whether you want Ambitious mode on.
7. Read the first brief it writes. It starts in shadow mode, where nothing is sent, and goes live on your yes.
8. If you want to start work by message, ask your agent to turn on `workByMessage`.

Updating is the same download again; your settings in `state` are kept.

If step 2 to step 5 is more than you wanted to do, [the hosted version skips them](https://club.reinventing.ai/heartbeat?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=selfhost-skip#pricing).

## What it does on your computer

- A small listener runs in the background and checks every few seconds whether you sent something. It uses no model tokens while it waits.
- A check once a minute restarts the listener if it ever stops, so a reply from your phone is not left waiting.
- When you approve or ask for something, it opens a session in the desktop app by filling in the message box and pressing Send, the same as you would.
- A scheduled check in reads your recent session history and writes you a short brief. It uses your Claude plan each time it runs.

| File | What it is |
|---|---|
| `listener.mjs` | The background listener. Starts sessions and sends a summary back |
| `transport.mjs` | How the computer reaches your phone: the hosted service, or your own Telegram bot |
| `telegram-setup.mjs` | Connects your own bot in standalone mode |
| `connect.mjs` | Connects the computer to a hosted account with a one time code |
| `beat.mjs` | Reads what your sessions did since the last check. No model tokens |
| `routine.md` | The scheduled check in that writes the brief and the proposals |
| `ambition.mjs` | Ambitious mode: reads your goals, decides when suggestions are due and refuses repeats. No model tokens |
| `send-brief.mjs` | Sends the brief, with any suggestions and their Start and Skip buttons |
| `platform.mjs` | Cross-platform helpers, `0700`/`0600` private permissions, secret redaction, and safe process ownership checks |
| `session-cli.mjs` | macOS Claude Code CLI session backend (argument arrays, strict validation, explicit tool restrictions, bounded runtime, UUID resume) |
| `check-in.mjs` | One-shot check-in runner (`--dry-run`, `--prepare`, or bounded single CLI check-in) for external routines such as OpenBot; creates no schedule |
| `smoke-session.mjs` | Diagnostic Read/Write-only CLI smoke session targeting an exact folder/file (default `hello.txt`) |
| `start-session.ps1`, `send-to-session.ps1` | Windows only: open a session in the desktop app, or put a message into one |
| `install.mjs` | Checks the machine, installs the exact file list, prints safe status, manages Windows autostart or opt-in macOS LaunchAgent plist, and safely stops Heartbeat |
| `CLAUDE.md` | The setup steps your agent follows |

## Ambitious mode

Setup asks for your goals and whether you want Ambitious mode on. It is off unless you say yes.

- Your goals live in a file on your computer, `Heartbeat\state\goals.md`. Change them any time.
- You pick 1 to 3 times a day. At each one Heartbeat suggests 1 to 3 next steps, and every suggestion names the goal it serves.
- Nothing is suggested twice. A suggestion you skip is not offered again for 14 days.
- A suggestion never starts by itself. Press Start and the work begins on your computer, under the same limits as every other session.
- To turn it on or off later, open the Heartbeat folder in the Claude desktop app and send: **Turn on Ambitious mode.** or **Turn off Ambitious mode.** It cannot be turned on or off by message.
- It uses your Claude plan on each suggestion run.

## Safety

- Every session started from your phone is told not to spend money, post, message other people, change settings or touch credentials, and to ask you before any push or deploy.
- Those are instructions to the session, not a lock. Your app's permission mode is what enforces anything. Keep permission prompts on.
- In standalone mode only the chat that set the computer up is obeyed. A bot is public, so anyone else who messages it gets one line and nothing happens.
- Starting work by message is off until you turn it on.
- Anyone holding your unlocked phone can message your computer. Leave work by message off if other people use it.
- To stop it at once, create an empty file named `PAUSED` in the `Heartbeat\state` folder.
- Tokens stay in `Heartbeat\state` on your computer and are never printed. Do not commit that folder anywhere.

## Questions

**Why is there a paid version of an open source project?**
The program on your computer is open. The service that links your phone in two clicks, reads a plain sentence for what you mean and passes a follow up to the right session is the part that is hosted, and it costs money to run. $9 a month pays for it.

**Does it use my Claude usage?**
Yes, both ways. The sessions it starts and its scheduled check ins run on your own Claude plan.

**What leaves my computer?**
In standalone mode, the briefs, your requests and the summaries pass through Telegram and nothing else. In the hosted version they also pass through the Heartbeat service. The work itself always runs on your computer.

**Does it work on a Mac, or with another agent?**
Yes, Heartbeat works on both Windows (Claude desktop app, unchanged) and macOS (using the installed Claude Code CLI in non-interactive `-p` mode with explicit tool permissions and no GUI automation). See **macOS differences** above.

**Can I move from standalone to hosted later?**
Yes. Get a connect code from your Heartbeat page and ask your agent to connect with it. Your settings are kept.

**Does it work with the AI Employees?**
Yes. The [open source AI Employees](https://github.com/markfulton/ai-employees) run their routines on a schedule. Heartbeat tells you what they finished and brings you the decisions that need you.

## License

MIT (retained from upstream). See [LICENSE](LICENSE).

Upstream Heartbeat is copyright Mark Fulton / [Agent Ops Club](https://club.reinventing.ai/?utm_source=github&utm_medium=readme&utm_campaign=heartbeat&utm_content=footer) ([`markfulton/heartbeat-for-claude-code`](https://github.com/markfulton/heartbeat-for-claude-code)). This repository ([`wesleychang2005/heartbeat-for-claude-code`](https://github.com/wesleychang2005/heartbeat-for-claude-code)) is an independent community fork. Heartbeat works with Claude Code. It is not made or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic.
