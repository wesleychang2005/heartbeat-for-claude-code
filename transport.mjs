// transport.mjs : how this computer talks to your phone.
//
// Heartbeat has two ways to reach you, and state/device.json says which one this computer uses:
//
//   hosted      (the default) the Agent Ops Club service carries the messages. You link the computer
//               and Telegram from your account in two clicks. node connect.mjs <CODE> sets this up.
//   standalone  this computer talks to a Telegram bot YOU created, directly, with no service in
//               between. node telegram-setup.mjs sets this up.
//
// Both answer the same three calls, so the listener and send-brief.mjs do not care which is in use:
//
//   { op: "send", body, kind?, ref?, actions? }   one message to your phone, with a Start and a Skip
//                                                 button under each proposal it names
//   { op: "poll" }                                what you approved or asked for since the last poll
//   { op: "result", code, state, result? }        what happened to a piece of work
//
// Standalone mode keeps everything on this computer: state/telegram.json holds your chat id and either
// a path reference (`tokenFile`) to an external token file read at runtime, or an inline `token` for
// backward compatibility with upstream configs. Tokens are never printed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getHomeDir, redactSecrets, writePrivateFile } from "./platform.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CALL_HARD_MS = 30000;
const DEFAULT_REQUESTS_PER_DAY = 20;

export const TELEGRAM_TOKEN_RE = /^\d{6,}:[A-Za-z0-9_-]{30,}$/;

const readJson = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };

/** Read and validate a Telegram bot token from an absolute external file path without modifying it. */
export function readTokenFile(tokenFilePath) {
  if (typeof tokenFilePath !== "string" || !tokenFilePath.trim()) {
    return { ok: false, error: "token file path is required" };
  }
  const rawPath = tokenFilePath.trim();
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { ok: false, error: "token file path contains invalid control characters" };
  }
  if (!path.isAbsolute(rawPath)) {
    return { ok: false, error: "token file path must be an absolute path" };
  }
  const resolved = path.resolve(rawPath);
  let st;
  try { st = fs.statSync(resolved); } catch {
    return { ok: false, error: `token file does not exist or is unreadable: ${resolved}` };
  }
  if (!st.isFile()) {
    return { ok: false, error: `token file path is not a regular file: ${resolved}` };
  }
  let token = "";
  try { token = fs.readFileSync(resolved, "utf8").trim(); } catch (e) {
    return { ok: false, error: redactSecrets(`could not read token file: ${e?.code || e?.message || "read error"}`) };
  }
  if (!TELEGRAM_TOKEN_RE.test(token)) {
    return { ok: false, error: "token file does not hold a valid Telegram bot token" };
  }
  return { ok: true, token, path: resolved };
}

/** Resolve the bot token from state/telegram.json (preferring external `tokenFile`, with inline `token` fallback). */
export function resolveTelegramToken(t) {
  if (!t || typeof t !== "object") {
    return { ok: false, error: "no Telegram bot is set up; run node telegram-setup.mjs" };
  }
  if (t.tokenFile) {
    const res = readTokenFile(t.tokenFile);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, token: res.token, source: "tokenFile", tokenFile: res.path };
  }
  if (typeof t.token === "string" && t.token.trim()) {
    const tok = t.token.trim();
    if (!TELEGRAM_TOKEN_RE.test(tok)) {
      return { ok: false, error: "saved Telegram bot token is malformed" };
    }
    return { ok: true, token: tok, source: "inline" };
  }
  return { ok: false, error: "no Telegram bot token is configured; run node telegram-setup.mjs" };
}

export async function telegram(token, method, params = {}, { fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(20000),
    });
    let json = null;
    try { json = await res.json(); } catch {}
    return {
      status: res.status,
      ok: Boolean(json?.ok),
      result: json?.result ?? null,
      description: json?.description ? redactSecrets(json.description) : null,
    };
  } catch (e) {
    return {
      status: 0,
      ok: false,
      result: null,
      description: redactSecrets(e?.message || "Telegram network request failed"),
    };
  }
}

export function createTransport({
  home = getHomeDir(ROOT),
  telegramImpl = telegram,
  fetchImpl = fetch,
} = {}) {
  const STATE = path.join(home, "state");
  const DEVICE = path.join(STATE, "device.json");
  const TELEGRAM = path.join(STATE, "telegram.json");
  const PROPOSALS = path.join(STATE, "proposals");
  const REQUESTS = path.join(STATE, "requests");

  function mode() {
    const device = readJson(DEVICE);
    if (!device) return null;
    return device.mode === "standalone" ? "standalone" : "hosted";
  }

  async function hosted(payload) {
    const device = readJson(DEVICE);
    if (!device?.token || !device?.base) return { status: 401, json: { error: "this computer is not connected" } };
    try {
      const res = await fetchImpl(`${device.base}/api/text/device`, {
        method: "POST",
        headers: { Authorization: `Bearer ${device.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20000),
      });
      let json = null; try { json = await res.json(); } catch {}
      return { status: res.status, json };
    } catch (e) {
      return { status: 0, json: { error: redactSecrets(e?.message || "hosted request failed") } };
    }
  }

  function saveTelegram(t) { writePrivateFile(TELEGRAM, JSON.stringify(t, null, 2)); }
  function config() { return readJson(path.join(STATE, "config.json"), {}) ?? {}; }
  const today = () => new Date().toLocaleDateString("sv-SE");

  function nextRequestCode(t) {
    let n = Number(t.requestCounter || 0);
    try { for (const f of fs.readdirSync(REQUESTS)) { const m = f.match(/^R(\d+)\.json$/); if (m) n = Math.max(n, Number(m[1])); } } catch {}
    n += 1; t.requestCounter = n;
    return `R${n}`;
  }

  async function standalone(payload) {
    const t = readJson(TELEGRAM);
    if (!t?.chatId) return { status: 401, json: { error: "no Telegram bot is set up; run node telegram-setup.mjs" } };
    const resolved = resolveTelegramToken(t);
    if (!resolved.ok) return { status: 401, json: { error: redactSecrets(resolved.error) } };
    const token = resolved.token;

    const say = (text, extra = {}) => telegramImpl(token, "sendMessage", { chat_id: t.chatId, text, link_preview_options: { is_disabled: true }, ...extra });

    if (payload.op === "result") return { status: 200, json: { ok: true } };

    if (payload.op === "send") {
      const body = String(payload.body ?? "").trim().slice(0, 3900);
      if (!body) return { status: 400, json: { sent: false, reason: "empty message" } };
      const first = await say(body);
      if (!first.ok) return { status: 200, json: { sent: false, reason: redactSecrets(first.description || `telegram answered ${first.status}`) } };
      for (const a of Array.isArray(payload.actions) ? payload.actions.slice(0, 4) : []) {
        const code = String(a?.code ?? "").toUpperCase();
        if (!/^P\d{1,4}$/.test(code)) continue;
        await say(`Suggested next step: ${String(a.title ?? "").slice(0, 120)}`, {
          reply_markup: { inline_keyboard: [[{ text: "Start", callback_data: `a:${code}` }, { text: "Skip", callback_data: `d:${code}` }]] },
        });
      }
      return { status: 200, json: { sent: true, channel: "telegram" } };
    }

    if (payload.op === "poll") {
      const got = await telegramImpl(token, "getUpdates", { offset: t.offset || 0, timeout: 0, allowed_updates: ["message", "callback_query"] });
      if (got.status === 401 || got.status === 404) return { status: 401, json: { error: "Telegram refused the bot token" } };
      if (!got.ok) return { status: got.status || 502, json: { error: redactSecrets(got.description || "telegram poll failed") } };
      const approvals = [], requests = [];
      const cfg = config();
      const cap = Number(cfg.requestsPerDay) > 0 ? Number(cfg.requestsPerDay) : DEFAULT_REQUESTS_PER_DAY;
      if (t.requestDay !== today()) { t.requestDay = today(); t.requestsToday = 0; }
      for (const u of got.result ?? []) {
        t.offset = Math.max(t.offset || 0, Number(u.update_id) + 1);
        const tap = u.callback_query;
        const chat = String(tap?.message?.chat?.id ?? u.message?.chat?.id ?? "");
        // A bot is public. Only the chat that set this computer up is ever obeyed.
        if (chat !== String(t.chatId)) {
          if (tap) await telegramImpl(token, "answerCallbackQuery", { callback_query_id: tap.id });
          else if (chat) await telegramImpl(token, "sendMessage", { chat_id: chat, text: "This is a private Heartbeat bot." });
          continue;
        }
        if (tap) {
          const m = String(tap.data ?? "").match(/^([ad]):(P\d{1,4})$/);
          if (!m) { await telegramImpl(token, "answerCallbackQuery", { callback_query_id: tap.id }); continue; }
          const file = path.join(PROPOSALS, `${m[2]}.json`);
          const p = readJson(file);
          if (!p || p.status !== "open") { await telegramImpl(token, "answerCallbackQuery", { callback_query_id: tap.id, text: "That one is no longer open." }); continue; }
          if (m[1] === "a") { approvals.push({ code: m[2], note: null }); await telegramImpl(token, "answerCallbackQuery", { callback_query_id: tap.id, text: "Starting it on your computer." }); }
          else { p.status = "declined"; writePrivateFile(file, JSON.stringify(p, null, 2)); await telegramImpl(token, "answerCallbackQuery", { callback_query_id: tap.id, text: "Skipped." }); }
          continue;
        }
        const text = String(u.message?.text ?? "").trim();
        if (!text || text.startsWith("/")) continue;
        if (cfg.workByMessage !== true) { await say(`Starting work by message is off on this computer. Set "workByMessage": true in the Heartbeat ${path.join("state", "config.json")} to turn it on.`); continue; }
        if ((t.requestsToday || 0) >= cap) { await say(`That is ${cap} requests today, which is the limit set on this computer. It resets at midnight.`); continue; }
        t.requestsToday = (t.requestsToday || 0) + 1;
        requests.push({ code: nextRequestCode(t), text, title: null, followOf: null });
        await say("On it. Starting that on your computer.");
      }
      // Saved before the work starts, so a restart never replays a message.
      // When `tokenFile` is used, `t` never contains the token value.
      saveTelegram(t);
      return { status: 200, json: { approvals, requests } };
    }

    return { status: 400, json: { error: "unknown op" } };
  }

  /** One call to your phone's side, whichever way this computer is connected. Returns { status, json }. */
  function call(payload) {
    let timer;
    const hard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after ${CALL_HARD_MS / 1000}s`)), CALL_HARD_MS); });
    const run = mode() === "standalone" ? standalone(payload) : hosted(payload);
    return Promise.race([run, hard]).finally(() => clearTimeout(timer));
  }

  return { mode, call, standalone, hosted };
}

export function mode() {
  return createTransport().mode();
}

export function call(payload) {
  return createTransport().call(payload);
}
