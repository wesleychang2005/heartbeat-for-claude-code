import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createListenerRuntime, getSessionBackend } from "../listener.mjs";
import { validateSessionId } from "../session-cli.mjs";

function makeTempDir(t, prefix = "hb-listener-test-") {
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

test("getSessionBackend dispatches cleanly by platform", () => {
  assert.equal(getSessionBackend("darwin"), "macos-cli");
  assert.equal(getSessionBackend("win32"), "windows-desktop");
  assert.equal(getSessionBackend("linux"), "unsupported");
});

test("macOS listener starts proposal via CLI, links UUID immediately without 48s scan, and reports result", async (t) => {
  const home = makeTempDir(t, "hb-home-");
  const workDir = makeTempDir(t, "hb-work-");
  const binDir = makeTempDir(t, "hb-bin-");

  fs.mkdirSync(path.join(home, "state", "proposals"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({
    mode: "live",
    workByMessage: false,
    deployByMessage: false,
    direct: { folder: workDir, model: "sonnet", effort: "medium" },
    cli: { permissionMode: "dontAsk" },
  }));
  fs.writeFileSync(path.join(home, "state", "proposals", "P1.json"), JSON.stringify({
    code: "P1",
    title: "Summarize README",
    folder: workDir,
    model: "sonnet",
    effort: "low",
    status: "open",
    expires: new Date(Date.now() + 3600_000).toISOString(),
  }));
  fs.writeFileSync(path.join(home, "state", "proposals", "P1.md"), "# Summarize README\nRead README and report.\n");

  const fakeCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    let stdin = "";
    for await (const chunk of process.stdin) stdin += chunk;
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    const m = stdin.match(/in (\\S+results\\/P1\\.md)/);
    if (m) fs.writeFileSync(m[1], "Finished summarizing README with zero issues.");
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: "fallback text" }));
  `);

  const calls = [];
  let psCalled = false;
  let desktopScanCalled = false;
  const rt = createListenerRuntime({
    platform: "darwin",
    home,
    claudeBin: fakeCli,
    callFn: async (payload) => { calls.push(payload); return { status: 200, json: { sent: true, channel: "telegram" } }; },
    runHelperFn: async () => { psCalled = true; return "SEND pressed"; },
    linkSessionFn: async () => { desktopScanCalled = true; },
    logFn: () => {},
  });

  const t0 = Date.now();
  await rt.start("P1");
  const elapsedStart = Date.now() - t0;

  assert.equal(psCalled, false, "macOS must never invoke Windows PowerShell helper");
  assert.equal(desktopScanCalled, false, "macOS must never run 48s desktop linkSession scan");
  assert.ok(elapsedStart < 2000, `start should return immediately after spawn, took ${elapsedStart}ms`);

  await rt.waitForWatchers();

  const saved = JSON.parse(fs.readFileSync(path.join(home, "state", "proposals", "P1.json"), "utf8"));
  assert.equal(saved.status, "done");
  assert.equal(saved.backend, "cli");
  assert.ok(validateSessionId(saved.sessionId).ok);
  assert.match(saved.result, /Finished summarizing README/);

  assert.equal(calls[0].op, "result");
  assert.equal(calls[0].state, "started");
  assert.equal(calls[1].op, "result");
  assert.equal(calls[1].state, "done");
  assert.equal(calls[2].op, "send");
  assert.match(calls[2].body, /Finished summarizing README/);
});

test("macOS listener resumes CLI session UUID on follow-up and falls back on non-UUID", async (t) => {
  const home = makeTempDir(t, "hb-home-");
  const workDir = makeTempDir(t, "hb-work-");
  const binDir = makeTempDir(t, "hb-bin-");

  fs.mkdirSync(path.join(home, "state", "requests"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({
    mode: "live",
    workByMessage: true,
    direct: { folder: workDir, model: "sonnet", effort: "low" },
  }));

  const prevUuid = "123e4567-e89b-12d3-a456-426614174000";
  fs.writeFileSync(path.join(home, "state", "requests", "R1.json"), JSON.stringify({
    code: "R1",
    title: "Initial task",
    folder: workDir,
    sessionId: prevUuid,
    status: "done",
    result: "Draft complete.",
  }));
  // Legacy desktop ID should trigger fallback to new CLI session
  fs.writeFileSync(path.join(home, "state", "requests", "R2.json"), JSON.stringify({
    code: "R2",
    title: "Legacy desktop task",
    folder: workDir,
    sessionId: "local_123e4567-e89b-12d3-a456-426614174000",
    status: "done",
    result: "Old result.",
  }));

  const seenArgs = [];
  const fakeCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    const args = process.argv.slice(2);
    const logPath = process.env.TEST_ARGV_LOG;
    fs.appendFileSync(logPath, JSON.stringify(args) + "\\n");
    const rIdx = args.indexOf("--resume");
    const sIdx = args.indexOf("--session-id");
    const sid = rIdx !== -1 ? args[rIdx + 1] : args[sIdx + 1];
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: rIdx !== -1 ? "Resumed reply ok" : "New session fallback ok" }));
  `);
  const argvLog = path.join(home, "argv.jsonl");
  process.env.TEST_ARGV_LOG = argvLog;
  t.after(() => { delete process.env.TEST_ARGV_LOG; });

  const calls = [];
  const rt = createListenerRuntime({
    platform: "darwin",
    home,
    claudeBin: fakeCli,
    callFn: async (p) => { calls.push(p); return { status: 200, json: { sent: true, channel: "telegram" } }; },
    logFn: () => {},
  });

  // Launch concurrently without artificially serializing; match invocations by flags/session IDs.
  await Promise.all([
    rt.startRequest({ code: "R3", text: "Please tighten paragraph two", followOf: "R1" }),
    rt.startRequest({ code: "R4", text: "Continue legacy task", followOf: "R2" }),
  ]);
  await rt.waitForWatchers();

  const invocations = fs.readFileSync(argvLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(invocations.length, 2);

  const resumeInv = invocations.find((args) => args.includes("--resume"));
  const newInv = invocations.find((args) => args.includes("--session-id"));
  assert.ok(resumeInv, "expected one invocation with --resume");
  assert.equal(resumeInv[resumeInv.indexOf("--resume") + 1], prevUuid);
  assert.equal(resumeInv.includes("--session-id"), false);

  assert.ok(newInv, "expected one fallback invocation with --session-id");
  assert.equal(newInv.includes("--resume"), false);
  const fallbackSid = newInv[newInv.indexOf("--session-id") + 1];
  assert.ok(validateSessionId(fallbackSid).ok);

  const r3 = JSON.parse(fs.readFileSync(path.join(home, "state", "requests", "R3.json"), "utf8"));
  const r4 = JSON.parse(fs.readFileSync(path.join(home, "state", "requests", "R4.json"), "utf8"));
  assert.equal(r3.status, "done");
  assert.equal(r3.sessionId, prevUuid);
  assert.equal(r3.result, "Resumed reply ok");
  assert.equal(r4.status, "done");
  assert.equal(r4.sessionId, fallbackSid);
  assert.equal(r4.result, "New session fallback ok");
});

test("macOS listener rejects ambiguous folder names cleanly and reports start failure", async (t) => {
  const home = makeTempDir(t, "hb-home-");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({
    mode: "live",
    direct: { folder: "ambiguous-folder-name", model: "sonnet", effort: "" },
  }));

  const calls = [];
  const rt = createListenerRuntime({
    platform: "darwin",
    home,
    claudeBin: "/bin/echo",
    callFn: async (p) => { calls.push(p); return { status: 200, json: { sent: true } }; },
    logFn: () => {},
  });

  await rt.startRequest({ code: "R10", text: "Do something" });
  const r10 = JSON.parse(fs.readFileSync(path.join(home, "state", "requests", "R10.json"), "utf8"));
  assert.equal(r10.status, "failed");
  assert.match(r10.error, /absolute path/i);
  assert.equal(calls[0].state, "failed");
});

test("macOS listener handles CLI runtime failure with secret redaction and bounded timeout safely", async (t) => {
  const home = makeTempDir(t, "hb-home-");
  const workDir = makeTempDir(t, "hb-work-");
  const binDir = makeTempDir(t, "hb-bin-");

  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({
    mode: "live",
    workByMessage: true,
    deployByMessage: false,
    direct: { folder: workDir, model: "sonnet", effort: "low" },
  }));

  const failCli = writeFakeClaude(binDir, `
    process.stderr.write("Error with Bearer aoc_dev_SUPERSECRETTOKEN99999\\n");
    process.exit(1);
  `, "fake-runtime-fail");

  const callsFail = [];
  const rtFail = createListenerRuntime({
    platform: "darwin",
    home,
    claudeBin: failCli,
    callFn: async (p) => { callsFail.push(p); return { status: 200, json: { sent: true } }; },
    logFn: () => {},
  });

  await rtFail.startRequest({ code: "R11", text: "Run task that fails" });
  await rtFail.waitForWatchers();

  const r11 = JSON.parse(fs.readFileSync(path.join(home, "state", "requests", "R11.json"), "utf8"));
  assert.equal(r11.status, "failed");
  assert.equal(r11.error.includes("SUPERSECRETTOKEN"), false);
  assert.equal(callsFail.some((c) => c.op === "result" && c.state === "failed"), true);
  assert.equal(callsFail.some((c) => c.op === "send" && /error on your computer/i.test(c.body)), true);

  const hangCli = writeFakeClaude(binDir, `
    setTimeout(() => {}, 30000);
  `, "fake-runtime-hang");

  const callsTimeout = [];
  const rtTimeout = createListenerRuntime({
    platform: "darwin",
    home,
    claudeBin: hangCli,
    minRuntimeMs: 50,
    maxRuntimeMs: 120,
    killGraceMs: 40,
    callFn: async (p) => { callsTimeout.push(p); return { status: 200, json: { sent: true } }; },
    logFn: () => {},
  });

  await rtTimeout.startRequest({ code: "R12", text: "Run task that hangs" });
  await rtTimeout.waitForWatchers();

  const r12 = JSON.parse(fs.readFileSync(path.join(home, "state", "requests", "R12.json"), "utf8"));
  assert.equal(r12.status, "failed");
  assert.match(r12.error, /timed out/i);
  assert.equal(callsTimeout.some((c) => c.op === "send" && /time limit/i.test(c.body)), true);
});

test("Windows platform dispatch preserves PowerShell helpers and desktop linkSession", async (t) => {
  const home = makeTempDir(t, "hb-win-");
  fs.mkdirSync(path.join(home, "state", "proposals"), { recursive: true });
  fs.mkdirSync(path.join(home, "state", "results"), { recursive: true });
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({
    mode: "live",
    direct: { folder: "MyProject", model: "Sonnet", effort: "Medium" },
  }));
  fs.writeFileSync(path.join(home, "state", "proposals", "P1.json"), JSON.stringify({
    code: "P1",
    title: "Windows proposal",
    folder: "MyProject",
    model: "Sonnet",
    effort: "Medium",
    status: "open",
  }));
  fs.writeFileSync(path.join(home, "state", "proposals", "P1.md"), "# Windows proposal\n");
  // Pre-create result file so watchResult finishes quickly without waiting 90 minutes.
  fs.writeFileSync(path.join(home, "state", "results", "P1.md"), "Windows desktop finished.");

  const helperCalls = [];
  let linked = false;
  const rt = createListenerRuntime({
    platform: "win32",
    home,
    resultWaitMs: 5000,
    callFn: async () => ({ status: 200, json: { sent: true, channel: "telegram" } }),
    runHelperFn: async (script, args) => { helperCalls.push({ script, args }); return "SEND pressed after 1 s"; },
    linkSessionFn: async () => { linked = true; },
    logFn: () => {},
  });

  await rt.start("P1");
  await rt.waitForWatchers();

  assert.equal(helperCalls.length, 1);
  assert.equal(helperCalls[0].script, "start-session.ps1");
  assert.equal(linked, true);
  const p1 = JSON.parse(fs.readFileSync(path.join(home, "state", "proposals", "P1.json"), "utf8"));
  assert.equal(p1.status, "done");
});
