import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCheckIn } from "../check-in.mjs";
import { runSmokeSession } from "../smoke-session.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(t, prefix = "hb-feat-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeClaude(dir, bodyJs, name = "fake-claude") {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${bodyJs}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

test("beat.mjs handles missing projects dir, parses transcripts, redacts secrets, and respects --dry", (t) => {
  const home = makeTempDir(t);
  const missingProjects = path.join(home, "no-such-projects");

  const skipRun = spawnSync(process.execPath, [path.join(REPO_ROOT, "beat.mjs"), "--dry"], {
    env: { ...process.env, HEARTBEAT_HOME: home, HEARTBEAT_PROJECTS_DIR: missingProjects },
    encoding: "utf8",
  });
  assert.equal(skipRun.status, 0);
  assert.equal(skipRun.stdout.trim(), "SKIP");
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false);

  // Create synthetic transcript with a secret and URL
  const projDir = path.join(home, "projects", "demo");
  fs.mkdirSync(projDir, { recursive: true });
  const tFile = path.join(projDir, "123e4567-e89b-12d3-a456-426614174000.jsonl");
  const lines = [
    JSON.stringify({ type: "user", cwd: "/Users/dev/demo-app", timestamp: new Date(Date.now() - 5 * 60_000).toISOString(), message: { content: "Build report" } }),
    JSON.stringify({ type: "assistant", message: { model: "claude-sonnet-4-5", content: [{ type: "text", text: "Failed with token sk-ant-api03-SECRET99999999 and https://secret.example.com" }] } }),
  ];
  fs.writeFileSync(tFile, lines.join("\n") + "\n");
  // Set mtime to 2 minutes ago so it counts as ended (> 90s old)
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(tFile, past, past);

  const realRun = spawnSync(process.execPath, [path.join(REPO_ROOT, "beat.mjs")], {
    env: { ...process.env, HEARTBEAT_HOME: home, HEARTBEAT_PROJECTS_DIR: path.join(home, "projects") },
    encoding: "utf8",
  });
  assert.equal(realRun.status, 0);
  assert.match(realRun.stdout, /PUSH: yes/);
  assert.match(realRun.stdout, /\[redacted\]/);
  assert.match(realRun.stdout, /\[link\]/);
  assert.equal(realRun.stdout.includes("SECRET99999999"), false);
  assert.equal(fs.statSync(path.join(home, "state", "last-beat.json")).mode & 0o777, 0o600);
});

test("ambition.mjs preserves long macOS absolute paths and respects shadow vs live mode", (t) => {
  const home = makeTempDir(t);
  const longFolder = `/Users/example/${"nested-project-folder/".repeat(7)}app`;
  const env = {
    ...process.env,
    HEARTBEAT_HOME: home,
    HEARTBEAT_PROJECTS_DIR: path.join(home, "no-projects"),
    HEARTBEAT_NOW: "2026-12-06T09:15:00.000Z",
  };

  const onRes = spawnSync(process.execPath, [path.join(REPO_ROOT, "ambition.mjs"), "on", "--times", "09:00,15:00"], { env, encoding: "utf8" });
  assert.equal(onRes.status, 0);

  fs.writeFileSync(path.join(home, "state", "goals.md"), `# My goals\n\n## Ship macOS port\n\nFinish the macOS CLI backend and offline tests for Heartbeat.\n\nFolder: ${longFolder}\n`);

  // Shadow mode commit logs to shadow-log.md without creating proposals
  const draft = [{
    title: "Verify macOS installation documentation",
    goal: "Ship macOS port",
    key: "verify-macos-docs",
    why: "Docs need review before release.",
    do: "Review README and CLAUDE setup steps for macOS CLI accuracy and list any missing details.",
    done: "A short markdown checklist in state/docs-check.md",
  }];
  fs.writeFileSync(path.join(home, "state", "ambition-draft.json"), JSON.stringify(draft));
  const shadowCommit = spawnSync(process.execPath, [path.join(REPO_ROOT, "ambition.mjs"), "commit"], { env, encoding: "utf8" });
  assert.equal(shadowCommit.status, 0);
  assert.match(shadowCommit.stdout, /Shadow mode/);
  assert.equal(fs.existsSync(path.join(home, "state", "proposals", "P1.json")), false);

  // Switch to live mode and commit -> creates P1.json with full long folder path
  const cfg = JSON.parse(fs.readFileSync(path.join(home, "state", "config.json"), "utf8"));
  cfg.mode = "live";
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify(cfg, null, 2));
  fs.writeFileSync(path.join(home, "state", "ambition-draft.json"), JSON.stringify(draft));
  const liveCommit = spawnSync(process.execPath, [path.join(REPO_ROOT, "ambition.mjs"), "commit"], { env, encoding: "utf8" });
  assert.equal(liveCommit.status, 0);
  const p1 = JSON.parse(fs.readFileSync(path.join(home, "state", "proposals", "P1.json"), "utf8"));
  assert.equal(p1.folder, longFolder);

  // send-brief.mjs --dry-run inspects ambition-send.json without network or deleting it
  const drySend = spawnSync(process.execPath, [path.join(REPO_ROOT, "send-brief.mjs"), "Check-in summary", "--ambition", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(drySend.status, 0);
  assert.match(drySend.stdout, /^DRY_RUN /);
  assert.equal(fs.existsSync(path.join(home, "state", "ambition-send.json")), true);
});

test("check-in.mjs one-shot runner: PAUSED, --dry-run, --prepare, idle skip, and Read/Write-only shadow run", async (t) => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t, "hb-bin-");
  const projectsDir = path.join(home, "projects");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({ mode: "shadow", workByMessage: false }));

  const env = { ...process.env, HEARTBEAT_HOME: home, HEARTBEAT_PROJECTS_DIR: projectsDir };

  // 1. PAUSED before run
  fs.writeFileSync(path.join(home, "state", "PAUSED"), "");
  const pausedLogs = [];
  const pausedRes = await runCheckIn({ home, root: REPO_ROOT, env, log: (l) => pausedLogs.push(l) });
  assert.equal(pausedRes.skipped, true);
  assert.equal(pausedRes.reason, "paused");
  fs.unlinkSync(path.join(home, "state", "PAUSED"));

  // 2. Idle skip (no projects changed, ambition off) -> never calls Claude CLI
  let cliRan = false;
  const idleRes = await runCheckIn({
    home,
    root: REPO_ROOT,
    env,
    spawnImpl: () => { cliRan = true; throw new Error("should not spawn"); },
    log: () => {},
  });
  assert.equal(idleRes.skipped, true);
  assert.equal(cliRan, false);

  // 3. --prepare backwards compatibility prints one-shot bundle for OpenBot
  const prepLogs = [];
  const prepRes = await runCheckIn({ home, root: REPO_ROOT, env, prepare: true, log: (l) => prepLogs.push(l) });
  assert.equal(prepRes.prepare, true);
  assert.match(prepLogs.join("\n"), /MODE: shadow/);
  assert.match(prepLogs.join("\n"), /--- BEAT ---/);
  // Reset last-beat.json written by --prepare so the ended transcript below (2 min old) is in window
  try { fs.unlinkSync(path.join(home, "state", "last-beat.json")); } catch {}

  // 4. Add a changed ended transcript -> --dry-run verifies Read/Write-only + isolation flags
  const demoDir = path.join(projectsDir, "demo");
  fs.mkdirSync(demoDir, { recursive: true });
  const tFile = path.join(demoDir, "session1.jsonl");
  fs.writeFileSync(tFile, JSON.stringify({ type: "user", cwd: "/Users/dev/app", timestamp: new Date(Date.now() - 180_000).toISOString(), message: { content: "Fix bug" } }) + "\n");
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(tFile, past, past);

  const dryRes = await runCheckIn({ home, root: REPO_ROOT, env, dryRun: true, log: () => {} });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.wouldSkip, false);
  assert.equal(dryRes.args.includes("--dangerously-skip-permissions"), false);
  assert.equal(dryRes.args.includes("--restricted"), true);
  assert.equal(dryRes.args.includes("--strict-mcp-config"), true);
  assert.equal(dryRes.args.includes("--safe-mode"), true);
  assert.equal(dryRes.args[dryRes.args.indexOf("--tools") + 1], "Read,Write");
  assert.equal(dryRes.args[dryRes.args.indexOf("--allowed-tools") + 1], "Read,Write");
  assert.equal(dryRes.args[dryRes.args.indexOf("--permission-prompts") + 1], "none");

  // 5. Shadow run: fake CLI writes state/brief-latest.md -> logs WOULD SEND, never invokes send-brief.mjs, advances last-beat.json
  const fakeCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    let stdin = "";
    for await (const chunk of process.stdin) stdin += chunk;
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    const hasDigest = stdin.includes("BEAT DIGEST") && !stdin.includes("{{HOME_DIR}}");
    if (hasDigest) {
      fs.writeFileSync(path.join(process.cwd(), "state", "brief-latest.md"), "11:45. One working session finished.\\nFinished: app bug fix.\\n");
    }
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Brief written." }));
  `);

  let sendCalled = false;
  const shadowRes = await runCheckIn({
    home,
    root: REPO_ROOT,
    env,
    claudeBin: fakeCli,
    spawnSyncImpl: (cmd, args, opts) => {
      if (String(args[0] || "").endsWith("send-brief.mjs")) sendCalled = true;
      return spawnSync(cmd, args, opts);
    },
    log: () => {},
  });
  assert.equal(shadowRes.ok, true);
  assert.equal(shadowRes.deliveryStatus, "shadow");
  assert.equal(shadowRes.delivered, false);
  assert.equal(sendCalled, false, "shadow mode must never invoke send-brief.mjs");
  assert.match(fs.readFileSync(path.join(home, "state", "shadow-log.md"), "utf8"), /WOULD SEND/);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), true);
});

test("check-in.mjs live delivery: deterministic send-brief.mjs via process.execPath, advances last-beat only on success, no duplicate resend", async (t) => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t, "hb-bin-");
  const projectsDir = path.join(home, "projects");
  fs.mkdirSync(path.join(home, "state", "proposals"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({ mode: "live", workByMessage: false }));

  const demoDir = path.join(projectsDir, "demo");
  fs.mkdirSync(demoDir, { recursive: true });
  const tFile = path.join(demoDir, "session-live.jsonl");
  fs.writeFileSync(tFile, JSON.stringify({ type: "user", cwd: "/Users/dev/app", timestamp: new Date(Date.now() - 180_000).toISOString(), message: { content: "Check tests" } }) + "\n");
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(tFile, past, past);

  const env = { ...process.env, HEARTBEAT_HOME: home, HEARTBEAT_PROJECTS_DIR: projectsDir };

  const fakeCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    fs.writeFileSync(path.join(process.cwd(), "state", "brief-latest.md"), "11:50. One session finished and needs your review.\\nNeeds you: confirm deploy check.\\nNext: prepare fix.\\n");
    fs.writeFileSync(path.join(process.cwd(), "state", "proposals", "P1.json"), JSON.stringify({ code: "P1", title: "Review deploy check", status: "open" }));
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Done." }));
  `, "fake-live-cli");

  // 1. Live delivery failure (`sent: false`) -> propagates error and does NOT advance last-beat.json
  const failedSendCalls = [];
  const failRes = await runCheckIn({
    home,
    root: REPO_ROOT,
    env,
    claudeBin: fakeCli,
    spawnSyncImpl: (cmd, args, opts) => {
      if (String(args[0] || "").endsWith("send-brief.mjs")) {
        failedSendCalls.push({ cmd, args });
        return { status: 0, stdout: '0 {"sent":false,"reason":"network down"}\n', stderr: "" };
      }
      return spawnSync(cmd, args, opts);
    },
    log: () => {},
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 1);
  assert.equal(failRes.deliveryFailed, true);
  assert.equal(failedSendCalls.length, 1);
  assert.equal(failedSendCalls[0].cmd, process.execPath);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false, "last-beat.json must NOT advance on delivery failure");

  // 2. Retry succeeds with a fresh updated brief -> sends once via process.execPath and advances last-beat.json
  const fakeCliRetry = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    fs.writeFileSync(path.join(process.cwd(), "state", "brief-latest.md"), "11:51. Retry brief: one session finished.\\nNeeds you: confirm deploy check.\\n");
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Done." }));
  `, "fake-live-retry");

  const okSendCalls = [];
  const okRes = await runCheckIn({
    home,
    root: REPO_ROOT,
    env,
    claudeBin: fakeCliRetry,
    spawnSyncImpl: (cmd, args, opts) => {
      if (String(args[0] || "").endsWith("send-brief.mjs")) {
        okSendCalls.push({ cmd, args });
        return { status: 0, stdout: '200 {"sent":true,"channel":"telegram"}\n', stderr: "" };
      }
      return spawnSync(cmd, args, opts);
    },
    log: () => {},
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.delivered, true);
  assert.equal(okRes.deliveryStatus, "sent");
  assert.equal(okSendCalls.length, 1);
  assert.equal(okSendCalls[0].cmd, process.execPath);
  assert.match(okSendCalls[0].args[1], /Retry brief/);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), true);

  // 3. Immediate subsequent check-in with no new session changes -> SKIPs cleanly and never resends
  let secondSend = false;
  const nextRes = await runCheckIn({
    home,
    root: REPO_ROOT,
    env,
    claudeBin: fakeCliRetry,
    spawnSyncImpl: (cmd, args, opts) => {
      if (String(args[0] || "").endsWith("send-brief.mjs")) secondSend = true;
      return spawnSync(cmd, args, opts);
    },
    log: () => {},
  });
  assert.equal(nextRes.ok, true);
  assert.equal(nextRes.skipped, true);
  assert.equal(secondSend, false);
});

test("check-in.mjs rejects stale/unmodified brief, permission denials, model errors, and mid-run PAUSED without advancing last-beat", async (t) => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t, "hb-bin-");
  const projectsDir = path.join(home, "projects");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({ mode: "live", workByMessage: false }));

  const demoDir = path.join(projectsDir, "demo");
  fs.mkdirSync(demoDir, { recursive: true });
  const tFile = path.join(demoDir, "session-edge.jsonl");
  fs.writeFileSync(tFile, JSON.stringify({ type: "user", cwd: "/Users/dev/app", timestamp: new Date(Date.now() - 180_000).toISOString(), message: { content: "Run check" } }) + "\n");
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(tFile, past, past);

  const env = { ...process.env, HEARTBEAT_HOME: home, HEARTBEAT_PROJECTS_DIR: projectsDir };
  const briefPath = path.join(home, "state", "brief-latest.md");
  const existingBrief = "10:00. Old brief from earlier run.\n";
  fs.writeFileSync(briefPath, existingBrief);

  let sendCount = 0;
  const guardedSpawnSync = (cmd, args, opts) => {
    if (String(args[0] || "").endsWith("send-brief.mjs")) {
      sendCount++;
      return { status: 0, stdout: '200 {"sent":true}\n', stderr: "" };
    }
    return spawnSync(cmd, args, opts);
  };

  // 1. Stale brief (model does not touch brief-latest.md)
  const noWriteCli = writeFakeClaude(binDir, `
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Forgot to write brief." }));
  `, "fake-no-write");
  const staleRes = await runCheckIn({ home, root: REPO_ROOT, env, claudeBin: noWriteCli, spawnSyncImpl: guardedSpawnSync, log: () => {} });
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.staleBrief, true);
  assert.equal(sendCount, 0);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false);

  // 2. Unmodified brief (model writes identical bytes as existing brief -> refuse to resend)
  const sameWriteCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    fs.writeFileSync(path.join(process.cwd(), "state", "brief-latest.md"), "10:00. Old brief from earlier run.\\n");
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Wrote identical." }));
  `, "fake-same-write");
  const sameRes = await runCheckIn({ home, root: REPO_ROOT, env, claudeBin: sameWriteCli, spawnSyncImpl: guardedSpawnSync, log: () => {} });
  assert.equal(sameRes.ok, false);
  assert.equal(sameRes.staleBrief, true);
  assert.equal(sendCount, 0);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false);

  // 3. Permission denial reported in CLI JSON output (even with exit code 0)
  const deniedCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    fs.writeFileSync(path.join(process.cwd(), "state", "brief-latest.md"), "11:55. Fresh brief but Bash denied.\\n");
    process.stdout.write(JSON.stringify({
      session_id: sid,
      is_error: false,
      permission_denials: [{ tool_name: "Bash" }],
      result: "Bash was denied.",
    }));
  `, "fake-denied");
  const deniedRes = await runCheckIn({ home, root: REPO_ROOT, env, claudeBin: deniedCli, spawnSyncImpl: guardedSpawnSync, log: () => {} });
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.permissionDenied, true);
  assert.equal(sendCount, 0);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false);

  // 4. Model non-zero failure -> propagates failure, does not send, does not advance last-beat.json
  const failModelCli = writeFakeClaude(binDir, `
    process.stderr.write("model error\\n");
    process.exit(1);
  `, "fake-model-fail");
  const modelFailRes = await runCheckIn({ home, root: REPO_ROOT, env, claudeBin: failModelCli, spawnSyncImpl: guardedSpawnSync, log: () => {} });
  assert.equal(modelFailRes.ok, false);
  assert.equal(modelFailRes.exitCode, 1);
  assert.equal(sendCount, 0);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false);

  // 5. Mid-run PAUSED created while model executes -> skips send and does NOT advance last-beat.json
  const pauseDuringCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    fs.writeFileSync(path.join(process.cwd(), "state", "brief-latest.md"), "11:56. Fresh brief during pause.\\n");
    fs.writeFileSync(path.join(process.cwd(), "state", "PAUSED"), "");
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Done." }));
  `, "fake-pause-midrun");
  const pausedMid = await runCheckIn({ home, root: REPO_ROOT, env, claudeBin: pauseDuringCli, spawnSyncImpl: guardedSpawnSync, log: () => {} });
  assert.equal(pausedMid.ok, true);
  assert.equal(pausedMid.skipped, true);
  assert.equal(pausedMid.reason, "paused");
  assert.equal(sendCount, 0);
  assert.equal(fs.existsSync(path.join(home, "state", "last-beat.json")), false);
});

test("smoke-session.mjs enforces Read/Write-only permissions, validates target filename, and verifies hello.txt via fake CLI", async (t) => {
  const workDir = makeTempDir(t, "hb-smoke-work-");
  const binDir = makeTempDir(t, "hb-smoke-bin-");

  // Rejects path traversal filename and ambiguous folder
  assert.equal((await runSmokeSession({ folder: workDir, file: "../escape.txt", log: () => {} })).ok, false);
  assert.equal((await runSmokeSession({ folder: "not-absolute", file: "hello.txt", log: () => {} })).ok, false);

  // --dry-run inspects Read,Write-only args without touching filesystem
  const dry = await runSmokeSession({
    folder: workDir,
    file: "hello.txt",
    model: "sonnet",
    effort: "low",
    dryRun: true,
    log: () => {},
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.args[dry.args.indexOf("--tools") + 1], "Read,Write");
  assert.equal(dry.args[dry.args.indexOf("--allowed-tools") + 1], "Read,Write");
  assert.equal(dry.args[dry.args.indexOf("--permission-prompts") + 1], "none");
  assert.equal(fs.existsSync(path.join(workDir, "hello.txt")), false);

  // Fake CLI creates hello.txt in exact working folder and returns result
  const fakeCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    fs.writeFileSync(path.join(process.cwd(), "hello.txt"), "it works\\n");
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "Created hello.txt with it works." }));
  `, "fake-smoke-cli");

  const ran = await runSmokeSession({
    folder: workDir,
    file: "hello.txt",
    text: "it works",
    model: "sonnet",
    effort: "low",
    claudeBin: fakeCli,
    log: () => {},
  });
  assert.equal(ran.ok, true);
  assert.equal(ran.fileCreated, true);
  assert.equal(ran.fileContent, "it works");
  assert.match(ran.result, /Created hello\.txt/);
});
