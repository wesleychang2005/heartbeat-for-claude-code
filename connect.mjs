// connect.mjs : links this computer to Heartbeat.  Usage: node connect.mjs <CONNECT-CODE>
//
// The code comes from the Heartbeat page in your club account. This script makes a new
// device token on this computer, sends only its SHA-256 to the club (the server never sees the
// token), and saves the token in state/device.json. It never prints the token.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ensurePrivateDir, getHomeDir, hardenPrivateFile, writePrivateFile } from "./platform.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(getHomeDir(ROOT), "state");
const FILE = path.join(STATE, "device.json");
const BASE = process.env.HEARTBEAT_BASE || "https://club.reinventing.ai";
const code = (process.argv[2] || "").trim().toUpperCase();
if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) { console.log("usage: node connect.mjs XXXX-XXXX (the connect code from the Heartbeat page)"); process.exit(2); }

const token = `aoc_dev_${crypto.randomBytes(32).toString("base64url")}`;
const token_hash = crypto.createHash("sha256").update(token).digest("hex");
const res = await fetch(`${BASE}/api/text/link`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ code, token_hash }),
});
let json = null; try { json = await res.json(); } catch {}
if (res.status !== 200 || !json?.ok) { console.log(`not connected (${res.status}): ${json?.error ?? "the code was not accepted; get a new one on the Heartbeat page"}`); process.exit(1); }

ensurePrivateDir(STATE);
if (fs.existsSync(FILE)) {
  const prev = path.join(STATE, `device.previous.json`);
  fs.copyFileSync(FILE, prev);
  hardenPrivateFile(prev);
}
writePrivateFile(FILE, JSON.stringify({ token, base: BASE, label: json.label ?? null, created: new Date().toISOString() }, null, 2));
console.log(`connected as "${json.label ?? "My computer"}". Restart the listener so it uses the new connection.`);
