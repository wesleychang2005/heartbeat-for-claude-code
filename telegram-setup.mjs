// telegram-setup.mjs : connects this computer to a Telegram bot you created. Standalone mode.
//
// Usage:
//   node telegram-setup.mjs
//       Legacy flow: reads state/telegram-token.txt, waits for Start, writes state/telegram.json, deletes state/telegram-token.txt.
//
//   node telegram-setup.mjs --token-file /abs/path/to/token --inspect
//       Read-only inspect: calls ONLY getMe and getUpdates, prints bot username and candidate
//       private chats (chat_id, username, first_name). Never prints token or raw updates, never
//       deletes webhook, never sends messages, and writes/deletes nothing.
//
//   node telegram-setup.mjs --token-file /abs/path/to/token --chat-id <ID>
//       External token bind: verifies the specific private chat ID in getUpdates, stores ONLY
//       `tokenFile` path reference (never the token value) in state/telegram.json, and NEVER
//       deletes or copies the external token file.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readTokenFile, telegram as defaultTelegram, TELEGRAM_TOKEN_RE } from "./transport.mjs";
import { ensurePrivateDir, getHomeDir, hardenPrivateFile, redactSecrets, writePrivateFile } from "./platform.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CHAT_ID_RE = /^\d{1,20}$/;

function sanitizeLabel(value, max = 80) {
  return redactSecrets(String(value ?? ""))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Extract deduplicated private-chat candidates (id, username, first_name) without exposing raw updates. */
export function extractPrivateChatCandidates(updates) {
  const byId = new Map();
  for (const u of Array.isArray(updates) ? updates : []) {
    const chat = u?.message?.chat;
    if (!chat || chat.type !== "private" || chat.id === undefined || chat.id === null) continue;
    const id = String(chat.id);
    if (!CHAT_ID_RE.test(id)) continue;
    byId.set(id, {
      chatId: id,
      username: sanitizeLabel(chat.username || "", 64),
      firstName: sanitizeLabel(chat.first_name || "", 80),
      updateId: Number(u.update_id) || 0,
    });
  }
  return [...byId.values()];
}

export function parseSetupArgs(argv) {
  const opts = { tokenFile: "", inspect: false, chatId: "", error: "" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--inspect") {
      opts.inspect = true;
    } else if (a === "--token-file") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        opts.error = "--token-file requires an absolute file path";
        return opts;
      }
      opts.tokenFile = argv[++i];
    } else if (a === "--chat-id") {
      if (!argv[i + 1] || argv[i + 1].startsWith("--")) {
        opts.error = "--chat-id requires a numeric Telegram private chat ID";
        return opts;
      }
      opts.chatId = argv[++i].trim();
    } else {
      opts.error = `unknown option: ${a}`;
      return opts;
    }
  }
  return opts;
}

export async function runTelegramSetup({
  home = getHomeDir(ROOT),
  tokenFile = "",
  inspect = false,
  chatId = "",
  telegramImpl = defaultTelegram,
  waitMs = 120000,
  pollTimeoutSec = 10,
  log = (line) => console.log(line),
} = {}) {
  const STATE = path.join(home, "state");
  const DEFAULT_TOKEN_FILE = path.join(STATE, "telegram-token.txt");
  const TELEGRAM = path.join(STATE, "telegram.json");
  const DEVICE = path.join(STATE, "device.json");
  const externalMode = Boolean(tokenFile);

  let token = "";
  let resolvedTokenFile = "";

  if (externalMode) {
    const loaded = readTokenFile(tokenFile);
    if (!loaded.ok) {
      log(redactSecrets(loaded.error));
      return { ok: false, exitCode: 2, error: loaded.error };
    }
    token = loaded.token;
    resolvedTokenFile = loaded.path;
  } else {
    if (!inspect) ensurePrivateDir(STATE);
    if (!fs.existsSync(DEFAULT_TOKEN_FILE)) {
      log(`No token file yet. Save the token BotFather gave you, alone, in:\n  ${DEFAULT_TOKEN_FILE}\nThen run this again (or pass --token-file /abs/path/to/token).`);
      return { ok: false, exitCode: 2, error: "missing token file" };
    }
    try {
      token = fs.readFileSync(DEFAULT_TOKEN_FILE, "utf8").trim();
    } catch (e) {
      const msg = redactSecrets(`could not read token file: ${e?.code || e?.message || "read error"}`);
      log(msg);
      return { ok: false, exitCode: 1, error: msg };
    }
    if (!TELEGRAM_TOKEN_RE.test(token)) {
      log("That file does not hold a Telegram bot token. It looks like 123456789:AA... with nothing else in the file.");
      return { ok: false, exitCode: 2, error: "invalid token format" };
    }
  }

  const safeCall = async (method, params = {}) => {
    try {
      return await telegramImpl(token, method, params);
    } catch (e) {
      return { status: 0, ok: false, result: null, description: redactSecrets(e?.message || "network error") };
    }
  };

  // Read-only --inspect mode: ONLY getMe and getUpdates, no webhook deletion, no sendMessage, no file writes.
  if (inspect) {
    const me = await safeCall("getMe");
    if (!me.ok) {
      const msg = redactSecrets(`Telegram did not accept the token or network failed (${me.description || me.status || "error"}).`);
      log(msg);
      return { ok: false, exitCode: 1, error: msg };
    }
    const botUsername = sanitizeLabel(me.result?.username || "", 64);
    const got = await safeCall("getUpdates", { offset: 0, timeout: 0, allowed_updates: ["message"] });
    if (!got.ok) {
      const msg = redactSecrets(`Could not read updates from Telegram (${got.description || got.status || "error"}).`);
      log(msg);
      return { ok: false, exitCode: 1, error: msg };
    }
    const candidates = extractPrivateChatCandidates(got.result);
    log(`Bot: @${botUsername}`);
    if (candidates.length === 0) {
      log("Candidate private chats: (none found; open the bot in Telegram, press Start, then run --inspect again)");
    } else {
      log("Candidate private chats:");
      for (const c of candidates) {
        log(`- chat_id=${c.chatId} username=${c.username ? `@${c.username}` : "(none)"} first_name=${c.firstName || "(none)"}`);
      }
    }
    return { ok: true, inspect: true, bot: botUsername, candidates };
  }

  // External token bind mode MUST require a specific --chat-id to avoid binding the wrong person.
  if (externalMode && !chatId) {
    const msg = "External --token-file mode requires --chat-id <ID> to avoid binding the wrong person. Run with --inspect first to view candidate private chat IDs.";
    log(msg);
    return { ok: false, exitCode: 2, error: msg };
  }

  if (chatId && !CHAT_ID_RE.test(String(chatId))) {
    const msg = `Invalid --chat-id "${sanitizeLabel(chatId, 40)}"; expected a numeric Telegram private chat ID.`;
    log(msg);
    return { ok: false, exitCode: 2, error: msg };
  }

  const me = await safeCall("getMe");
  if (!me.ok) {
    const msg = redactSecrets(`Telegram did not accept the token (${me.description || me.status || "network error"}). Copy it again from BotFather.`);
    log(msg);
    return { ok: false, exitCode: 1, error: msg };
  }
  const botUsername = sanitizeLabel(me.result?.username || "", 64);
  log(`Bot found: @${botUsername}. ${chatId ? `Verifying private chat ${chatId}.` : "Open it in Telegram and press Start (or send it any message). Waiting up to two minutes."}`);

  // A bot with a webhook cannot be polled. Clearing it enables getUpdates.
  const del = await safeCall("deleteWebhook", { drop_pending_updates: false });
  if (!del.ok) {
    const msg = redactSecrets(`Could not clear webhook (${del.description || del.status || "network error"}).`);
    log(msg);
    return { ok: false, exitCode: 1, error: msg };
  }

  let matchedChat = null;
  let offset = 0;
  const until = Date.now() + Math.max(0, waitMs);
  let attempts = 0;
  while (!matchedChat && (attempts === 0 || Date.now() < until)) {
    attempts++;
    const got = await safeCall("getUpdates", { offset, timeout: attempts === 1 ? 0 : pollTimeoutSec, allowed_updates: ["message"] });
    if (!got.ok) {
      const msg = redactSecrets(`Telegram getUpdates failed (${got.description || got.status || "network error"}).`);
      log(msg);
      return { ok: false, exitCode: 1, error: msg };
    }
    const updates = got.result ?? [];
    for (const u of updates) {
      offset = Math.max(offset, Number(u.update_id) + 1);
    }
    const candidates = extractPrivateChatCandidates(updates);
    if (chatId) {
      const found = candidates.find((c) => c.chatId === String(chatId));
      if (found) matchedChat = found;
    } else if (candidates.length > 0) {
      matchedChat = candidates[0];
    }
    if (!matchedChat && waitMs === 0) break;
  }

  if (!matchedChat) {
    const msg = chatId
      ? `Candidate private chat ${chatId} was not verified in Telegram updates. Open @${botUsername} from that account, press Start, and run this again.`
      : "No message arrived. Open the bot in Telegram, press Start, and run this again.";
    log(msg);
    return { ok: false, exitCode: 1, error: msg };
  }

  ensurePrivateDir(STATE);
  const telegramRecord = externalMode
    ? { tokenFile: resolvedTokenFile, chatId: matchedChat.chatId, bot: botUsername, offset, created: new Date().toISOString() }
    : { token, chatId: matchedChat.chatId, bot: botUsername, offset, created: new Date().toISOString() };

  writePrivateFile(TELEGRAM, JSON.stringify(telegramRecord, null, 2));
  if (fs.existsSync(DEVICE)) {
    const prev = path.join(STATE, "device.previous.json");
    fs.copyFileSync(DEVICE, prev);
    hardenPrivateFile(prev);
  }
  writePrivateFile(DEVICE, JSON.stringify({ mode: "standalone", created: new Date().toISOString() }, null, 2));

  // Only delete the legacy in-state telegram-token.txt; NEVER delete or copy an external --token-file.
  if (!externalMode) {
    try { fs.unlinkSync(DEFAULT_TOKEN_FILE); } catch {}
  }

  const sent = await safeCall("sendMessage", {
    chat_id: matchedChat.chatId,
    text: "Heartbeat is connected to this chat. Briefs from your computer arrive here.",
  });
  if (!sent.ok) {
    log(redactSecrets(`Connected, but could not send confirmation message (${sent.description || sent.status || "network error"}).`));
  }

  log(externalMode
    ? `Connected in standalone mode using external token file reference (chat ${matchedChat.chatId}). External token file was left untouched. Restart the listener so it uses this connection.`
    : "Connected in standalone mode. The token file was deleted. Restart the listener so it uses this connection.");

  return {
    ok: true,
    externalMode,
    bot: botUsername,
    chatId: matchedChat.chatId,
    username: matchedChat.username,
    firstName: matchedChat.firstName,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const parsed = parseSetupArgs(process.argv.slice(2));
  if (parsed.error) {
    console.log(`ERROR ${parsed.error}`);
    console.log("usage: node telegram-setup.mjs [--token-file /abs/path/to/token] [--inspect | --chat-id <ID>]");
    process.exit(2);
  }
  runTelegramSetup({
    tokenFile: parsed.tokenFile,
    inspect: parsed.inspect,
    chatId: parsed.chatId,
  })
    .then((res) => { if (res && res.exitCode) process.exit(res.exitCode); })
    .catch((e) => { console.log(`ERROR ${redactSecrets(e?.message || e)}`); process.exit(1); });
}
