import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildLaunchAgentPlist,
  FILES,
  isLaunchAgentOwnedBy,
  LAUNCH_AGENT_LABEL,
  parseConfigureArgs,
  plistOwnerHome,
  runAutostart,
  runCheck,
  runConfigure,
  runFiles,
  runStatus,
  runStop,
} from "../install.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(t, prefix = "hb-install-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("install files copies exact file list, sets 0700/0600 permissions, and preserves existing state", (t) => {
  for (const name of FILES) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, name)), `missing file in repo: ${name}`);
  }

  const home = path.join(makeTempDir(t), "Heartbeat");
  const dryLogs = [];
  const dryRes = runFiles({ platform: "darwin", source: REPO_ROOT, home, log: (l) => dryLogs.push(l) }, { dryRun: true });
  assert.equal(dryRes.ok, true);
  assert.equal(fs.existsSync(home), false, "--dry-run must not create directories");

  const logs = [];
  const res = runFiles({ platform: "darwin", source: REPO_ROOT, home, log: (l) => logs.push(l) });
  assert.equal(res.ok, true);
  assert.equal(res.preservedConfig, false);

  const installedTop = fs.readdirSync(home).filter((n) => n !== "state").sort();
  assert.deepEqual(installedTop, [...FILES].sort(), "installed files must match exact FILES list");

  const stateMode = fs.statSync(path.join(home, "state")).mode & 0o777;
  assert.equal(stateMode, 0o700, `expected state/ mode 0700, got ${stateMode.toString(8)}`);

  const cfgPath = path.join(home, "state", "config.json");
  const cfgMode = fs.statSync(cfgPath).mode & 0o777;
  assert.equal(cfgMode, 0o600, `expected config.json mode 0600, got ${cfgMode.toString(8)}`);

  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(cfg.mode, "shadow");
  assert.equal(cfg.workByMessage, false);
  assert.equal(cfg.deployByMessage, true);
  assert.equal(cfg.cli.permissionMode, "dontAsk");

  // Customize config & add fake state files with loose permissions; re-install must preserve contents and harden perms.
  cfg.mode = "live";
  cfg.direct.folder = "/tmp/my-custom-folder";
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o644 });
  fs.chmodSync(cfgPath, 0o644);
  const devPath = path.join(home, "state", "device.json");
  fs.writeFileSync(devPath, JSON.stringify({ mode: "standalone" }), { mode: 0o644 });
  fs.chmodSync(devPath, 0o644);
  const goalsPath = path.join(home, "state", "goals.md");
  fs.writeFileSync(goalsPath, "# My custom goals\n");

  const res2 = runFiles({ platform: "darwin", source: REPO_ROOT, home, log: () => {} });
  assert.equal(res2.preservedConfig, true);
  const cfgAfter = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(cfgAfter.mode, "live");
  assert.equal(cfgAfter.direct.folder, "/tmp/my-custom-folder");
  assert.equal(fs.readFileSync(goalsPath, "utf8"), "# My custom goals\n");
  assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(devPath).mode & 0o777, 0o600);
});

test("status never prints tokens or chat IDs", (t) => {
  const home = path.join(makeTempDir(t), "Heartbeat");
  runFiles({ platform: "darwin", source: REPO_ROOT, home, log: () => {} });
  const fakeDeviceToken = "aoc_dev_SUPER_SECRET_TOKEN_DO_NOT_PRINT_12345";
  const fakeBotToken = "987654321:AAFakeBotTokenMustNeverAppearInStatusOutput123456";
  const fakeChatId = "5551234567";
  fs.writeFileSync(path.join(home, "state", "device.json"), JSON.stringify({ token: fakeDeviceToken, base: "https://example.invalid", label: "My Mac" }));
  fs.writeFileSync(path.join(home, "state", "telegram.json"), JSON.stringify({ token: fakeBotToken, chatId: fakeChatId }));

  const lines = [];
  const status = runStatus({ platform: "darwin", home, claudeBin: "/usr/local/bin/claude", log: (l) => lines.push(l) });
  const combined = lines.join("\n");
  assert.equal(status.connected, true);
  assert.equal(combined.includes(fakeDeviceToken), false);
  assert.equal(combined.includes(fakeBotToken), false);
  assert.equal(combined.includes(fakeChatId), false);
  assert.match(combined, /macOS \(Claude Code CLI\)/);
  assert.match(combined, /workByMessage: off/);
});

test("macOS LaunchAgent escaping, KeepAlive-only (no schedule), never writes VBS, never runs launchctl", (t) => {
  const root = makeTempDir(t);
  const trickyHome = path.join(root, `O'Brien & Co <"Test">`, "Heartbeat");
  const launchAgentsDir = path.join(root, "LaunchAgents");
  const startupDir = path.join(root, "Startup");
  const claudeBin = path.join(root, `claude & bin's`);

  runFiles({ platform: "darwin", source: REPO_ROOT, home: trickyHome, log: () => {} });
  fs.writeFileSync(path.join(trickyHome, "state", "device.json"), JSON.stringify({ mode: "standalone" }));

  const plist = buildLaunchAgentPlist({
    home: trickyHome,
    nodeBin: "/opt/homebrew/bin/node",
    claudeBin,
  });

  // Verify XML escaping & KeepAlive & absence of periodic schedule keys
  assert.match(plist, /&amp;/);
  assert.match(plist, /&apos;/);
  assert.match(plist, /&lt;/);
  assert.match(plist, /&gt;/);
  assert.match(plist, /&quot;/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  assert.equal(/StartInterval|StartCalendarInterval/.test(plist), false, "LaunchAgent must NOT contain a schedule");
  assert.equal(plistOwnerHome(plist), path.resolve(trickyHome));

  let spawnedSomething = false;
  const logs = [];
  const res = runAutostart({
    platform: "darwin",
    home: trickyHome,
    launchAgentsDir,
    startupDir,
    nodeBin: "/opt/homebrew/bin/node",
    claudeBin,
    spawnImpl: () => { spawnedSomething = true; return { unref() {} }; },
    spawnSyncImpl: () => { spawnedSomething = true; return { status: 0 }; },
    log: (l) => logs.push(l),
  });

  assert.equal(res.ok, true);
  assert.equal(res.enabled, false);
  assert.equal(spawnedSomething, false, "macOS autostart must NOT run launchctl or wscript");
  assert.equal(fs.existsSync(path.join(startupDir, "Heartbeat Listener.vbs")), false, "macOS must NEVER write .vbs");
  assert.equal(fs.existsSync(res.plistPath), true);
  assert.equal(isLaunchAgentOwnedBy(res.plistPath, trickyHome).owned, true);
  // Prefix collision trap: /.../Heartbeat must NOT falsely own /.../Heartbeat2
  assert.equal(isLaunchAgentOwnedBy(res.plistPath, `${trickyHome}2`).owned, false);
});

test("macOS stop safety & ownership: refuses foreign plist, refuses killing unrelated or foreign listener PID", (t) => {
  const root = makeTempDir(t);
  const homeA = path.join(root, "Heartbeat");
  const homeB = path.join(root, "Heartbeat-other");
  const launchAgentsDir = path.join(root, "LaunchAgents");
  const plistPath = path.join(launchAgentsDir, `${LAUNCH_AGENT_LABEL}.plist`);

  runFiles({ platform: "darwin", source: REPO_ROOT, home: homeA, log: () => {} });
  runFiles({ platform: "darwin", source: REPO_ROOT, home: homeB, log: () => {} });
  fs.writeFileSync(path.join(homeA, "state", "device.json"), JSON.stringify({ mode: "standalone" }));
  fs.writeFileSync(path.join(homeB, "state", "device.json"), JSON.stringify({ mode: "standalone" }));

  // Generate LaunchAgent owned by homeB
  const genB = runAutostart({
    platform: "darwin",
    home: homeB,
    launchAgentsDir,
    nodeBin: "/opt/homebrew/bin/node",
    claudeBin: "/usr/local/bin/claude",
    log: () => {},
  });
  assert.equal(genB.ok, true);

  // homeA autostart must refuse to overwrite homeB's LaunchAgent
  const genA = runAutostart({
    platform: "darwin",
    home: homeA,
    launchAgentsDir,
    nodeBin: "/opt/homebrew/bin/node",
    claudeBin: "/usr/local/bin/claude",
    log: () => {},
  });
  assert.equal(genA.ok, false);

  // Case 1: homeA lock points to unrelated process (e.g. Safari) -> must NOT kill or call launchctl!
  fs.writeFileSync(path.join(homeA, "state", "listener.lock"), "42424");
  const killed = [];
  const launchctlCalls = [];
  const mockLaunchctl = (cmd, args) => {
    launchctlCalls.push([cmd, ...args]);
    return { status: 1, stdout: "", stderr: "Could not find service" };
  };
  const stopUnrelated = runStop({
    platform: "darwin",
    home: homeA,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: mockLaunchctl,
    isAlive: (pid) => pid === 42424,
    getCommandLine: () => "/Applications/Safari.app/Contents/MacOS/Safari",
    killImpl: (pid, sig) => killed.push({ pid, sig }),
    log: () => {},
  });
  assert.equal(killed.length, 0, "must never kill an unrelated process");
  assert.equal(launchctlCalls.length, 0, "must never call launchctl for a foreign LaunchAgent");
  assert.equal(stopUnrelated.listener.refused, true);
  assert.equal(stopUnrelated.leftOtherLaunchAgent, true);
  assert.equal(fs.existsSync(plistPath), true, "must NOT delete homeB's LaunchAgent");

  // Case 2: homeA lock points to homeB's listener -> must NOT kill!
  fs.writeFileSync(path.join(homeA, "state", "listener.lock"), "42425");
  const stopForeignListener = runStop({
    platform: "darwin",
    home: homeA,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: mockLaunchctl,
    isAlive: (pid) => pid === 42425,
    getCommandLine: () => `/opt/homebrew/bin/node ${path.join(homeB, "listener.mjs")}`,
    killImpl: (pid, sig) => killed.push({ pid, sig }),
    log: () => {},
  });
  assert.equal(killed.length, 0, "must never kill another Heartbeat's listener");
  assert.equal(stopForeignListener.listener.refused, true);

  // Case 3: relative invocation (`node listener.mjs`) checks cwd ownership on macOS
  fs.writeFileSync(path.join(homeA, "state", "listener.lock"), "42427");
  const stopRelForeign = runStop({
    platform: "darwin",
    home: homeA,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: mockLaunchctl,
    isAlive: (pid) => pid === 42427,
    getCommandLine: () => "node listener.mjs",
    getCwd: () => homeB,
    killImpl: (pid, sig) => killed.push({ pid, sig }),
    log: () => {},
  });
  assert.equal(killed.length, 0, "must never kill relative listener from another cwd");
  assert.equal(stopRelForeign.listener.refused, true);

  fs.writeFileSync(path.join(homeA, "state", "listener.lock"), "42428");
  const stopRelUnknown = runStop({
    platform: "darwin",
    home: homeA,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: mockLaunchctl,
    isAlive: (pid) => pid === 42428,
    getCommandLine: () => "node listener.mjs",
    getCwd: () => "",
    killImpl: (pid, sig) => killed.push({ pid, sig }),
    log: () => {},
  });
  assert.equal(killed.length, 0, "must fail closed when relative listener cwd cannot be verified");
  assert.equal(stopRelUnknown.listener.refused, true);

  // Case 4: homeB stop with owned loaded LaunchAgent: dry-run never runs bootout/kill/unlink
  fs.writeFileSync(path.join(homeB, "state", "listener.lock"), "42426");
  const dryEvents = [];
  const dryStop = runStop({
    platform: "darwin",
    home: homeB,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: (cmd, args) => {
      dryEvents.push(`${cmd} ${args.join(" ")}`);
      return { status: 0, stdout: "state = running", stderr: "" };
    },
    isAlive: (pid) => pid === 42426,
    getCommandLine: () => `/opt/homebrew/bin/node ${path.join(homeB, "listener.mjs")}`,
    killImpl: () => { dryEvents.push("kill"); },
    log: () => {},
  }, { dryRun: true });
  assert.equal(dryStop.ok, true);
  assert.deepEqual(dryEvents, [`launchctl print gui/501/${LAUNCH_AGENT_LABEL}`]);
  assert.equal(fs.existsSync(plistPath), true);

  // Case 5: unexpected launchctl bootout failure must NOT claim stopped or delete plist
  const failStop = runStop({
    platform: "darwin",
    home: homeB,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: (_cmd, args) => {
      if (args[0] === "print") return { status: 0, stdout: "state = running", stderr: "" };
      if (args[0] === "bootout") return { status: 5, stdout: "", stderr: "Boot-out failed: 5: Input/output error" };
      return { status: 1, stdout: "", stderr: "" };
    },
    isAlive: (pid) => pid === 42426,
    getCommandLine: () => `/opt/homebrew/bin/node ${path.join(homeB, "listener.mjs")}`,
    killImpl: (pid, sig) => killed.push({ pid, sig }),
    log: () => {},
  });
  assert.equal(failStop.ok, false);
  assert.equal(failStop.exitCode, 1);
  assert.equal(failStop.bootoutFailed, true);
  assert.equal(killed.length, 0, "must not kill listener when bootout failed unexpectedly");
  assert.equal(fs.existsSync(plistPath), true, "must not delete plist when bootout failed");

  // Case 6: homeB stop with owned loaded LaunchAgent -> bootout BEFORE kill and plist removal!
  const order = [];
  const stopOwned = runStop({
    platform: "darwin",
    home: homeB,
    launchAgentsDir,
    uid: 501,
    spawnSyncImpl: (cmd, args) => {
      order.push(`${cmd}:${args[0]}:${args[1]}`);
      return { status: 0, stdout: "", stderr: "" };
    },
    isAlive: (pid) => pid === 42426,
    getCommandLine: () => `/opt/homebrew/bin/node ${path.join(homeB, "listener.mjs")}`,
    killImpl: (pid, sig) => {
      order.push(`kill:${pid}:${sig}`);
      assert.equal(fs.existsSync(plistPath), true, "plist should still exist until after bootout");
      killed.push({ pid, sig });
    },
    log: () => {},
  });
  assert.equal(stopOwned.ok, true);
  assert.equal(stopOwned.bootedOut, true);
  assert.equal(stopOwned.removedPlist, true);
  assert.equal(fs.existsSync(plistPath), false);
  assert.deepEqual(order, [
    `launchctl:print:gui/501/${LAUNCH_AGENT_LABEL}`,
    `launchctl:bootout:gui/501/${LAUNCH_AGENT_LABEL}`,
    "kill:42426:SIGTERM",
  ]);
  assert.deepEqual(killed, [{ pid: 42426, sig: "SIGTERM" }]);
});

test("install configure validates and writes non-secret settings with 0600 permissions and dry-run support", (t) => {
  const root = makeTempDir(t);
  const home = path.join(root, "Heartbeat");
  const workDir = makeTempDir(t, "hb-work-");
  runFiles({ platform: "darwin", source: REPO_ROOT, home, log: () => {} });

  // Dry-run does not modify config.json
  const parsed = parseConfigureArgs([
    "--mode", "live",
    "--work-by-message", "true",
    "--folder", workDir,
    "--model", "sonnet",
    "--effort", "medium",
    "--check-in-model", "haiku",
    "--check-in-effort", "low",
    "--dry-run",
  ]);
  assert.equal(parsed.error, "");
  const dryRes = runConfigure({ platform: "darwin", home, log: () => {} }, parsed);
  assert.equal(dryRes.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, "state", "config.json"), "utf8")).mode, "shadow");

  // Real configure writes validated non-secret settings and preserves cli defaults
  const liveRes = runConfigure({ platform: "darwin", home, log: () => {} }, { ...parsed, dryRun: false });
  assert.equal(liveRes.ok, true);
  const cfgPath = path.join(home, "state", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  assert.equal(cfg.mode, "live");
  assert.equal(cfg.workByMessage, true);
  assert.equal(cfg.direct.folder, fs.realpathSync(workDir));
  assert.equal(cfg.direct.model, "sonnet");
  assert.equal(cfg.direct.effort, "medium");
  assert.equal(cfg.checkIn.model, "haiku");
  assert.equal(cfg.checkIn.effort, "low");
  assert.equal(cfg.cli.permissionMode, "dontAsk");
  assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);

  // Invalid inputs are rejected cleanly
  assert.equal(runConfigure({ platform: "darwin", home, log: () => {} }, { mode: "invalid" }).ok, false);
  assert.equal(runConfigure({ platform: "darwin", home, log: () => {} }, { workByMessage: "yes" }).ok, false);
  assert.equal(runConfigure({ platform: "darwin", home, log: () => {} }, { folder: "ambiguous-name" }).ok, false);
  assert.equal(runConfigure({ platform: "darwin", home, log: () => {} }, { checkInModel: "--bad" }).ok, false);
  assert.equal(runConfigure({ platform: "darwin", home, log: () => {} }, { checkInEffort: "extreme" }).ok, false);
});

test("Windows autostart behavior preserved when platform=win32", (t) => {
  const root = makeTempDir(t);
  const home = path.join(root, "Heartbeat");
  const startupDir = path.join(root, "Startup");
  runFiles({ platform: "win32", source: REPO_ROOT, home, log: () => {} });
  fs.writeFileSync(path.join(home, "state", "device.json"), JSON.stringify({ mode: "standalone" }));

  const spawned = [];
  const res = runAutostart({
    platform: "win32",
    home,
    startupDir,
    noTask: true,
    spawnImpl: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} }; },
    log: () => {},
  });
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(path.join(startupDir, "Heartbeat Listener.vbs")), true);
  assert.equal(spawned[0].cmd, "wscript.exe");
});

test("check dispatches cleanly on macOS without calling reg", (t) => {
  const home = makeTempDir(t);
  let calledCmd = "";
  const logs = [];
  const res = runCheck({
    platform: "darwin",
    home,
    claudeBin: "/usr/local/bin/claude",
    spawnSyncImpl: (cmd) => { calledCmd = cmd; return { status: 0, stdout: "2.1.337 (Claude Code)\n" }; },
    log: (l) => logs.push(l),
  });
  assert.equal(res.ok, true);
  assert.equal(calledCmd, "/usr/local/bin/claude");
  assert.match(logs.join("\n"), /macOS \(CLI session backend\)/);
  assert.match(logs.join("\n"), /Claude Code CLI/);
});
