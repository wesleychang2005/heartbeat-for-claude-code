// platform.mjs : cross-platform helpers, private file permissions, secret redaction, and process ownership checks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function getPlatform(override) {
  return override || process.env.HEARTBEAT_PLATFORM || process.platform;
}

export function isWindows(platform = getPlatform()) {
  return platform === "win32";
}

export function isMac(platform = getPlatform()) {
  return platform === "darwin";
}

export function isPosix(platform = getPlatform()) {
  return platform !== "win32";
}

export function getHomeDir(fallbackRoot) {
  return process.env.HEARTBEAT_HOME || fallbackRoot;
}

/** Create a private directory (0700 on POSIX, tightening existing permissions). */
export function ensurePrivateDir(dirPath, platform = getPlatform()) {
  if (isPosix(platform)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dirPath, 0o700); } catch {}
  } else {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

/** Write a private state file (0600 on POSIX, tightening existing permissions). */
export function writePrivateFile(filePath, content, platform = getPlatform()) {
  if (isPosix(platform)) {
    fs.writeFileSync(filePath, content, { mode: 0o600 });
    try { fs.chmodSync(filePath, 0o600); } catch {}
  } else {
    fs.writeFileSync(filePath, content);
  }
}

/** Tighten an existing file to 0600 on POSIX without altering its contents. */
export function hardenPrivateFile(filePath, platform = getPlatform()) {
  if (isPosix(platform) && fs.existsSync(filePath)) {
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }
}

/** Remove token-shaped and credential-shaped strings from logs or error messages. */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\b(sk-ant-[A-Za-z0-9_-]{8,}|sk_[A-Za-z0-9_-]{8,}|aoc_dev_[A-Za-z0-9_-]{8,}|whsec_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_.-]{16,})\b/g, "[redacted]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g, "[redacted-telegram-token]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1[redacted]")
    .replace(/(ANTHROPIC_API_KEY\s*=\s*)[^\s"']+/gi, "$1[redacted]")
    .replace(/(bot)\d{6,}:[A-Za-z0-9_-]{30,}/gi, "$1[redacted]");
}

/** XML-escape text for macOS LaunchAgent .plist files. */
export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** XML-unescape text read back from a .plist file. */
export function unescapeXml(value) {
  return String(value ?? "")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function safeRealpath(filePath) {
  try { return fs.realpathSync(filePath); } catch { return path.resolve(filePath); }
}

/** Resolve an executable binary to an absolute path without invoking a shell. */
export function resolveExecutable(name, {
  envOverride = "",
  candidates = [],
  pathEnv = process.env.PATH || "",
  platform = getPlatform(),
} = {}) {
  const checked = [];
  const tryPath = (p) => {
    if (!p || typeof p !== "string") return null;
    const trimmed = p.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
    const abs = path.resolve(trimmed);
    checked.push(abs);
    if (isWindows(platform)) {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return abs;
      return null;
    }
    return isExecutableFile(abs) ? abs : null;
  };

  if (envOverride) {
    const found = tryPath(envOverride);
    if (found) return found;
    return null;
  }

  const sep = isWindows(platform) ? ";" : ":";
  for (const dir of String(pathEnv).split(sep)) {
    if (!dir) continue;
    const found = tryPath(path.join(dir, name));
    if (found) return found;
  }

  for (const candidate of candidates) {
    const found = tryPath(candidate);
    if (found) return found;
  }

  return null;
}

/** Common install locations for the Claude Code CLI on macOS. */
export function defaultClaudeCandidates(homeDir = os.homedir()) {
  return [
    path.join(homeDir, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
    path.join(homeDir, ".npm-global", "bin", "claude"),
  ];
}

export function resolveClaudeBinary({ envOverride = process.env.HEARTBEAT_CLAUDE_BIN || "", pathEnv = process.env.PATH || "", homeDir = os.homedir(), platform = getPlatform() } = {}) {
  return resolveExecutable(isWindows(platform) ? "claude.exe" : "claude", {
    envOverride,
    candidates: isWindows(platform) ? [] : defaultClaudeCandidates(homeDir),
    pathEnv,
    platform,
  });
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Read a process command line using platform-safe argument arrays (no shell). */
export function getProcessCommandLine(pid, { platform = getPlatform(), spawnSyncImpl = spawnSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return "";
  try {
    if (isWindows(platform)) {
      const r = spawnSyncImpl("powershell.exe", [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
      ], { encoding: "utf8", windowsHide: true, timeout: 10000 });
      return r.status === 0 ? String(r.stdout || "").trim() : "";
    }
    const r = spawnSyncImpl("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 });
    return r.status === 0 ? String(r.stdout || "").trim() : "";
  } catch {
    return "";
  }
}

/** Read a process working directory on macOS via lsof (argument array, no shell). */
export function getProcessCwd(pid, { platform = getPlatform(), spawnSyncImpl = spawnSync } = {}) {
  if (!Number.isInteger(pid) || pid <= 1 || isWindows(platform)) return "";
  try {
    const lsofBin = fs.existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
    const r = spawnSyncImpl(lsofBin, ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 5000 });
    if (r.status !== 0) return "";
    for (const line of String(r.stdout || "").split(/\r?\n/)) {
      if (line.startsWith("n/")) return line.slice(1).trim();
    }
    return "";
  } catch {
    return "";
  }
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Verify that `pid` is actually the Heartbeat listener belonging to `homeDir`.
 * Prevents killing an unrelated reused PID or a listener belonging to a different Heartbeat folder.
 */
export function isOwnedListenerProcess(pid, homeDir, {
  platform = getPlatform(),
  getCommandLine = (p) => getProcessCommandLine(p, { platform }),
  getCwd = (p) => getProcessCwd(p, { platform }),
  selfPid = process.pid,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return { owned: false, reason: "invalid pid", cmd: "" };
  if (pid === selfPid) return { owned: false, reason: "refusing to signal current process", cmd: "" };

  const cmd = String(getCommandLine(pid) || "").trim();
  if (!cmd) return { owned: false, reason: "could not inspect process command line", cmd: "" };
  if (!/(?:^|[\s"'/\\])listener\.mjs(?=$|[\s"'])/i.test(cmd)) {
    return { owned: false, reason: "process is not a Heartbeat listener", cmd };
  }

  const expectedResolved = path.resolve(homeDir, "listener.mjs");
  const expectedReal = safeRealpath(expectedResolved);
  const homeResolved = path.resolve(homeDir);
  const homeReal = safeRealpath(homeResolved);

  const matchesExactScript = (candidate) => {
    const pat = new RegExp(`(?:^|[\\s"'])${escapeRegExp(candidate)}(?=$|[\\s"'])`, isWindows(platform) ? "i" : "");
    return pat.test(cmd);
  };

  if (matchesExactScript(expectedResolved) || matchesExactScript(expectedReal)) {
    return { owned: true, reason: "exact script path match", cmd };
  }

  // If the command invokes listener.mjs via an absolute path that does NOT match our homeDir, it's another install.
  const absPattern = isWindows(platform)
    ? /(?:^|[\s"'])([A-Za-z]:\\[^\r\n]*?\\listener\.mjs)(?=$|[\s"'])/i
    : /(?:^|[\s"'])(\/[^\r\n]*?\/listener\.mjs)(?=$|[\s"'])/;
  const absMatch = cmd.match(absPattern);
  if (absMatch) {
    const foundPath = safeRealpath(absMatch[1]);
    if (isWindows(platform) ? foundPath.toLowerCase() === expectedReal.toLowerCase() : foundPath === expectedReal) {
      return { owned: true, reason: "resolved script path match", cmd };
    }
    return { owned: false, reason: "listener belongs to another Heartbeat folder", cmd };
  }

  // Relative invocation (e.g. `node listener.mjs`): verify working directory on POSIX.
  if (isPosix(platform)) {
    const cwd = String(getCwd(pid) || "").trim();
    if (!cwd) return { owned: false, reason: "could not verify listener working directory", cmd };
    const cwdReal = safeRealpath(cwd);
    if (cwdReal === homeReal || path.resolve(cwd) === homeResolved) {
      return { owned: true, reason: "working directory match", cmd };
    }
    return { owned: false, reason: "listener working directory belongs to another Heartbeat folder", cmd };
  }

  return { owned: true, reason: "command line match", cmd };
}
