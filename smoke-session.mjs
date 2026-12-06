// smoke-session.mjs : Diagnostic one-shot smoke test session using the macOS CLI backend.
//
// Runs a bounded, Read/Write-only Claude Code CLI session against an exact working folder
// to create a target file (default: hello.txt) and return the result.
//
// Usage:
//   node smoke-session.mjs --folder /abs/path [--file hello.txt] [--text "it works"] [--model sonnet] [--effort low] [--dry-run]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHomeDir, redactSecrets } from "./platform.mjs";
import { buildClaudeArgs, runCliSessionAndWait, validateCwd } from "./session-cli.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SMOKE_RUNTIME_MS = 2 * 60 * 1000;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export const SMOKE_CLI_CONFIG = {
  permissionMode: "dontAsk",
  tools: ["Read", "Write"],
  allowedTools: ["Read", "Write"],
};

export function validateSmokeFilename(filename) {
  const raw = String(filename ?? "").trim();
  if (!raw || raw === "." || raw === ".." || !SAFE_FILENAME_RE.test(raw)) {
    return { ok: false, error: `invalid target filename "${raw}"; expected a simple filename like hello.txt with no path separators` };
  }
  return { ok: true, filename: raw };
}

export function parseSmokeArgs(argv) {
  const opts = { folder: "", file: "hello.txt", text: "it works", model: "", effort: "", dryRun: false, error: "" };
  const needVal = (i, flag) => {
    if (i + 1 >= argv.length) { opts.error = `${flag} requires a value`; return null; }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") { opts.dryRun = true; continue; }
    if (a === "--folder") { const v = needVal(i++, a); if (v === null) return opts; opts.folder = v; continue; }
    if (a === "--file") { const v = needVal(i++, a); if (v === null) return opts; opts.file = v; continue; }
    if (a === "--text") { const v = needVal(i++, a); if (v === null) return opts; opts.text = v; continue; }
    if (a === "--model") { const v = needVal(i++, a); if (v === null) return opts; opts.model = v; continue; }
    if (a === "--effort") { const v = needVal(i++, a); if (v === null) return opts; opts.effort = v; continue; }
    opts.error = `unknown option: ${a}`;
    return opts;
  }
  return opts;
}

function readConfig(home) {
  try { return JSON.parse(fs.readFileSync(path.join(home, "state", "config.json"), "utf8")); } catch { return {}; }
}

export async function runSmokeSession({
  home = getHomeDir(ROOT),
  folder = "",
  file = "hello.txt",
  text = "it works",
  model = "",
  effort = "",
  dryRun = false,
  claudeBin,
  spawnImpl,
  maxRuntimeMs = DEFAULT_SMOKE_RUNTIME_MS,
  minRuntimeMs,
  killGraceMs,
  log = (line) => console.log(line),
} = {}) {
  const cfg = readConfig(home);
  const effectiveFolder = folder || cfg.direct?.folder || "";
  const effectiveModel = model || cfg.direct?.model || "";
  const effectiveEffort = effort || cfg.direct?.effort || "";

  const cwdCheck = validateCwd(effectiveFolder);
  if (!cwdCheck.ok) {
    log(`ERROR ${cwdCheck.error}`);
    return { ok: false, exitCode: 2, error: cwdCheck.error };
  }

  const fileCheck = validateSmokeFilename(file);
  if (!fileCheck.ok) {
    log(`ERROR ${fileCheck.error}`);
    return { ok: false, exitCode: 2, error: fileCheck.error };
  }

  const safeText = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200);
  if (!safeText) {
    const msg = "--text must be non-empty";
    log(`ERROR ${msg}`);
    return { ok: false, exitCode: 2, error: msg };
  }

  const targetPath = path.join(cwdCheck.cwd, fileCheck.filename);
  const prompt = `Diagnostic smoke test. Using only the Write and Read tools, write a file at exact path ${targetPath} containing only the text "${safeText}", read it back to verify it matches, and reply with one short plain sentence confirming the file was created. Do not modify any other file.`;

  const built = buildClaudeArgs({
    cwd: cwdCheck.cwd,
    prompt,
    model: effectiveModel,
    effort: effectiveEffort,
    name: "Heartbeat smoke test",
    cliConfig: SMOKE_CLI_CONFIG,
    deployByMessage: false,
    maxRuntimeMs,
    ...(minRuntimeMs !== undefined ? { minRuntimeMs } : {}),
  });

  if (!built.ok) {
    log(`ERROR ${built.error}`);
    return { ok: false, exitCode: 2, error: built.error };
  }

  if (dryRun) {
    log(`[dry-run] working folder: ${built.cwd}`);
    log(`[dry-run] target file: ${targetPath}`);
    log(`[dry-run] permissions: Read,Write only (mode=dontAsk, permission-prompts=none, no bypass)`);
    log(`[dry-run] args: ${JSON.stringify(built.args)}`);
    return { ok: true, dryRun: true, cwd: built.cwd, targetPath, args: built.args };
  }

  const outcome = await runCliSessionAndWait({
    cwd: built.cwd,
    prompt,
    model: effectiveModel,
    effort: effectiveEffort,
    name: "Heartbeat smoke test",
    cliConfig: SMOKE_CLI_CONFIG,
    deployByMessage: false,
    maxRuntimeMs,
    ...(minRuntimeMs !== undefined ? { minRuntimeMs } : {}),
    ...(killGraceMs !== undefined ? { killGraceMs } : {}),
    ...(claudeBin ? { claudeBin } : {}),
    ...(spawnImpl ? { spawnImpl } : {}),
  });

  if (!outcome.ok) {
    const err = redactSecrets(outcome.error || "smoke session failed");
    log(`ERROR ${err}`);
    return { ok: false, exitCode: 1, timedOut: outcome.timedOut, targetPath, error: err };
  }

  const fileCreated = fs.existsSync(targetPath);
  let fileContent = "";
  if (fileCreated) {
    try { fileContent = redactSecrets(fs.readFileSync(targetPath, "utf8")).trim().slice(0, 200); } catch {}
  }

  const summary = {
    ok: fileCreated,
    sessionId: outcome.sessionId,
    cwd: built.cwd,
    targetPath,
    fileCreated,
    fileContent,
    result: redactSecrets(outcome.resultText || ""),
  };
  log(JSON.stringify(summary, null, 2));
  return fileCreated
    ? summary
    : { ...summary, exitCode: 1, error: `session finished but ${fileCheck.filename} was not created` };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const parsed = parseSmokeArgs(process.argv.slice(2));
  if (parsed.error) {
    console.log(`ERROR ${parsed.error}`);
    console.log('usage: node smoke-session.mjs --folder /abs/path [--file hello.txt] [--text "it works"] [--model sonnet] [--effort low] [--dry-run]');
    process.exit(2);
  }
  runSmokeSession(parsed)
    .then((res) => { if (res && res.exitCode) process.exit(res.exitCode); })
    .catch((e) => { console.log(`ERROR ${redactSecrets(e?.message || e)}`); process.exit(1); });
}
