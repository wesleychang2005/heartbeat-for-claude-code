// install.mjs : puts Heartbeat on this computer.
//
// Usage:
//   node install.mjs check                      what this computer has and is missing, changes nothing
//   node install.mjs files [--dry-run]          copy the program to the Heartbeat folder
//   node install.mjs configure [options]        validate and write non-secret settings to state/config.json
//   node install.mjs status                     safe, clear status of this installation (never prints tokens)
//   node install.mjs autostart [--dry-run]      Windows: start listener at sign in + watchdog; macOS: generate opt-in LaunchAgent plist (does not enable it)
//   node install.mjs stop [--dry-run]           macOS: bootout owned loaded LaunchAgent first, then stop owned listener and remove plist; Windows: remove task/VBS and stop listener
//
// The Heartbeat folder is <your user folder>/Heartbeat. HEARTBEAT_HOME, HEARTBEAT_STARTUP_DIR,
// and HEARTBEAT_LAUNCH_AGENTS_DIR override the locations, which is how the package is tested.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ensurePrivateDir,
  escapeXml,
  getPlatform,
  hardenPrivateFile,
  isMac,
  isOwnedListenerProcess,
  isPosix,
  isProcessAlive,
  isWindows,
  resolveClaudeBinary,
  unescapeXml,
  writePrivateFile,
} from "./platform.mjs";
import {
  DEFAULT_CLI_ALLOWED_TOOLS,
  DEFAULT_CLI_TOOLS,
  DEFAULT_MAX_RUNTIME_MS,
  MANDATORY_DISALLOWED_TOOLS,
  validateCwd,
  validateEffort,
  validateModel,
} from "./session-cli.mjs";

const SOURCE = path.dirname(fileURLToPath(import.meta.url));
export const LAUNCH_AGENT_LABEL = "ai.heartbeat.listener";

export const FILES = [
  "VERSION",
  "LICENSE",
  "platform.mjs",
  "session-cli.mjs",
  "listener.mjs",
  "transport.mjs",
  "telegram-setup.mjs",
  "beat.mjs",
  "ambition.mjs",
  "send-brief.mjs",
  "check-in.mjs",
  "smoke-session.mjs",
  "connect.mjs",
  "install.mjs",
  "start-session.ps1",
  "send-to-session.ps1",
  "routine.md",
  "CLAUDE.md",
  "README.md",
  "CHANGELOG.md",
];

const TASK = "Heartbeat Listener Watchdog";
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export function defaultConfig(platform = getPlatform()) {
  const base = {
    mode: "shadow",
    workByMessage: false,
    deployByMessage: true,
    requestsPerDay: 20,
    direct: { folder: "", model: "", effort: "" },
  };
  if (isMac(platform)) {
    base.cli = {
      permissionMode: "dontAsk",
      tools: [...DEFAULT_CLI_TOOLS],
      allowedTools: [...DEFAULT_CLI_ALLOWED_TOOLS],
      disallowedTools: [...MANDATORY_DISALLOWED_TOOLS],
      maxRuntimeSeconds: Math.round(DEFAULT_MAX_RUNTIME_MS / 1000),
    };
  }
  return base;
}

/** Build an XML-escaped macOS LaunchAgent plist for the background listener ONLY (KeepAlive, no schedule). */
export function buildLaunchAgentPlist({
  home,
  nodeBin,
  claudeBin = "",
  label = LAUNCH_AGENT_LABEL,
}) {
  if (!home || !path.isAbsolute(home)) throw new Error("LaunchAgent requires an absolute Heartbeat home path");
  if (!nodeBin || !path.isAbsolute(nodeBin)) throw new Error("LaunchAgent requires an absolute node binary path");
  if (claudeBin && !path.isAbsolute(claudeBin)) throw new Error("LaunchAgent requires an absolute claude binary path");

  const resolvedHome = path.resolve(home);
  const resolvedNode = path.resolve(nodeBin);
  const resolvedClaude = claudeBin ? path.resolve(claudeBin) : "";
  const listenerPath = path.join(resolvedHome, "listener.mjs");
  const logPath = path.join(resolvedHome, "state", "listener-console.log");

  const pathDirs = [...new Set([
    path.dirname(resolvedNode),
    ...(resolvedClaude ? [path.dirname(resolvedClaude)] : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ])].filter(Boolean);

  const envPairs = [
    ["HEARTBEAT_HOME", resolvedHome],
    ["PATH", pathDirs.join(":")],
    ...(resolvedClaude ? [["HEARTBEAT_CLAUDE_BIN", resolvedClaude]] : []),
  ];

  const envXml = envPairs
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${escapeXml(resolvedNode)}</string>`,
    `    <string>${escapeXml(listenerPath)}</string>`,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapeXml(resolvedHome)}</string>`,
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    envXml,
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>ThrottleInterval</key>",
    "  <integer>10</integer>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(logPath)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** Extract the Heartbeat folder owned by a LaunchAgent plist file. */
export function plistOwnerHome(plistText) {
  const text = String(plistText ?? "");
  const wd = text.match(/<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/);
  if (wd) return unescapeXml(wd[1].trim());
  const envHome = text.match(/<key>HEARTBEAT_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/);
  if (envHome) return unescapeXml(envHome[1].trim());
  return null;
}

/** Determine whether an existing LaunchAgent plist belongs to this Heartbeat folder. */
export function isLaunchAgentOwnedBy(plistPath, home) {
  if (!fs.existsSync(plistPath)) return { exists: false, owned: true, ownerHome: null };
  const text = fs.readFileSync(plistPath, "utf8");
  const owner = plistOwnerHome(text);
  if (!owner) return { exists: true, owned: false, ownerHome: null };
  const owned = safeRealpath(owner) === safeRealpath(home) || path.resolve(owner) === path.resolve(home);
  return { exists: true, owned, ownerHome: owner };
}

function resolveContext(overrides = {}) {
  const platform = getPlatform(overrides.platform);
  const source = overrides.source || SOURCE;
  const home = overrides.home || process.env.HEARTBEAT_HOME || path.join(os.homedir(), "Heartbeat");
  const startupDir = overrides.startupDir
    || process.env.HEARTBEAT_STARTUP_DIR
    || path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  const launchAgentsDir = overrides.launchAgentsDir
    || process.env.HEARTBEAT_LAUNCH_AGENTS_DIR
    || process.env.HEARTBEAT_STARTUP_DIR
    || path.join(os.homedir(), "Library", "LaunchAgents");
  const vbsPath = path.join(startupDir, "Heartbeat Listener.vbs");
  const plistPath = path.join(launchAgentsDir, `${LAUNCH_AGENT_LABEL}.plist`);
  const useTask = isWindows(platform) && !process.env.HEARTBEAT_STARTUP_DIR && !process.env.HEARTBEAT_NO_TASK && !overrides.noTask;
  const spawnSyncImpl = overrides.spawnSyncImpl || spawnSync;
  const spawnImpl = overrides.spawnImpl || spawn;
  const killImpl = overrides.killImpl || ((pid, sig) => process.kill(pid, sig));
  const getCommandLine = overrides.getCommandLine;
  const getCwd = overrides.getCwd;
  const isAlive = overrides.isAlive || isProcessAlive;
  const nodeBin = overrides.nodeBin || path.resolve(process.execPath);
  const claudeBin = overrides.claudeBin !== undefined
    ? overrides.claudeBin
    : resolveClaudeBinary({ platform });
  const uid = overrides.uid !== undefined
    ? overrides.uid
    : (typeof process.getuid === "function" ? process.getuid() : null);
  const log = overrides.log || ((line) => console.log(line));
  return {
    platform,
    source,
    home,
    stateDir: path.join(home, "state"),
    startupDir,
    launchAgentsDir,
    vbsPath,
    plistPath,
    useTask,
    spawnSyncImpl,
    spawnImpl,
    killImpl,
    getCommandLine,
    getCwd,
    isAlive,
    nodeBin,
    claudeBin,
    uid,
    log,
  };
}

function readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return null; }
}

function powershell(ctx, script) {
  if (!isWindows(ctx.platform)) return { status: 1, stdout: "", stderr: "not Windows" };
  return ctx.spawnSyncImpl("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], { windowsHide: true, encoding: "utf8" });
}

function registerTask(ctx) {
  if (!ctx.useTask) return false;
  const r = powershell(ctx, [
    `$a = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ([char]34 + ${psq(ctx.vbsPath)} + [char]34)`,
    "$t1 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1)",
    "$t2 = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME",
    "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2)",
    `Register-ScheduledTask -TaskName ${psq(TASK)} -Action $a -Trigger $t1,$t2 -Settings $s -Description 'Starts the Heartbeat listener if it stops reporting. Checks every minute.' -Force -ErrorAction Stop | Out-Null`,
  ].join("; "));
  return r.status === 0;
}

function removeTask(ctx) {
  if (!ctx.useTask) return;
  powershell(ctx, `Unregister-ScheduledTask -TaskName ${psq(TASK)} -Confirm:$false -ErrorAction SilentlyContinue`);
}

function listenerPid(ctx) {
  try {
    const raw = fs.readFileSync(path.join(ctx.stateDir, "listener.lock"), "utf8").trim();
    const n = Number(raw);
    return Number.isInteger(n) && n > 1 ? n : 0;
  } catch {
    return 0;
  }
}

/** True when a Windows sign-in VBS exists and runs a Heartbeat from some other folder. */
function otherWindowsStart(ctx) {
  if (!fs.existsSync(ctx.vbsPath)) return false;
  const raw = fs.readFileSync(ctx.vbsPath);
  const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.toString("utf16le") : raw.toString("utf8");
  return !text.includes(`"${ctx.home.replace(/"/g, '""')}"`);
}

function stopListener(ctx, { dryRun = false } = {}) {
  const lockPath = path.join(ctx.stateDir, "listener.lock");
  const pid = listenerPid(ctx);
  if (!pid) return { stopped: false, reason: "no listener lock" };

  if (!ctx.isAlive(pid)) {
    if (!dryRun) { try { fs.unlinkSync(lockPath); } catch {} }
    ctx.log(`${dryRun ? "[dry-run] would clear" : "cleared"} stale listener lock (process ${pid} is not running)`);
    return { stopped: false, reason: "stale lock (not running)", clearedLock: !dryRun };
  }

  if (isPosix(ctx.platform)) {
    const ownership = isOwnedListenerProcess(pid, ctx.home, {
      platform: ctx.platform,
      ...(ctx.getCommandLine ? { getCommandLine: ctx.getCommandLine } : {}),
      ...(ctx.getCwd ? { getCwd: ctx.getCwd } : {}),
    });
    if (!ownership.owned) {
      if (!dryRun) { try { fs.unlinkSync(lockPath); } catch {} }
      ctx.log(`refused to stop process ${pid}: ${ownership.reason}; ${dryRun ? "would remove" : "removed"} stale lock only`);
      return { stopped: false, refused: true, reason: ownership.reason };
    }
  }

  if (dryRun) {
    ctx.log(`[dry-run] would stop the listener (process ${pid})`);
    return { stopped: false, wouldStop: true, pid };
  }

  try {
    ctx.killImpl(pid, "SIGTERM");
    ctx.log(`stopped the listener (process ${pid})`);
  } catch {}
  try { fs.unlinkSync(lockPath); } catch {}
  return { stopped: true, pid };
}

export function runCheck(overrides = {}) {
  const ctx = resolveContext(overrides);
  const major = Number(process.versions.node.split(".")[0]);
  const connected = fs.existsSync(path.join(ctx.stateDir, "device.json"));

  if (isWindows(ctx.platform)) {
    const protocol = ctx.spawnSyncImpl("reg", ["query", "HKCR\\claude"], { windowsHide: true }).status === 0;
    const rows = [
      ["Windows", true],
      ["Node.js 18 or newer", major >= 18],
      ["Claude desktop app", protocol],
      ["Connected (club account, or your own Telegram bot)", connected],
    ];
    for (const [name, ok] of rows) ctx.log(`${ok ? "yes" : "NO "}  ${name}`);
    ctx.log(`Heartbeat folder: ${ctx.home}`);
    return { ok: major >= 18 && protocol, platform: ctx.platform, rows };
  }

  if (isMac(ctx.platform)) {
    let claudeVersion = "";
    if (ctx.claudeBin) {
      try {
        const v = ctx.spawnSyncImpl(ctx.claudeBin, ["--version"], { encoding: "utf8", timeout: 5000 });
        if (v.status === 0) claudeVersion = String(v.stdout || "").trim().split(/\r?\n/)[0];
      } catch {}
    }
    const cfg = readJsonSafe(path.join(ctx.stateDir, "config.json"));
    const folderVal = cfg?.direct?.folder || "";
    const folderOk = folderVal ? validateCwd(folderVal).ok : false;
    const rows = [
      ["macOS (CLI session backend)", true],
      ["Node.js 18 or newer", major >= 18],
      [`Claude Code CLI${ctx.claudeBin ? ` (${ctx.claudeBin}${claudeVersion ? `, ${claudeVersion}` : ""})` : ""}`, Boolean(ctx.claudeBin)],
      ["Connected (club account, or your own Telegram bot)", connected],
      ["Work folder set to an existing absolute path", folderOk],
    ];
    for (const [name, ok] of rows) ctx.log(`${ok ? "yes" : "NO "}  ${name}`);
    ctx.log(`Heartbeat folder: ${ctx.home}`);
    return { ok: major >= 18 && Boolean(ctx.claudeBin), platform: ctx.platform, claudeBin: ctx.claudeBin, rows };
  }

  ctx.log(`NO   Unsupported platform (${ctx.platform}); Heartbeat supports Windows and macOS`);
  ctx.log(`Heartbeat folder: ${ctx.home}`);
  return { ok: false, platform: ctx.platform, rows: [] };
}

export function runFiles(overrides = {}, { dryRun = false } = {}) {
  const ctx = resolveContext(overrides);
  const configPath = path.join(ctx.stateDir, "config.json");
  const configExists = fs.existsSync(configPath);
  const sameDir = path.resolve(ctx.source) === path.resolve(ctx.home);

  if (dryRun) {
    ctx.log(`[dry-run] Heartbeat folder: ${ctx.home}`);
    ctx.log(`[dry-run] state directory (${isPosix(ctx.platform) ? "0700" : "default"}): ${ctx.stateDir}`);
    ctx.log(`[dry-run] files (${FILES.length}): ${FILES.join(", ")}`);
    ctx.log(`[dry-run] config.json: ${configExists ? "preserve existing" : `create default (${isPosix(ctx.platform) ? "0600" : "default"})`}`);
    return { ok: true, dryRun: true, home: ctx.home, files: [...FILES], preservedConfig: configExists };
  }

  ensurePrivateDir(ctx.stateDir, ctx.platform);
  for (const sub of ["proposals", "requests", "results"]) {
    ensurePrivateDir(path.join(ctx.stateDir, sub), ctx.platform);
  }

  if (!sameDir) {
    for (const name of FILES) {
      fs.copyFileSync(path.join(ctx.source, name), path.join(ctx.home, name));
    }
  }

  // An update never overwrites your settings or existing state files.
  if (!configExists) {
    writePrivateFile(configPath, JSON.stringify(defaultConfig(ctx.platform), null, 2) + "\n", ctx.platform);
  } else {
    hardenPrivateFile(configPath, ctx.platform);
  }
  for (const secretName of ["device.json", "device.previous.json", "telegram.json", "telegram-token.txt"]) {
    hardenPrivateFile(path.join(ctx.stateDir, secretName), ctx.platform);
  }

  ctx.log(`installed ${FILES.length} files in ${ctx.home}: ${FILES.join(", ")}`);
  return { ok: true, dryRun: false, home: ctx.home, files: [...FILES], preservedConfig: configExists };
}

function parseBoolOpt(val, flagName) {
  if (val === true || val === "true") return { ok: true, value: true };
  if (val === false || val === "false") return { ok: true, value: false };
  return { ok: false, error: `${flagName} must be "true" or "false"` };
}

export function parseConfigureArgs(argv) {
  const opts = { dryRun: false, hasChanges: false, error: "" };
  const needVal = (i, flag) => {
    if (i + 1 >= argv.length) {
      opts.error = `${flag} requires a value`;
      return null;
    }
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") { opts.dryRun = true; continue; }
    if (a === "--mode") { const v = needVal(i++, a); if (v === null) return opts; opts.mode = v; opts.hasChanges = true; continue; }
    if (a === "--work-by-message") { const v = needVal(i++, a); if (v === null) return opts; opts.workByMessage = v; opts.hasChanges = true; continue; }
    if (a === "--deploy-by-message") { const v = needVal(i++, a); if (v === null) return opts; opts.deployByMessage = v; opts.hasChanges = true; continue; }
    if (a === "--folder") { const v = needVal(i++, a); if (v === null) return opts; opts.folder = v; opts.hasChanges = true; continue; }
    if (a === "--model") { const v = needVal(i++, a); if (v === null) return opts; opts.model = v; opts.hasChanges = true; continue; }
    if (a === "--effort") { const v = needVal(i++, a); if (v === null) return opts; opts.effort = v; opts.hasChanges = true; continue; }
    if (a === "--check-in-model") { const v = needVal(i++, a); if (v === null) return opts; opts.checkInModel = v; opts.hasChanges = true; continue; }
    if (a === "--check-in-effort") { const v = needVal(i++, a); if (v === null) return opts; opts.checkInEffort = v; opts.hasChanges = true; continue; }
    opts.error = `unknown configure option: ${a}`;
    return opts;
  }
  return opts;
}

/** Validate and persist non-secret settings in state/config.json. */
export function runConfigure(overrides = {}, options = {}) {
  const ctx = resolveContext(overrides);
  const dryRun = Boolean(options.dryRun);
  const configPath = path.join(ctx.stateDir, "config.json");
  const existing = readJsonSafe(configPath);
  const next = existing && typeof existing === "object"
    ? structuredClone(existing)
    : defaultConfig(ctx.platform);

  next.direct = next.direct && typeof next.direct === "object" ? { ...next.direct } : { folder: "", model: "", effort: "" };

  let changed = false;

  if (options.mode !== undefined) {
    const m = String(options.mode).trim().toLowerCase();
    if (m !== "shadow" && m !== "live") {
      ctx.log('ERROR --mode must be "shadow" or "live"');
      return { ok: false, exitCode: 2, error: 'invalid --mode; expected "shadow" or "live"' };
    }
    next.mode = m;
    changed = true;
  }

  if (options.workByMessage !== undefined) {
    const b = parseBoolOpt(options.workByMessage, "--work-by-message");
    if (!b.ok) { ctx.log(`ERROR ${b.error}`); return { ok: false, exitCode: 2, error: b.error }; }
    next.workByMessage = b.value;
    changed = true;
  }

  if (options.deployByMessage !== undefined) {
    const b = parseBoolOpt(options.deployByMessage, "--deploy-by-message");
    if (!b.ok) { ctx.log(`ERROR ${b.error}`); return { ok: false, exitCode: 2, error: b.error }; }
    next.deployByMessage = b.value;
    changed = true;
  }

  if (options.folder !== undefined) {
    if (isMac(ctx.platform)) {
      const check = validateCwd(options.folder);
      if (!check.ok) { ctx.log(`ERROR ${check.error}`); return { ok: false, exitCode: 2, error: check.error }; }
      next.direct.folder = check.cwd;
    } else {
      const raw = String(options.folder).trim();
      if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) {
        const msg = "--folder must be a non-empty folder name without control characters";
        ctx.log(`ERROR ${msg}`);
        return { ok: false, exitCode: 2, error: msg };
      }
      next.direct.folder = raw;
    }
    changed = true;
  }

  if (options.model !== undefined) {
    const check = validateModel(options.model);
    if (!check.ok) { ctx.log(`ERROR ${check.error}`); return { ok: false, exitCode: 2, error: check.error }; }
    next.direct.model = check.model;
    changed = true;
  }

  if (options.effort !== undefined) {
    const check = validateEffort(options.effort);
    if (!check.ok) { ctx.log(`ERROR ${check.error}`); return { ok: false, exitCode: 2, error: check.error }; }
    next.direct.effort = check.effort;
    changed = true;
  }

  if (options.checkInModel !== undefined || options.checkInEffort !== undefined) {
    next.checkIn = next.checkIn && typeof next.checkIn === "object" ? { ...next.checkIn } : {};
    if (options.checkInModel !== undefined) {
      const check = validateModel(options.checkInModel);
      if (!check.ok) { ctx.log(`ERROR ${check.error}`); return { ok: false, exitCode: 2, error: check.error }; }
      next.checkIn.model = check.model;
      changed = true;
    }
    if (options.checkInEffort !== undefined) {
      const check = validateEffort(options.checkInEffort);
      if (!check.ok) { ctx.log(`ERROR ${check.error}`); return { ok: false, exitCode: 2, error: check.error }; }
      next.checkIn.effort = check.effort;
      changed = true;
    }
  }

  if (!changed) {
    ctx.log("usage: node install.mjs configure [--mode shadow|live] [--work-by-message true|false] [--deploy-by-message true|false] [--folder /abs/path] [--model sonnet] [--effort medium] [--check-in-model haiku] [--check-in-effort low] [--dry-run]");
    return { ok: false, exitCode: 2, error: "no configuration options provided" };
  }

  const serialized = JSON.stringify(next, null, 2) + "\n";
  if (dryRun) {
    ctx.log(`[dry-run] would write ${configPath}:`);
    ctx.log(serialized.trimEnd());
    return { ok: true, dryRun: true, configPath, config: next };
  }

  ensurePrivateDir(ctx.stateDir, ctx.platform);
  writePrivateFile(configPath, serialized, ctx.platform);
  ctx.log(`updated ${configPath}`);
  ctx.log(`mode=${next.mode} | workByMessage=${next.workByMessage === true ? "true" : "false"} | deployByMessage=${next.deployByMessage !== false ? "true" : "false"} | folder=${next.direct.folder || "(unset)"} | model=${next.direct.model || "default"} | effort=${next.direct.effort || "default"}${next.checkIn ? ` | checkIn=${next.checkIn.model || "default"}/${next.checkIn.effort || "default"}` : ""}`);
  return { ok: true, dryRun: false, configPath, config: next };
}

export function runStatus(overrides = {}) {
  const ctx = resolveContext(overrides);
  const missingFiles = FILES.filter((f) => !fs.existsSync(path.join(ctx.home, f)));
  const device = readJsonSafe(path.join(ctx.stateDir, "device.json"));
  const cfg = readJsonSafe(path.join(ctx.stateDir, "config.json"));
  const paused = fs.existsSync(path.join(ctx.stateDir, "PAUSED"));
  const aliveInfo = readJsonSafe(path.join(ctx.stateDir, "listener.alive"));
  const pid = listenerPid(ctx);
  const pidAlive = pid ? ctx.isAlive(pid) : false;
  const ownership = pid && pidAlive && isPosix(ctx.platform)
    ? isOwnedListenerProcess(pid, ctx.home, {
      platform: ctx.platform,
      ...(ctx.getCommandLine ? { getCommandLine: ctx.getCommandLine } : {}),
      ...(ctx.getCwd ? { getCwd: ctx.getCwd } : {}),
    })
    : { owned: pidAlive, reason: pidAlive ? "alive" : "not running" };

  // Never print tokens, chat IDs, or private credentials.
  const connText = !device
    ? "not connected"
    : device.mode === "standalone"
      ? "standalone (own Telegram bot)"
      : `hosted${device.label ? ` (${device.label})` : ""}`;

  const backend = isWindows(ctx.platform) ? "Windows (Claude desktop app)" : isMac(ctx.platform) ? "macOS (Claude Code CLI)" : `unsupported (${ctx.platform})`;
  const modeVal = cfg?.mode === "live" ? "live" : "shadow";
  const workByMessage = cfg?.workByMessage === true;
  const deployByMessage = cfg?.deployByMessage !== false;
  const folder = cfg?.direct?.folder || "";
  const folderCheck = isMac(ctx.platform) && folder ? validateCwd(folder) : null;

  ctx.log(`Platform: ${backend}`);
  ctx.log(`Heartbeat folder: ${ctx.home} (${missingFiles.length === 0 ? `all ${FILES.length} files present` : `missing ${missingFiles.length} file(s)`})`);
  ctx.log(`Connection: ${connText}`);
  ctx.log(`Mode: ${modeVal}${paused ? " (PAUSED)" : ""} | workByMessage: ${workByMessage ? "on" : "off"} | deployByMessage: ${deployByMessage ? "ask" : "never"}`);
  ctx.log(`Direct folder: ${folder || "(not set)"}${folderCheck ? (folderCheck.ok ? " (valid absolute directory)" : ` (INVALID: ${folderCheck.error})`) : ""}`);
  if (isMac(ctx.platform)) {
    ctx.log(`Claude CLI: ${ctx.claudeBin || "not found"}`);
    ctx.log(`CLI permissions: mode=${cfg?.cli?.permissionMode || "dontAsk"} (no bypass, permission prompts=none)`);
    const la = isLaunchAgentOwnedBy(ctx.plistPath, ctx.home);
    ctx.log(`LaunchAgent (opt-in listener KeepAlive): ${!la.exists ? "not generated" : la.owned ? `present at ${ctx.plistPath}` : `belongs to another Heartbeat (${la.ownerHome || "unknown"})`}`);
  } else if (isWindows(ctx.platform)) {
    const vbsExists = fs.existsSync(ctx.vbsPath);
    ctx.log(`Startup VBS: ${!vbsExists ? "not installed" : otherWindowsStart(ctx) ? "belongs to another Heartbeat" : `present at ${ctx.vbsPath}`}`);
  }
  ctx.log(`Listener: ${pid && pidAlive && ownership.owned ? `running (pid ${pid}${aliveInfo?.phase ? `, phase=${aliveInfo.phase}` : ""})` : "stopped"}`);

  return {
    platform: ctx.platform,
    home: ctx.home,
    installed: missingFiles.length === 0,
    missingFiles,
    connected: Boolean(device),
    connectionMode: device ? (device.mode === "standalone" ? "standalone" : "hosted") : null,
    mode: modeVal,
    paused,
    workByMessage,
    deployByMessage,
    listenerRunning: Boolean(pid && pidAlive && ownership.owned),
  };
}

export function runAutostart(overrides = {}, { dryRun = false } = {}) {
  const ctx = resolveContext(overrides);

  if (isMac(ctx.platform)) {
    // Platform guard: macOS NEVER writes .vbs or calls Windows tools, and NEVER calls launchctl bootstrap.
    const connected = fs.existsSync(path.join(ctx.stateDir, "device.json"));
    if (!connected && !dryRun) {
      ctx.log("connect this computer first: node connect.mjs XXXX-XXXX or node telegram-setup.mjs");
      return { ok: false, exitCode: 1, error: "not connected" };
    }
    const la = isLaunchAgentOwnedBy(ctx.plistPath, ctx.home);
    if (la.exists && !la.owned) {
      ctx.log(`another Heartbeat already owns this LaunchAgent (${la.ownerHome || "unknown"}). Nothing was changed. Look at: ${ctx.plistPath}`);
      return { ok: false, exitCode: 1, error: "another Heartbeat owns LaunchAgent" };
    }
    if (!ctx.claudeBin) {
      ctx.log("Claude Code CLI not found; install it or set HEARTBEAT_CLAUDE_BIN before generating the LaunchAgent");
      return { ok: false, exitCode: 1, error: "claude CLI not found" };
    }

    const plist = buildLaunchAgentPlist({
      home: ctx.home,
      nodeBin: ctx.nodeBin,
      claudeBin: ctx.claudeBin,
      label: LAUNCH_AGENT_LABEL,
    });

    if (dryRun) {
      if (!connected) ctx.log("[dry-run] note: this computer is not connected yet (state/device.json missing)");
      ctx.log(`[dry-run] would write opt-in LaunchAgent (KeepAlive listener only, NOT enabled): ${ctx.plistPath}`);
      ctx.log(plist);
      return { ok: true, dryRun: true, plistPath: ctx.plistPath, plist };
    }

    ensurePrivateDir(ctx.stateDir, ctx.platform);
    fs.mkdirSync(ctx.launchAgentsDir, { recursive: true });
    writePrivateFile(ctx.plistPath, plist, ctx.platform);
    ctx.log(`generated opt-in LaunchAgent (background listener KeepAlive only; not enabled): ${ctx.plistPath}`);
    ctx.log(`to enable it later, run: launchctl bootstrap gui/$(id -u) ${JSON.stringify(ctx.plistPath)}`);
    ctx.log(`to disable it later, run: launchctl bootout gui/$(id -u)/${LAUNCH_AGENT_LABEL}`);
    return { ok: true, dryRun: false, plistPath: ctx.plistPath, plist, enabled: false };
  }

  if (isWindows(ctx.platform)) {
    const connected = fs.existsSync(path.join(ctx.stateDir, "device.json"));
    if (!connected && !dryRun) {
      ctx.log("connect this computer first: node connect.mjs XXXX-XXXX");
      return { ok: false, exitCode: 1, error: "not connected" };
    }
    const quoted = ctx.home.replace(/"/g, '""');
    if (otherWindowsStart(ctx)) {
      ctx.log(`another Heartbeat already starts at sign in. Nothing was changed. Look at: ${ctx.vbsPath}`);
      return { ok: false, exitCode: 1, error: "another Heartbeat owns Startup VBS" };
    }
    const script = [
      "' Heartbeat watchdog: starts the background listener, hidden, when it is not running.",
      "' It runs at sign in and once a minute. To stop it for good, run: node install.mjs stop",
      'Set fso = CreateObject("Scripting.FileSystemObject")',
      'Set sh = CreateObject("WScript.Shell")',
      `sh.CurrentDirectory = "${quoted}"`,
      "stale = True",
      'If fso.FileExists("state\\listener.alive") Then',
      '  age = DateDiff("s", fso.GetFile("state\\listener.alive").DateLastModified, Now)',
      "  If age >= 0 And age < 90 Then stale = False",
      "End If",
      "If stale Then",
      '  Set logf = fso.OpenTextFile("state\\watchdog.log", 8, True, -1)',
      '  logf.WriteLine Year(Now) & "-" & Right("0" & Month(Now), 2) & "-" & Right("0" & Day(Now), 2) & " " & FormatDateTime(Now, 4) & " listener not reporting; starting it"',
      "  logf.Close",
      '  sh.Run "cmd /c node listener.mjs >> state\\listener-console.log 2>&1", 0, False',
      "End If",
      "",
    ].join("\r\n");

    if (dryRun) {
      ctx.log(`[dry-run] would write Windows Startup script: ${ctx.vbsPath}`);
      ctx.log(`[dry-run] would register scheduled task "${TASK}": ${ctx.useTask ? "yes" : "no"}`);
      return { ok: true, dryRun: true, vbsPath: ctx.vbsPath };
    }

    fs.mkdirSync(ctx.startupDir, { recursive: true });
    fs.writeFileSync(ctx.vbsPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(script, "utf16le")]));
    stopListener(ctx);
    try { fs.unlinkSync(path.join(ctx.stateDir, "listener.alive")); } catch {}
    ctx.spawnImpl("wscript.exe", [ctx.vbsPath], { detached: true, stdio: "ignore" }).unref();
    const watched = registerTask(ctx);
    ctx.log(watched
      ? "the listener is running. It starts at every sign in, and a check every minute restarts it if it ever stops"
      : "the listener is running and will start at every sign in" + (ctx.useTask ? ". The every minute check could not be added on this computer, so if it stops, sign out and in again" : ""));
    return { ok: true, dryRun: false, vbsPath: ctx.vbsPath, watched };
  }

  ctx.log(`autostart is not supported on platform: ${ctx.platform}`);
  return { ok: false, exitCode: 1, error: "unsupported platform" };
}

export function runStop(overrides = {}, { dryRun = false } = {}) {
  const ctx = resolveContext(overrides);

  if (isMac(ctx.platform)) {
    const la = isLaunchAgentOwnedBy(ctx.plistPath, ctx.home);
    let bootedOut = false;
    let wasLoaded = false;
    let removedPlist = false;

    // Bootout an owned loaded LaunchAgent BEFORE killing the listener or removing the plist,
    // so launchd KeepAlive does not immediately respawn the listener.
    if (la.exists && la.owned) {
      if (ctx.uid === null || ctx.uid === undefined) {
        const msg = "could not determine current uid for launchctl bootout; stop aborted";
        ctx.log(`ERROR ${msg}`);
        return { ok: false, exitCode: 1, bootoutFailed: true, error: msg };
      }
      const domainTarget = `gui/${ctx.uid}/${LAUNCH_AGENT_LABEL}`;
      const printRes = ctx.spawnSyncImpl("launchctl", ["print", domainTarget], { encoding: "utf8", timeout: 10000 });
      if (printRes.error) {
        const msg = `launchctl print failed (${printRes.error.message || printRes.error}); refusing to claim stopped`;
        ctx.log(`ERROR ${msg}`);
        return { ok: false, exitCode: 1, bootoutFailed: true, error: msg };
      }
      wasLoaded = printRes.status === 0;
      if (wasLoaded) {
        if (dryRun) {
          ctx.log(`[dry-run] would run: launchctl bootout ${domainTarget}`);
        } else {
          const outRes = ctx.spawnSyncImpl("launchctl", ["bootout", domainTarget], { encoding: "utf8", timeout: 10000 });
          const combined = `${outRes.stderr || ""} ${outRes.stdout || ""}`.trim();
          const alreadyGone = /could not find service|service not found/i.test(combined);
          if (outRes.error || (outRes.status !== 0 && !alreadyGone)) {
            const detail = outRes.error?.message || combined || `exit code ${outRes.status}`;
            const msg = `launchctl bootout ${domainTarget} failed (${detail}); LaunchAgent may still be active, not claiming stopped`;
            ctx.log(`ERROR ${msg}`);
            return { ok: false, exitCode: 1, bootoutFailed: true, wasLoaded: true, error: msg };
          }
          bootedOut = outRes.status === 0;
          ctx.log(`booted out LaunchAgent (${domainTarget})`);
        }
      }
    }

    const listenerRes = stopListener(ctx, { dryRun });
    if (la.exists && la.owned) {
      if (dryRun) {
        ctx.log(`[dry-run] would remove LaunchAgent plist: ${ctx.plistPath}`);
      } else {
        fs.unlinkSync(ctx.plistPath);
        removedPlist = true;
      }
    }
    if (!dryRun) {
      try { fs.unlinkSync(path.join(ctx.stateDir, "listener.alive")); } catch {}
    }
    if (la.exists && !la.owned) {
      ctx.log(`left another Heartbeat's LaunchAgent in place (did not bootout or delete): ${ctx.plistPath}`);
      return { ok: true, dryRun, bootedOut: false, removedPlist: false, leftOtherLaunchAgent: true, listener: listenerRes };
    }
    ctx.log(dryRun
      ? `[dry-run] complete. Your files stay in ${ctx.home}.`
      : `stopped Heartbeat${bootedOut ? " (booted out LaunchAgent)" : ""}${removedPlist ? " and removed its LaunchAgent plist" : ""}. Your files stay in ${ctx.home}.`);
    return { ok: true, dryRun, wasLoaded, bootedOut, removedPlist, leftOtherLaunchAgent: false, listener: listenerRes };
  }

  if (isWindows(ctx.platform)) {
    const mine = !otherWindowsStart(ctx);
    if (mine) {
      if (dryRun) {
        if (ctx.useTask) ctx.log(`[dry-run] would remove scheduled task "${TASK}"`);
        if (fs.existsSync(ctx.vbsPath)) ctx.log(`[dry-run] would remove Startup VBS: ${ctx.vbsPath}`);
      } else {
        removeTask(ctx);
        if (fs.existsSync(ctx.vbsPath)) fs.unlinkSync(ctx.vbsPath);
      }
    }
    const listenerRes = stopListener(ctx, { dryRun });
    if (!dryRun) {
      try { fs.unlinkSync(path.join(ctx.stateDir, "listener.alive")); } catch {}
    }
    if (!mine) {
      ctx.log(`left another Heartbeat's sign in start in place: ${ctx.vbsPath}`);
      return { ok: true, dryRun, leftOtherVbs: true, listener: listenerRes };
    }
    ctx.log(dryRun
      ? `[dry-run] complete. Your files stay in ${ctx.home}.`
      : `removed the sign in start and the every minute check. Your files stay in ${ctx.home}.`);
    return { ok: true, dryRun, leftOtherVbs: false, listener: listenerRes };
  }

  const listenerRes = stopListener(ctx, { dryRun });
  return { ok: true, dryRun, listener: listenerRes };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const command = args[0] && !args[0].startsWith("-") ? args[0] : "check";
  const rest = args[0] && !args[0].startsWith("-") ? args.slice(1) : args;
  const dryRun = rest.includes("--dry-run");
  const commands = {
    check: () => runCheck(),
    files: () => runFiles({}, { dryRun }),
    configure: () => {
      const parsed = parseConfigureArgs(rest);
      if (parsed.error) {
        console.log(`ERROR ${parsed.error}`);
        return { ok: false, exitCode: 2 };
      }
      return runConfigure({}, parsed);
    },
    status: () => runStatus(),
    autostart: () => runAutostart({}, { dryRun }),
    stop: () => runStop({}, { dryRun }),
  };
  if (!commands[command]) {
    console.log("usage: node install.mjs check | files [--dry-run] | configure [options] | status | autostart [--dry-run] | stop [--dry-run]");
    process.exit(2);
  }
  const res = commands[command]();
  if (res && res.exitCode) process.exit(res.exitCode);
}
