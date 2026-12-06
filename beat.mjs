// beat.mjs : the Heartbeat digest. Zero model tokens. Run at the start of every beat.
//
// Prints one of:
//   SKIP                      nothing ran since the last beat
//   a digest of at most 40 lines: header, PUSH line, next proposal number, one line per changed session
//   ERROR <text>
// It reads only transcript files changed since the last beat, never prints a URL, a code block or
// a credential-shaped string, and saves the new beat time itself.
// Flags: --since-minutes N (ignore saved state, look back N minutes), --dry (do not save the beat time)
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { ensurePrivateDir, getHomeDir, redactSecrets, writePrivateFile } from "./platform.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME = getHomeDir(ROOT);
const STATE = path.join(HOME, "state");
const LAST = path.join(STATE, "last-beat.json");
const PROJECTS = process.env.HEARTBEAT_PROJECTS_DIR || path.join(os.homedir(), ".claude", "projects");
const args = process.argv.slice(2);
const dry = args.includes("--dry") || args.includes("--dry-run");
const sinceArg = args.indexOf("--since-minutes");

try {
  ensurePrivateDir(STATE);
  ensurePrivateDir(path.join(STATE, "proposals"));
  const now = process.env.HEARTBEAT_NOW ? Date.parse(process.env.HEARTBEAT_NOW) : Date.now();
  let since = now - 30 * 60 * 1000, beat = 1;
  if (fs.existsSync(LAST)) { const s = JSON.parse(fs.readFileSync(LAST, "utf8")); since = Date.parse(s.at); beat = (s.beat || 0) + 1; }
  if (sinceArg !== -1) since = now - Number(args[sinceArg + 1]) * 60 * 1000;
  // A gap longer than 12 hours (overnight) is capped so the first morning beat stays small.
  if (now - since > 12 * 3600 * 1000) since = now - 12 * 3600 * 1000;

  const changed = [];
  let projectDirs = [];
  try { projectDirs = fs.readdirSync(PROJECTS); } catch {}
  for (const dir of projectDirs) {
    const full = path.join(PROJECTS, dir);
    let names; try { names = fs.readdirSync(full); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(full, name);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs > since) changed.push({ file, mtime: st.mtimeMs });
    }
  }

  const clean = (t) => redactSecrets(String(t))
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+|www\.\S+|claude:\/\/\S+/gi, "[link]")
    .replace(/\b(sk_|whsec_|ghp_|AIza|eyJ)[A-Za-z0-9_\-.]{8,}/g, "[redacted]")
    .replace(/[*_#`>|]/g, "").replace(/\s+/g, " ").trim();
  const hhmm = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const NEEDS = /\b(fail(ed|ure)?|error|blocked|denied|refused|could not|couldn't|cannot|needs you|waiting on you|your (call|decision|click|approval)|not (published|pushed|sent)|402|expired)\b/i;

  const rows = [];
  for (const { file, mtime } of changed) {
    let first = "", firstTs = 0, model = "", cwd = "", lastText = "", recap = "", ask = "", lastType = "";
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (!line) continue; let r; try { r = JSON.parse(line); } catch { continue; }
      if (r.cwd && !cwd) cwd = r.cwd;
      if (r.timestamp && !firstTs) firstTs = Date.parse(r.timestamp);
      if (r.type === "user" && r.message && !first) {
        const c = r.message.content; first = typeof c === "string" ? c : (Array.isArray(c) ? (c.find((x) => x.type === "text") || {}).text || "" : "");
      }
      if (r.type === "assistant" && r.message) {
        model = r.message.model || model;
        for (const part of r.message.content || []) {
          if (part.type === "text" && part.text.trim()) lastText = part.text;
          if (part.type === "tool_use" && /wrap_up$/.test(part.name || "")) { recap = part.input?.recap || ""; ask = part.input?.ask || ""; }
        }
      }
      if (r.type === "assistant" || r.type === "user") lastType = r.type;
    }
    const sched = (first.match(/<scheduled-task name="([^"]+)"/) || [])[1] || null;
    if (sched === "heartbeat-check-in") continue;       // never report on itself
    if (path.basename(cwd || "") === path.basename(HOME)) continue;      // sessions run in the Heartbeat folder itself
    const running = now - mtime < 90 * 1000;
    const report = clean(recap || lastText).slice(0, 240);
    rows.push({
      kind: sched ? "routine" : "working", name: sched || "working session", folder: path.basename(cwd || "") || "?",
      model: model.replace("claude-", ""), from: firstTs, to: mtime, running, ask: clean(ask).slice(0, 120), report,
      needs: !running && (Boolean(ask) || NEEDS.test(report)),
    });
  }

  if (!dry) writePrivateFile(LAST, JSON.stringify({ at: new Date(now).toISOString(), beat }, null, 2));
  if (rows.length === 0) { console.log("SKIP"); process.exit(0); }

  rows.sort((a, b) => a.to - b.to);
  const working = rows.filter((r) => r.kind === "working");
  const finishedWork = working.filter((r) => !r.running);
  const needs = rows.filter((r) => r.needs);
  const reasons = [];
  if (finishedWork.length) reasons.push(`${finishedWork.length} working session(s) finished`);
  if (needs.length) reasons.push(`${needs.length} session(s) may need you`);
  let nextP = 1;
  for (const f of fs.readdirSync(path.join(STATE, "proposals"))) { const m = f.match(/^P(\d+)\.json$/); if (m) nextP = Math.max(nextP, Number(m[1]) + 1); }
  let openToday = 0; const today = new Date(now).toLocaleDateString("sv-SE");
  for (const f of fs.readdirSync(path.join(STATE, "proposals"))) { if (!f.endsWith(".json")) continue; try { const p = JSON.parse(fs.readFileSync(path.join(STATE, "proposals", f), "utf8")); if ((p.made || "").startsWith(today) && p.source !== "ambition") openToday++; } catch {} }

  const out = [];
  out.push(`BEAT ${beat} at ${hhmm(now)} since ${hhmm(since)} | ${rows.length} session(s) changed: ${working.length} working, ${rows.length - working.length} routine`);
  out.push(`PUSH: ${reasons.length ? "yes" : "no"}${reasons.length ? " (" + reasons.join("; ") + ")" : " (routine runs only, nothing flagged)"}`);
  out.push(`NEXT PROPOSAL: P${nextP} | proposals made today: ${openToday} of 6`);
  for (const r of rows.slice(-37)) {
    out.push(`- [${r.kind}] ${r.name} | ${r.folder} | ${r.model} | ${hhmm(r.from)} to ${hhmm(r.to)} | ${r.running ? "RUNNING" : "ended"}${r.needs ? " | FLAG" : ""}${r.ask ? ` | asks: ${r.ask}` : ""} | ${r.report || "(no report text)"}`);
  }
  console.log(out.join("\n"));
} catch (e) {
  console.log(`ERROR ${e.message}`);
  process.exit(1);
}
