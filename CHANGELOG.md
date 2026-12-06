# Heartbeat changelog

## Unreleased (macOS CLI port)

- New: macOS support using the installed Claude Code CLI (`claude -p --output-format json`) via `session-cli.mjs`, with argument arrays (no shell interpolation), strict validation of absolute existing `cwd` paths, model aliases/IDs, effort levels, explicit tool permission restrictions (no permission bypass, `--permission-prompts none`), bounded runtime, and deterministic UUID session resume (`--session-id` / `--resume`) with no 48-second desktop scan.
- New: `install.mjs` supports macOS `check`, `files`, `status`, `--dry-run`, opt-in LaunchAgent plist generation (`KeepAlive` background listener only, fixed absolute `node`/`claude` paths, never auto-enabled, never writes `.vbs` on macOS), and ownership-verified `stop` safety. Enforces `0700`/`0600` permissions on `state/` on POSIX and preserves existing state on update.
- New: `check-in.mjs` one-shot check-in runner (`--dry-run`, `--prepare`, or bounded single CLI check-in) for external routines such as OpenBot; installs no autonomous periodic scheduler.
- Windows support and desktop behavior remain unchanged.

## 0.11.0

- New: Ambitious mode. Write your goals once and Heartbeat suggests 1 to 3 next steps toward them, 1 to 3 times a day at the times you pick. Each suggestion names the goal it serves and has a Start and a Skip button. Setup asks for your goals and whether you want it on.
- Your goals live in `state\goals.md` on your computer.
- Nothing is suggested twice. A suggestion you skip is not offered again for 14 days, and one you did not answer is not offered again for 7 days.
- A message can carry 3 suggestions (it was 2).
- The limits on work started from your phone are unchanged.
- After updating, replace the text of the `heartbeat-check-in` scheduled task with the new `routine.md`.

## 0.10.0

- Two ways to connect: the hosted service, or your own Telegram bot with no service in between.
- Open source release under the MIT license.

## 0.9.3

- The listener ends itself and is restarted when a poll never answers.

## 0.9.2

- Long messages reach the session whole.

## 0.9.1

- A check every minute restarts the listener if it stops.
