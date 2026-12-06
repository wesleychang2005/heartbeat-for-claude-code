import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MANDATORY_ISOLATION_FLAGS,
  buildClaudeArgs,
  parseClaudeJsonOutput,
  resumeCliSession,
  runCliSessionAndWait,
  startCliSession,
  validateCwd,
  validateEffort,
  validateModel,
  validatePermissions,
  validateSessionId,
} from "../session-cli.mjs";

function makeTempDir(t, prefix = "hb-cli-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Create an executable fake `claude` CLI script (Node.js) that never calls any real model. */
function writeFakeClaude(dir, bodyJs, name = "fake-claude") {
  const file = path.join(dir, name);
  const src = `#!/usr/bin/env node\n${bodyJs}\n`;
  fs.writeFileSync(file, src, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

test("validateCwd accepts existing absolute directories and rejects ambiguous/unsafe paths", (t) => {
  const dir = makeTempDir(t);
  const file = path.join(dir, "not-a-dir.txt");
  fs.writeFileSync(file, "hi");

  const ok = validateCwd(dir);
  assert.equal(ok.ok, true);
  assert.equal(ok.cwd, fs.realpathSync(dir));

  for (const bad of [
    "",
    "   ",
    "my-project",
    "./relative",
    "../parent",
    "~/Projects/app",
    "/",
    path.join(dir, "does-not-exist"),
    file,
    `${dir}\0evil`,
  ]) {
    const res = validateCwd(bad);
    assert.equal(res.ok, false, `expected cwd "${bad}" to be rejected`);
  }
});

test("validateModel and validateEffort enforce strict allowlists", () => {
  for (const m of ["", "sonnet", "Opus", "haiku", "fable", "claude-sonnet-4-5", "claude-opus-4-6-20260101"]) {
    assert.equal(validateModel(m).ok, true, `expected model "${m}" to pass`);
  }
  for (const m of ["--dangerously-skip-permissions", "-p", "gpt-4o", "sonnet; rm -rf /", "claude/bad", "sonnet $(id)"]) {
    assert.equal(validateModel(m).ok, false, `expected model "${m}" to fail`);
  }

  for (const e of ["", "low", "medium", "high", "xhigh", "max", "HIGH"]) {
    assert.equal(validateEffort(e).ok, true, `expected effort "${e}" to pass`);
  }
  for (const e of ["ultra", "none", "--effort", "high; id", "fast"]) {
    assert.equal(validateEffort(e).ok, false, `expected effort "${e}" to fail`);
  }
});

test("validatePermissions enforces explicit restrictions and forbids bypass", () => {
  const def = validatePermissions({}, { deployByMessage: true });
  assert.equal(def.ok, true);
  assert.equal(def.permissionMode, "dontAsk");
  assert.ok(def.disallowedTools.includes("Bash(rm -rf *)"));
  assert.equal(def.disallowedTools.includes("Bash(git push*)"), false);

  const noDeploy = validatePermissions({ permissionMode: "plan" }, { deployByMessage: false });
  assert.equal(noDeploy.ok, true);
  assert.equal(noDeploy.permissionMode, "plan");
  assert.ok(noDeploy.disallowedTools.includes("Bash(git push*)"));

  assert.equal(validatePermissions({ permissionMode: "bypassPermissions" }).ok, false);
  assert.equal(validatePermissions({ permissionMode: "auto" }).ok, false);
  assert.equal(validatePermissions({ dangerouslySkipPermissions: true }).ok, false);
  assert.equal(validatePermissions({ allowDangerouslySkipPermissions: true }).ok, false);
  assert.equal(validatePermissions({ tools: ["--dangerously-skip-permissions"] }).ok, false);
  assert.equal(validatePermissions({ allowedTools: ["Bash(rm -rf /); id"] }).ok, false);
});

test("buildClaudeArgs uses argument arrays, omits prompt from argv, and enforces permissions", (t) => {
  const dir = makeTempDir(t);
  const evilPrompt = "$(touch /tmp/pwned) `id` ; rm -rf / --dangerously-skip-permissions";
  const built = buildClaudeArgs({
    cwd: dir,
    prompt: evilPrompt,
    model: "sonnet",
    effort: "high",
    name: "--flag-like title",
    deployByMessage: false,
  });

  assert.equal(built.ok, true);
  assert.ok(validateSessionId(built.sessionId).ok);
  assert.equal(built.args.includes(evilPrompt), false);
  assert.equal(built.args.includes("--dangerously-skip-permissions"), false);
  assert.equal(built.args.includes("--allow-dangerously-skip-permissions"), false);
  assert.equal(built.args.includes("bypassPermissions"), false);
  assert.ok(built.args.includes("-p"));
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(MANDATORY_ISOLATION_FLAGS.includes(flag), `expected ${flag} in MANDATORY_ISOLATION_FLAGS`);
    assert.ok(built.args.includes(flag), `expected ${flag} in built args`);
  }
  assert.ok(built.args.includes("--permission-prompts"));
  assert.equal(built.args[built.args.indexOf("--permission-prompts") + 1], "none");
  assert.equal(built.args[built.args.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(built.args[built.args.indexOf("--tools") + 1], "Read,Glob,Grep,Edit,Write");
  assert.equal(built.args[built.args.indexOf("--allowed-tools") + 1], "Read,Glob,Grep,Edit,Write");
  assert.ok(built.args[built.args.indexOf("--disallowed-tools") + 1].includes("Bash(git push*)"));
  assert.equal(built.args[built.args.indexOf("--session-id") + 1], built.sessionId);
  assert.equal(built.args[built.args.indexOf("--name") + 1], "flag-like title");
});

test("fake CLI receives exact argv without shell interpolation and prompt via stdin", async (t) => {
  const dir = makeTempDir(t);
  const binDir = makeTempDir(t, "hb-bin-");
  const markerFile = path.join(dir, "should-not-exist");
  const fakeCli = writeFakeClaude(binDir, `
    import fs from "node:fs";
    let stdin = "";
    for await (const chunk of process.stdin) stdin += chunk;
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--session-id") + 1];
    process.stdout.write(JSON.stringify({
      type: "result",
      session_id: sid,
      is_error: false,
      result: JSON.stringify({ argv: args, stdin, cwd: process.cwd() }),
    }));
  `);

  const dangerousPrompt = `Check $(touch ${markerFile}) and \`touch ${markerFile}\`; --dangerously-skip-permissions`;
  const outcome = await runCliSessionAndWait({
    cwd: dir,
    prompt: dangerousPrompt,
    model: "sonnet",
    effort: "medium",
    claudeBin: fakeCli,
  });

  assert.equal(outcome.ok, true);
  assert.equal(fs.existsSync(markerFile), false, "shell interpolation must never happen");
  const echoed = JSON.parse(outcome.resultText);
  assert.equal(echoed.stdin, dangerousPrompt);
  assert.equal(echoed.cwd, fs.realpathSync(dir));
  assert.equal(echoed.argv.includes(dangerousPrompt), false);
  assert.equal(echoed.argv.includes("--dangerously-skip-permissions"), false);
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(echoed.argv.includes(flag), `expected spawned CLI argv to include ${flag}`);
  }

  const started = startCliSession({
    cwd: dir,
    prompt: "new session check",
    claudeBin: fakeCli,
  });
  assert.equal(started.ok, true);
  assert.ok(started.args.includes("--session-id"));
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(started.args.includes(flag), `expected startCliSession args to include ${flag}`);
  }
  const startedOutcome = await started.completion;
  assert.equal(startedOutcome.ok, true);
  const startedEchoed = JSON.parse(startedOutcome.resultText);
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(startedEchoed.argv.includes(flag), `expected startCliSession argv to include ${flag}`);
  }
});

test("resumable CLI session IDs pass --resume <uuid> and reject non-UUIDs", async (t) => {
  const dir = makeTempDir(t);
  const binDir = makeTempDir(t, "hb-bin-");
  const fakeCli = writeFakeClaude(binDir, `
    let stdin = "";
    for await (const chunk of process.stdin) stdin += chunk;
    const args = process.argv.slice(2);
    const sid = args[args.indexOf("--resume") + 1];
    process.stdout.write(JSON.stringify({ session_id: sid, is_error: false, result: JSON.stringify({ msg: "resumed ok: " + sid, argv: args }) }));
  `);

  const badDesktopId = resumeCliSession({
    cwd: dir,
    prompt: "continue",
    sessionId: "local_123e4567-e89b-12d3-a456-426614174000",
    claudeBin: fakeCli,
  });
  assert.equal(badDesktopId.ok, false);

  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const builtResume = buildClaudeArgs({
    cwd: dir,
    prompt: "follow up instruction",
    sessionId: uuid,
    resume: true,
  });
  assert.equal(builtResume.ok, true);
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(builtResume.args.includes(flag), `expected resumed buildClaudeArgs to include ${flag}`);
  }

  const handle = resumeCliSession({
    cwd: dir,
    prompt: "follow up instruction",
    sessionId: uuid,
    claudeBin: fakeCli,
  });
  assert.equal(handle.ok, true);
  assert.equal(handle.sessionId, uuid);
  assert.ok(handle.args.includes("--resume"));
  assert.equal(handle.args[handle.args.indexOf("--resume") + 1], uuid);
  assert.equal(handle.args.includes("--session-id"), false);
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(handle.args.includes(flag), `expected resumed handle args to include ${flag}`);
  }

  const outcome = await handle.completion;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sessionId, uuid);
  const echoed = JSON.parse(outcome.resultText);
  assert.equal(echoed.msg, `resumed ok: ${uuid}`);
  for (const flag of ["--restricted", "--strict-mcp-config", "--safe-mode"]) {
    assert.ok(echoed.argv.includes(flag), `expected resumed CLI argv to include ${flag}`);
  }
  assert.equal(echoed.argv[echoed.argv.indexOf("--tools") + 1], "Read,Glob,Grep,Edit,Write");
  assert.equal(echoed.argv[echoed.argv.indexOf("--allowed-tools") + 1], "Read,Glob,Grep,Edit,Write");
});

test("failures: missing binary, non-zero exit with secret redaction, JSON error, and bounded timeout", async (t) => {
  const dir = makeTempDir(t);
  const binDir = makeTempDir(t, "hb-bin-");

  // 1. Missing binary -> safe error
  const missing = await runCliSessionAndWait({
    cwd: dir,
    prompt: "hello",
    claudeBin: path.join(binDir, "nonexistent-claude"),
  });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /ENOENT|process error|not found/i);

  // 2. Non-zero exit with leaked secrets in stderr -> redacted
  const failingCli = writeFakeClaude(binDir, `
    process.stderr.write("Auth failed for sk-ant-api03-SECRETTOKEN1234567890 and 123456789:AAFakeBotToken123456789012345678901234\\n");
    process.exit(1);
  `, "fake-fail");
  const failed = await runCliSessionAndWait({
    cwd: dir,
    prompt: "hello",
    claudeBin: failingCli,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.error.includes("SECRETTOKEN"), false);
  assert.equal(failed.error.includes("AAFakeBotToken"), false);
  assert.match(failed.error, /\[redacted/);

  // 3. JSON is_error: true
  const jsonErrCli = writeFakeClaude(binDir, `
    process.stdout.write(JSON.stringify({ session_id: "123e4567-e89b-12d3-a456-426614174000", is_error: true, result: "Tool denied by permission-prompts none" }));
  `, "fake-json-err");
  const jsonErr = await runCliSessionAndWait({
    cwd: dir,
    prompt: "hello",
    claudeBin: jsonErrCli,
  });
  assert.equal(jsonErr.ok, false);
  assert.match(jsonErr.error, /Tool denied/);

  // 4. Bounded runtime timeout
  const hangCli = writeFakeClaude(binDir, `
    setTimeout(() => process.stdout.write("too late"), 30000);
  `, "fake-hang");
  const timed = await runCliSessionAndWait({
    cwd: dir,
    prompt: "hello",
    claudeBin: hangCli,
    minRuntimeMs: 50,
    maxRuntimeMs: 120,
    killGraceMs: 40,
  });
  assert.equal(timed.ok, false);
  assert.equal(timed.timedOut, true);
  assert.match(timed.error, /timed out/i);
});

test("parseClaudeJsonOutput extracts session_id and result from JSON or trailing JSON line", () => {
  const out = parseClaudeJsonOutput('debug noise\n{"session_id":"123e4567-e89b-12d3-a456-426614174000","result":"All done.","is_error":false}\n');
  assert.equal(out.sessionId, "123e4567-e89b-12d3-a456-426614174000");
  assert.equal(out.resultText, "All done.");
  assert.equal(out.isError, false);
});
