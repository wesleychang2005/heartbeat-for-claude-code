// send-brief.mjs : sends one check in message to your phone.
//
// Usage: node send-brief.mjs "<message>" [P1 "<title of P1>"] [P2 "<title of P2>"] [--ambition] [--dry-run]
// Uses whichever connection this computer has (hosted or your own Telegram bot) and never prints a token.
//
// --ambition adds the Ambitious mode suggestions that `node ambition.mjs commit` prepared in
// state/ambition-send.json. The message may be "" when the suggestions are all there is to say.
// --dry-run prints the exact payload that would be sent without connecting to the network or changing state.
// One message carries at most 3 suggestions. If the message is not sent, the suggestions it carried
// are marked unsent, so nothing stays open that you were never shown.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { call } from "./transport.mjs";
import { getHomeDir, writePrivateFile } from "./platform.mjs";

const STATE = path.join(getHomeDir(path.dirname(fileURLToPath(import.meta.url))), "state");
const PREPARED = path.join(STATE, "ambition-send.json");
const MAX_ACTIONS = 3;

const argv = process.argv.slice(2);
const withAmbition = argv.includes("--ambition");
const dryRun = argv.includes("--dry-run");
const [first, ...pairs] = argv.filter((a) => a !== "--ambition" && a !== "--dry-run");
let body = String(first ?? "").trim();

let prepared = null;
if (withAmbition) { try { prepared = JSON.parse(fs.readFileSync(PREPARED, "utf8")); } catch {} }
if (!body && !prepared) { console.log('usage: node send-brief.mjs "<message>" [P1 "<title>"] [--ambition] [--dry-run]'); process.exit(2); }

// Ambitious mode suggestions go first: they were already written to disk and counted.
const actions = [];
const mine = [];
for (const a of prepared?.actions ?? []) { if (actions.length < MAX_ACTIONS) { actions.push({ code: a.code, title: a.title }); mine.push(a.code); } }
for (let i = 0; i + 1 < pairs.length && actions.length < MAX_ACTIONS; i += 2) actions.push({ code: pairs[i], title: pairs[i + 1] });
if (prepared?.body) body = body ? `${body}\n\n${prepared.body}` : prepared.body;

if (dryRun) {
  console.log("DRY_RUN", JSON.stringify({ op: "send", body, actions }));
  process.exit(0);
}

let res;
try { res = await call({ op: "send", body, actions }); }
catch (e) { res = { status: 0, json: { sent: false, reason: e.message } }; }

if (prepared) {
  const dropped = (prepared.actions ?? []).map((a) => a.code).filter((code) => res.json?.sent !== true || !mine.includes(code));
  for (const code of dropped) {
    const file = path.join(STATE, "proposals", `${code}.json`);
    try { const p = JSON.parse(fs.readFileSync(file, "utf8")); if (p.status === "open") { p.status = "unsent"; writePrivateFile(file, JSON.stringify(p, null, 2)); } } catch {}
  }
  try { fs.unlinkSync(PREPARED); } catch {}
}
console.log(res.status, JSON.stringify(res.json));
