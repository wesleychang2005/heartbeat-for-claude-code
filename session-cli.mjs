// session-cli.mjs : macOS Claude Code CLI session backend.
//
// Runs non-interactive Claude Code CLI sessions (`claude -p --output-format json`) with:
//   - Argument arrays only (shell: false, prompt delivered on stdin — zero shell interpolation)
//   - Strict validation of absolute existing cwd paths, model names, effort levels, and UUID session IDs
//   - Explicit tool permission restrictions (--permission-mode dontAsk|plan|acceptEdits,
//     --permission-prompts none, --tools, --allowed-tools, --disallowed-tools) and zero permission bypass
//   - Strict session isolation (--restricted, --strict-mcp-config, --safe-mode) to prevent inheriting
//     user/project settings, hooks, plugins/LSPs, MCP servers, or CLAUDE.md customizations
//   - Bounded runtime with SIGTERM -> SIGKILL escalation and capped output buffers
//   - Deterministic UUID session IDs and native `--resume <uuid>` follow-up support
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { redactSecrets, resolveClaudeBinary } from "./platform.mjs";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MODEL_RE = /^(?:sonnet|opus|haiku|fable|claude-[a-z0-9][a-z0-9.-]{1,62})$/i;
export const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const ALLOWED_PERMISSION_MODES = new Set(["dontAsk", "plan", "acceptEdits"]);
export const FORBIDDEN_PERMISSION_FLAGS = new Set([
  "--dangerously-skip-permissions",
  "--allow-dangerously-skip-permissions",
  "bypassPermissions",
]);
export const TOOL_SPEC_RE = /^[A-Za-z][A-Za-z0-9_:-]{0,63}(?:\([^;\r\n\0]{1,120}\))?$/;

export const MANDATORY_ISOLATION_FLAGS = [
  "--restricted",
  "--strict-mcp-config",
  "--safe-mode",
];
export const DEFAULT_CLI_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"];
export const DEFAULT_CLI_ALLOWED_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write"];
export const MANDATORY_DISALLOWED_TOOLS = [
  "Bash(rm -rf *)",
  "Bash(sudo *)",
  "Bash(launchctl *)",
  "Bash(crontab *)",
  "Bash(curl *)",
  "Bash(wget *)",
];
export const NO_DEPLOY_DISALLOWED_TOOLS = ["Bash(git push*)"];

export const DEFAULT_MAX_RUNTIME_MS = 15 * 60 * 1000;
export const MAX_RUNTIME_CEILING_MS = 60 * 60 * 1000;
export const DEFAULT_KILL_GRACE_MS = 5000;
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

/** Validate that cwd is a non-empty, existing, absolute directory path (never an ambiguous folder name or root). */
export function validateCwd(folderPath) {
  if (typeof folderPath !== "string" || !folderPath.trim()) {
    return { ok: false, error: "folder path is required on macOS; set an absolute existing directory path in state/config.json under direct.folder" };
  }
  const raw = folderPath.trim();
  if (hasControlChars(raw)) {
    return { ok: false, error: "folder path contains invalid control characters" };
  }
  if (raw.startsWith("~")) {
    return { ok: false, error: `folder path must be an absolute path, not "${raw}" (expand ~ to /Users/...)` };
  }
  if (!path.isAbsolute(raw)) {
    return { ok: false, error: `folder path must be an absolute path on macOS, not ambiguous name "${raw}"` };
  }
  const resolved = path.resolve(raw);
  const root = path.parse(resolved).root;
  if (resolved === root) {
    return { ok: false, error: `refusing to run a session in filesystem root "${resolved}"` };
  }
  let st;
  try {
    st = fs.statSync(resolved);
  } catch {
    return { ok: false, error: `folder does not exist: ${resolved}` };
  }
  if (!st.isDirectory()) {
    return { ok: false, error: `folder path is not a directory: ${resolved}` };
  }
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch {}
  if (real === path.parse(real).root) {
    return { ok: false, error: `refusing to run a session in filesystem root "${real}"` };
  }
  return { ok: true, cwd: real };
}

/** Validate an optional Claude model alias or full model ID. */
export function validateModel(model) {
  if (model === undefined || model === null || String(model).trim() === "") {
    return { ok: true, model: "" };
  }
  const raw = String(model).trim();
  if (raw.startsWith("-") || hasControlChars(raw) || !MODEL_RE.test(raw)) {
    return { ok: false, error: `invalid model "${raw}"; use an alias (sonnet, opus, haiku, fable) or a claude-* model id` };
  }
  return { ok: true, model: raw.toLowerCase() };
}

/** Validate an optional Claude CLI effort level (verified against `claude --help`). */
export function validateEffort(effort) {
  if (effort === undefined || effort === null || String(effort).trim() === "") {
    return { ok: true, effort: "" };
  }
  const raw = String(effort).trim().toLowerCase();
  if (!ALLOWED_EFFORTS.has(raw)) {
    return { ok: false, error: `invalid effort "${effort}"; allowed values: ${[...ALLOWED_EFFORTS].join(", ")}` };
  }
  return { ok: true, effort: raw };
}

/** Validate a resumable CLI session UUID. */
export function validateSessionId(sessionId) {
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId.trim())) {
    return { ok: false, error: `invalid CLI session id "${String(sessionId ?? "")}"; expected a UUID` };
  }
  return { ok: true, sessionId: sessionId.trim().toLowerCase() };
}

function validateToolList(list, fieldName, fallback) {
  const source = list === undefined ? fallback : list;
  if (!Array.isArray(source)) {
    return { ok: false, error: `${fieldName} must be an array of tool names` };
  }
  const out = [];
  for (const item of source) {
    if (typeof item !== "string") {
      return { ok: false, error: `${fieldName} entries must be strings` };
    }
    const spec = item.trim();
    if (!spec || spec.startsWith("-") || !TOOL_SPEC_RE.test(spec)) {
      return { ok: false, error: `invalid tool specification "${spec}" in ${fieldName}` };
    }
    if (!out.includes(spec)) out.push(spec);
  }
  return { ok: true, list: out };
}

/**
 * Validate explicit CLI permission settings.
 * Never permits permission bypass (`bypassPermissions` or `--dangerously-skip-permissions`).
 */
export function validatePermissions(cliConfig = {}, { deployByMessage = true } = {}) {
  const cfg = cliConfig && typeof cliConfig === "object" ? cliConfig : {};
  if (cfg.dangerouslySkipPermissions || cfg.allowDangerouslySkipPermissions) {
    return { ok: false, error: "permission bypass is forbidden in Heartbeat CLI sessions" };
  }
  const mode = cfg.permissionMode ? String(cfg.permissionMode).trim() : "dontAsk";
  if (mode === "bypassPermissions") {
    return { ok: false, error: 'permissionMode "bypassPermissions" is forbidden; use dontAsk, plan, or acceptEdits' };
  }
  if (!ALLOWED_PERMISSION_MODES.has(mode)) {
    return { ok: false, error: `invalid permissionMode "${mode}"; allowed values: ${[...ALLOWED_PERMISSION_MODES].join(", ")}` };
  }

  const tools = validateToolList(cfg.tools, "cli.tools", DEFAULT_CLI_TOOLS);
  if (!tools.ok) return tools;
  if (tools.list.length === 0) {
    return { ok: false, error: "cli.tools must include at least one tool" };
  }

  const allowed = validateToolList(cfg.allowedTools, "cli.allowedTools", DEFAULT_CLI_ALLOWED_TOOLS);
  if (!allowed.ok) return allowed;

  const extraDisallowed = validateToolList(cfg.disallowedTools, "cli.disallowedTools", []);
  if (!extraDisallowed.ok) return extraDisallowed;

  const disallowed = [...new Set([
    ...MANDATORY_DISALLOWED_TOOLS,
    ...(deployByMessage ? [] : NO_DEPLOY_DISALLOWED_TOOLS),
    ...extraDisallowed.list,
  ])];

  return {
    ok: true,
    permissionMode: mode,
    tools: tools.list,
    allowedTools: allowed.list,
    disallowedTools: disallowed,
  };
}

export function validateRuntimeMs(value, { minMs = 1000 } = {}) {
  if (value === undefined || value === null) return { ok: true, maxRuntimeMs: DEFAULT_MAX_RUNTIME_MS };
  const n = Number(value);
  if (!Number.isFinite(n) || n < minMs || n > MAX_RUNTIME_CEILING_MS) {
    return { ok: false, error: `maxRuntimeMs must be between ${minMs} and ${MAX_RUNTIME_CEILING_MS}` };
  }
  return { ok: true, maxRuntimeMs: Math.round(n) };
}

function validateAddDirs(addDirs = []) {
  if (!Array.isArray(addDirs)) return { ok: false, error: "addDirs must be an array" };
  const out = [];
  for (const dir of addDirs) {
    if (!dir) continue;
    const check = validateCwd(dir);
    if (!check.ok) return { ok: false, error: `invalid add-dir: ${check.error}` };
    if (!out.includes(check.cwd)) out.push(check.cwd);
  }
  return { ok: true, addDirs: out };
}

function sanitizeSessionName(name) {
  const cleaned = String(name ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^-+/, "")
    .trim()
    .slice(0, 60);
  return cleaned;
}

/**
 * Validate all inputs and build the Claude Code CLI argument array.
 * Prompt is intentionally delivered via stdin, never as a CLI argument.
 */
export function buildClaudeArgs({
  cwd,
  prompt,
  model = "",
  effort = "",
  name = "",
  sessionId = "",
  resume = false,
  cliConfig = {},
  deployByMessage = true,
  addDirs = [],
  maxRuntimeMs,
  minRuntimeMs = 1000,
} = {}) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, error: "prompt is required" };
  }

  const cwdCheck = validateCwd(cwd);
  if (!cwdCheck.ok) return cwdCheck;

  const modelCheck = validateModel(model);
  if (!modelCheck.ok) return modelCheck;

  const effortCheck = validateEffort(effort);
  if (!effortCheck.ok) return effortCheck;

  const permCheck = validatePermissions(cliConfig, { deployByMessage });
  if (!permCheck.ok) return permCheck;

  const addDirsCheck = validateAddDirs(addDirs);
  if (!addDirsCheck.ok) return addDirsCheck;

  const runtimeInput = maxRuntimeMs !== undefined
    ? maxRuntimeMs
    : (cliConfig?.maxRuntimeSeconds !== undefined ? Number(cliConfig.maxRuntimeSeconds) * 1000 : undefined);
  const runtimeCheck = validateRuntimeMs(runtimeInput, { minMs: minRuntimeMs });
  if (!runtimeCheck.ok) return runtimeCheck;

  let resolvedSessionId;
  if (resume) {
    const idCheck = validateSessionId(sessionId);
    if (!idCheck.ok) return idCheck;
    resolvedSessionId = idCheck.sessionId;
  } else if (sessionId) {
    const idCheck = validateSessionId(sessionId);
    if (!idCheck.ok) return idCheck;
    resolvedSessionId = idCheck.sessionId;
  } else {
    resolvedSessionId = crypto.randomUUID();
  }

  const args = [
    "-p",
    "--output-format", "json",
    "--input-format", "text",
    ...MANDATORY_ISOLATION_FLAGS,
    "--permission-mode", permCheck.permissionMode,
    "--permission-prompts", "none",
    "--tools", permCheck.tools.join(","),
    "--allowed-tools", permCheck.allowedTools.join(","),
    "--disallowed-tools", permCheck.disallowedTools.join(","),
  ];

  if (resume) {
    args.push("--resume", resolvedSessionId);
  } else {
    args.push("--session-id", resolvedSessionId);
  }

  if (modelCheck.model) args.push("--model", modelCheck.model);
  if (effortCheck.effort) args.push("--effort", effortCheck.effort);

  const safeName = sanitizeSessionName(name);
  if (safeName && !resume) args.push("--name", safeName);

  for (const dir of addDirsCheck.addDirs) {
    args.push("--add-dir", dir);
  }

  // Defense-in-depth invariant: forbidden permission bypass flags must never appear in args.
  for (const token of args) {
    if (FORBIDDEN_PERMISSION_FLAGS.has(token)) {
      return { ok: false, error: `refusing to pass forbidden argument: ${token}` };
    }
  }

  return {
    ok: true,
    args,
    cwd: cwdCheck.cwd,
    sessionId: resolvedSessionId,
    model: modelCheck.model,
    effort: effortCheck.effort,
    permissions: permCheck,
    maxRuntimeMs: runtimeCheck.maxRuntimeMs,
  };
}

/** Parse `--output-format json` stdout from Claude Code CLI. */
export function parseClaudeJsonOutput(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) return { parsed: null, sessionId: null, resultText: "", isError: false, errorText: "", permissionDenials: [] };

  const tryParse = (s) => {
    try {
      const obj = JSON.parse(s);
      return obj && typeof obj === "object" ? obj : null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(raw);
  if (!obj) {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      obj = tryParse(lines[i]);
      if (obj) break;
    }
  }

  if (!obj) {
    return { parsed: null, sessionId: null, resultText: raw, isError: false, errorText: "", permissionDenials: [] };
  }

  const rawId = obj.session_id ?? obj.sessionId ?? "";
  const idCheck = validateSessionId(rawId);
  const resultText = typeof obj.result === "string"
    ? obj.result.trim()
    : (typeof obj.text === "string" ? obj.text.trim() : "");
  const isError = obj.is_error === true || obj.type === "error" || obj.subtype === "error_during_execution";
  const errorText = isError
    ? String(obj.error || obj.result || obj.message || "CLI reported an error").trim()
    : "";

  const permissionDenials = Array.isArray(obj.permission_denials) ? obj.permission_denials : [];

  return {
    parsed: obj,
    sessionId: idCheck.ok ? idCheck.sessionId : null,
    resultText,
    isError,
    errorText,
    permissionDenials,
  };
}

/**
 * Spawn one Claude Code CLI session (new or resumed) using argument arrays (shell: false).
 * Returns immediately with `{ ok: true, sessionId, cwd, pid, args, completion, kill }`
 * or `{ ok: false, error }` if validation or binary resolution fails.
 */
export function runCliSession(options = {}) {
  const built = buildClaudeArgs(options);
  if (!built.ok) return { ok: false, error: built.error };

  const claudeBin = options.claudeBin || resolveClaudeBinary();
  if (!claudeBin) {
    return {
      ok: false,
      error: "Claude Code CLI binary not found. Install Claude Code CLI or set HEARTBEAT_CLAUDE_BIN to its absolute path.",
    };
  }

  const spawnImpl = options.spawnImpl || spawn;
  const killGraceMs = Number.isFinite(options.killGraceMs) && options.killGraceMs >= 10
    ? options.killGraceMs
    : DEFAULT_KILL_GRACE_MS;

  let child;
  try {
    child = spawnImpl(claudeBin, built.args, {
      cwd: built.cwd,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env ? { ...options.env } : { ...process.env },
    });
  } catch (e) {
    return { ok: false, error: redactSecrets(`failed to start Claude CLI: ${e?.message || e}`) };
  }

  let stdout = "";
  let stderr = "";
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let timedOut = false;
  let settled = false;
  let graceTimer = null;

  const killChild = (signal = "SIGTERM") => {
    try {
      if (child && !child.killed && child.exitCode === null && child.signalCode === null) {
        child.kill(signal);
      }
    } catch {}
  };

  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    killChild("SIGTERM");
    graceTimer = setTimeout(() => killChild("SIGKILL"), killGraceMs);
    graceTimer.unref?.();
  }, built.maxRuntimeMs);
  timeoutTimer.unref?.();

  const clearTimers = () => {
    clearTimeout(timeoutTimer);
    if (graceTimer) clearTimeout(graceTimer);
  };

  const completion = new Promise((resolve) => {
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(outcome);
    };

    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        if (stdoutTruncated) return;
        const text = chunk.toString("utf8");
        if (Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES) {
          stdoutTruncated = true;
          stdout += text.slice(0, Math.max(0, MAX_OUTPUT_BYTES - stdout.length));
        } else {
          stdout += text;
        }
      });
    }

    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        if (stderrTruncated) return;
        const text = chunk.toString("utf8");
        if (Buffer.byteLength(stderr, "utf8") + Buffer.byteLength(text, "utf8") > MAX_OUTPUT_BYTES) {
          stderrTruncated = true;
          stderr += text.slice(0, Math.max(0, MAX_OUTPUT_BYTES - stderr.length));
        } else {
          stderr += text;
        }
      });
    }

    child.on("error", (err) => {
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut,
        sessionId: built.sessionId,
        resultText: "",
        stderr: redactSecrets(stderr),
        error: redactSecrets(`Claude CLI process error: ${err?.code || ""} ${err?.message || err}`.trim()),
      });
    });

    child.on("close", (exitCode, signal) => {
      const parsed = parseClaudeJsonOutput(stdout);
      const effectiveSessionId = parsed.sessionId || built.sessionId;
      const safeStderr = redactSecrets(stderr).trim();

      if (timedOut) {
        finish({
          ok: false,
          exitCode,
          signal,
          timedOut: true,
          sessionId: effectiveSessionId,
          resultText: "",
          stderr: safeStderr,
          error: `Claude CLI session timed out after ${Math.round(built.maxRuntimeMs / 1000)}s`,
        });
        return;
      }

      if (exitCode !== 0 || parsed.isError) {
        const detail = parsed.errorText || safeStderr.split(/\r?\n/).filter(Boolean).pop() || `exit code ${exitCode ?? "unknown"}${signal ? ` (${signal})` : ""}`;
        finish({
          ok: false,
          exitCode,
          signal,
          timedOut: false,
          sessionId: effectiveSessionId,
          resultText: redactSecrets(parsed.resultText),
          stderr: safeStderr,
          error: redactSecrets(detail).slice(0, 400),
        });
        return;
      }

      finish({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        sessionId: effectiveSessionId,
        resultText: redactSecrets(parsed.resultText),
        stderr: safeStderr,
        error: "",
        permissionDenials: parsed.permissionDenials,
      });
    });

    if (child.stdin) {
      child.stdin.on("error", () => {});
      try {
        child.stdin.end(String(options.prompt));
      } catch {}
    }
  });

  return {
    ok: true,
    sessionId: built.sessionId,
    cwd: built.cwd,
    pid: child.pid ?? null,
    args: built.args,
    claudeBin,
    maxRuntimeMs: built.maxRuntimeMs,
    completion,
    kill: killChild,
  };
}

export function startCliSession(options = {}) {
  return runCliSession({ ...options, resume: false });
}

export function resumeCliSession(options = {}) {
  return runCliSession({ ...options, resume: true });
}

export async function runCliSessionAndWait(options = {}) {
  const handle = runCliSession(options);
  if (!handle.ok) return { ok: false, timedOut: false, exitCode: null, sessionId: null, resultText: "", error: handle.error };
  const outcome = await handle.completion;
  return { ...outcome, args: handle.args, cwd: handle.cwd, claudeBin: handle.claudeBin };
}
