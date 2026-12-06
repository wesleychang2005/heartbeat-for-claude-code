import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runTelegramSetup } from "../telegram-setup.mjs";
import { createTransport, resolveTelegramToken, telegram } from "../transport.mjs";

const FAKE_TOKEN = "123456789:AAFakeTestTokenValueForOfflineUnitTestsOnly987654";

function makeTempDir(t, prefix = "hb-tg-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("telegram-setup --token-file --inspect calls ONLY getMe and getUpdates, prints no token or raw updates, writes nothing", async (t) => {
  const root = makeTempDir(t);
  const home = path.join(root, "Heartbeat");
  const extDir = path.join(root, "secure-outside");
  fs.mkdirSync(extDir, { recursive: true });
  const extTokenFile = path.join(extDir, "bot.token");
  fs.writeFileSync(extTokenFile, `${FAKE_TOKEN}\n`, { mode: 0o600 });

  const methods = [];
  const logs = [];
  const res = await runTelegramSetup({
    home,
    tokenFile: extTokenFile,
    inspect: true,
    telegramImpl: async (tok, method) => {
      assert.equal(tok, FAKE_TOKEN);
      methods.push(method);
      if (method === "getMe") return { status: 200, ok: true, result: { username: "heartbeat_test_bot" } };
      if (method === "getUpdates") {
        return {
          status: 200,
          ok: true,
          result: [
            { update_id: 10, message: { text: "SECRET_RAW_MESSAGE_SHOULD_NOT_PRINT", chat: { id: 777001, type: "private", username: "wesley_dev", first_name: "Wesley" } } },
            { update_id: 11, message: { text: "group msg", chat: { id: -100999, type: "supergroup", title: "Team" } } },
          ],
        };
      }
      throw new Error(`unexpected method: ${method}`);
    },
    log: (l) => logs.push(l),
  });

  assert.equal(res.ok, true);
  assert.deepEqual(methods, ["getMe", "getUpdates"]);
  assert.equal(fs.existsSync(path.join(home, "state")), false, "--inspect must not create state files");
  assert.equal(fs.existsSync(extTokenFile), true, "external token file must never be deleted");

  const output = logs.join("\n");
  assert.match(output, /@heartbeat_test_bot/);
  assert.match(output, /chat_id=777001/);
  assert.match(output, /@wesley_dev/);
  assert.match(output, /first_name=Wesley/);
  assert.equal(output.includes(FAKE_TOKEN), false);
  assert.equal(output.includes("SECRET_RAW_MESSAGE_SHOULD_NOT_PRINT"), false);
  assert.equal(output.includes("-100999"), false);
});

test("telegram-setup --token-file requires --chat-id, verifies candidate, persists tokenFile reference only, never deletes external file", async (t) => {
  const root = makeTempDir(t);
  const home = path.join(root, "Heartbeat");
  const extDir = path.join(root, "secure-outside");
  fs.mkdirSync(extDir, { recursive: true });
  const extTokenFile = path.join(extDir, "bot.token");
  fs.writeFileSync(extTokenFile, `${FAKE_TOKEN}\n`, { mode: 0o600 });

  // 1. Missing --chat-id in external mode -> refused
  const missingChat = await runTelegramSetup({
    home,
    tokenFile: extTokenFile,
    telegramImpl: async () => { throw new Error("should not call Telegram without --chat-id"); },
    log: () => {},
  });
  assert.equal(missingChat.ok, false);
  assert.equal(missingChat.exitCode, 2);

  // 2. Wrong/unverified --chat-id -> refused, writes nothing
  const wrongChat = await runTelegramSetup({
    home,
    tokenFile: extTokenFile,
    chatId: "888888",
    waitMs: 0,
    telegramImpl: async (_tok, method) => {
      if (method === "getMe") return { status: 200, ok: true, result: { username: "heartbeat_test_bot" } };
      if (method === "deleteWebhook") return { status: 200, ok: true, result: true };
      if (method === "getUpdates") {
        return { status: 200, ok: true, result: [{ update_id: 20, message: { chat: { id: 777001, type: "private", username: "other" } } }] };
      }
      return { status: 200, ok: true, result: {} };
    },
    log: () => {},
  });
  assert.equal(wrongChat.ok, false);
  assert.equal(fs.existsSync(path.join(home, "state", "telegram.json")), false);

  // 3. Verified --chat-id -> binds using tokenFile reference only (no token stored), preserves external file
  const logs = [];
  const bound = await runTelegramSetup({
    home,
    tokenFile: extTokenFile,
    chatId: "777001",
    waitMs: 0,
    telegramImpl: async (_tok, method) => {
      if (method === "getMe") return { status: 200, ok: true, result: { username: "heartbeat_test_bot" } };
      if (method === "deleteWebhook") return { status: 200, ok: true, result: true };
      if (method === "getUpdates") {
        return { status: 200, ok: true, result: [{ update_id: 21, message: { chat: { id: 777001, type: "private", username: "wesley_dev", first_name: "Wesley" } } }] };
      }
      if (method === "sendMessage") return { status: 200, ok: true, result: { message_id: 1 } };
      return { status: 200, ok: true, result: {} };
    },
    log: (l) => logs.push(l),
  });

  assert.equal(bound.ok, true);
  assert.equal(fs.existsSync(extTokenFile), true, "external token file MUST remain untouched");
  assert.equal(fs.readFileSync(extTokenFile, "utf8").trim(), FAKE_TOKEN);
  assert.equal(fs.existsSync(path.join(home, "state", "telegram-token.txt")), false, "must NOT copy token into state/");

  const savedTg = JSON.parse(fs.readFileSync(path.join(home, "state", "telegram.json"), "utf8"));
  assert.equal(savedTg.tokenFile, path.resolve(extTokenFile));
  assert.equal("token" in savedTg, false, "state/telegram.json must NOT store token value in external mode");
  assert.equal(savedTg.chatId, "777001");
  assert.equal(fs.statSync(path.join(home, "state", "telegram.json")).mode & 0o777, 0o600);
  assert.equal(logs.join("\n").includes(FAKE_TOKEN), false);
});

test("transport resolves tokenFile at runtime without persisting token value, and preserves inline token compatibility", async (t) => {
  const root = makeTempDir(t);
  const home = path.join(root, "Heartbeat");
  const extDir = path.join(root, "secure-outside");
  fs.mkdirSync(path.join(home, "state"), { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  const extTokenFile = path.join(extDir, "bot.token");
  fs.writeFileSync(extTokenFile, `${FAKE_TOKEN}\n`, { mode: 0o600 });

  fs.writeFileSync(path.join(home, "state", "device.json"), JSON.stringify({ mode: "standalone" }));
  fs.writeFileSync(path.join(home, "state", "config.json"), JSON.stringify({ mode: "live", workByMessage: true }));
  fs.writeFileSync(path.join(home, "state", "telegram.json"), JSON.stringify({ tokenFile: extTokenFile, chatId: "777001", offset: 0 }));

  let seenToken = "";
  const tr = createTransport({
    home,
    telegramImpl: async (tok, method) => {
      seenToken = tok;
      if (method === "getUpdates") {
        return {
          status: 200,
          ok: true,
          result: [{ update_id: 42, message: { chat: { id: 777001, type: "private" }, text: "Check build" } }],
        };
      }
      if (method === "sendMessage") return { status: 200, ok: true, result: { message_id: 2 } };
      return { status: 200, ok: true, result: {} };
    },
  });

  const poll = await tr.call({ op: "poll" });
  assert.equal(poll.status, 200);
  assert.equal(seenToken, FAKE_TOKEN);
  assert.equal(poll.json.requests.length, 1);

  const afterTg = JSON.parse(fs.readFileSync(path.join(home, "state", "telegram.json"), "utf8"));
  assert.equal(afterTg.offset, 43);
  assert.equal(afterTg.tokenFile, extTokenFile);
  assert.equal("token" in afterTg, false, "saving offset must never write token value into telegram.json");

  // Backward compatibility: inline token in upstream config
  const inline = resolveTelegramToken({ token: FAKE_TOKEN, chatId: "777001" });
  assert.equal(inline.ok, true);
  assert.equal(inline.source, "inline");
  assert.equal(inline.token, FAKE_TOKEN);
});

test("network errors in telegram() and setup are caught and redacted", async (t) => {
  const netErr = await telegram(FAKE_TOKEN, "getMe", {}, {
    fetchImpl: async () => { throw new Error(`fetch failed for https://api.telegram.org/bot${FAKE_TOKEN}/getMe`); },
  });
  assert.equal(netErr.ok, false);
  assert.equal(netErr.status, 0);
  assert.equal(netErr.description.includes(FAKE_TOKEN), false);
  assert.match(netErr.description, /\[redacted/);

  const root = makeTempDir(t);
  const extTokenFile = path.join(root, "bot.token");
  fs.writeFileSync(extTokenFile, FAKE_TOKEN);
  const logs = [];
  const inspectErr = await runTelegramSetup({
    home: path.join(root, "Heartbeat"),
    tokenFile: extTokenFile,
    inspect: true,
    telegramImpl: async () => { throw new Error(`ECONNREFUSED bot${FAKE_TOKEN}`); },
    log: (l) => logs.push(l),
  });
  assert.equal(inspectErr.ok, false);
  assert.equal(logs.join("\n").includes(FAKE_TOKEN), false);
});
