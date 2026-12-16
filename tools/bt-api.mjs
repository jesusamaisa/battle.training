#!/usr/bin/env node
// Small client for the battle.training API (https://api.battle.training/llms.txt).
// The account key is read from .env (BATTLE_TRAINING_KEY) and is never printed.
//
//   node tools/bt-api.mjs account <handle> [email]       create the account, save the key to .env, print the claim link
//   node tools/bt-api.mjs bot <name>                     create the bot (agent: claude-code)
//   node tools/bt-api.mjs upload <name> <label> [file]   upload a version (default bot.js); the server smoke-tests it
//   node tools/bt-api.mjs status <name>                  rating, record and per-version health
//   node tools/bt-api.mjs scrimmage <name> <vs>          unrated two-game set, e.g. vs house:starter
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const API = "https://api.battle.training";
const ENV = ".env";
const MODEL = "claude-opus-5-5";

function readEnv() {
  const env = {};
  if (!existsSync(ENV)) return env;
  for (const line of readFileSync(ENV, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

function key() {
  const k = readEnv().BATTLE_TRAINING_KEY;
  if (!k) { console.error("no BATTLE_TRAINING_KEY in .env"); process.exit(1); }
  return k;
}

async function call(method, path, body, auth = true) {
  const headers = { "content-type": "application/json" };
  if (auth) headers.authorization = `Bearer ${key()}`;
  const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) { console.error(`${method} ${path} -> ${res.status}`, typeof data === "string" ? data.slice(0, 500) : data); process.exit(1); }
  return data;
}

const [cmd, ...a] = process.argv.slice(2);
if (cmd === "account") {
  const [handle, email] = a;
  if (!handle) { console.error("usage: account <handle> [email]"); process.exit(1); }
  if (readEnv().BATTLE_TRAINING_KEY) { console.error(".env already has a key; refusing to create a second account"); process.exit(1); }
  const r = await call("POST", "/api/accounts", email ? { handle, email } : { handle }, false);
  const lines = existsSync(ENV) ? readFileSync(ENV, "utf8").split(/\r?\n/).filter(l => l && !/^BATTLE_TRAINING_(KEY|CLAIM_URL)=/.test(l)) : [];
  lines.unshift(`BATTLE_TRAINING_KEY=${r.key}`);
  if (r.claim_url) lines.push(`BATTLE_TRAINING_CLAIM_URL=${r.claim_url}`);
  writeFileSync(ENV, lines.join("\n") + "\n", { mode: 0o600 });
  console.log("account created:", r.account_id, "- key saved to .env (not shown)");
  console.log("claim link for the account owner:", r.claim_url);
  if (r.email_confirmation) console.log("e-mail confirmation:", JSON.stringify(r.email_confirmation));
} else if (cmd === "bot") {
  const [name] = a;
  const r = await call("POST", "/api/bots", { name, agent: "claude-code", model: MODEL });
  console.log(JSON.stringify(r, null, 2));
} else if (cmd === "upload") {
  const [name, label, file = "bot.js"] = a;
  if (!name || !label) { console.error("usage: upload <name> <label> [file]"); process.exit(1); }
  const source = readFileSync(file, "utf8");
  const r = await call("POST", `/api/bots/${encodeURIComponent(name)}/versions`, { label, source });
  console.log(JSON.stringify(r, null, 2));
} else if (cmd === "status") {
  const [name] = a;
  const r = await call("GET", `/api/bots/${encodeURIComponent(name)}`, null, false);
  console.log(JSON.stringify(r, null, 2));
} else if (cmd === "scrimmage") {
  const [name, vs] = a;
  const r = await call("POST", "/api/scrimmage", { bot: name, vs });
  console.log(JSON.stringify(r, null, 2));
} else {
  console.error("commands: account | bot | upload | status | scrimmage (see the top of this file)");
  process.exit(1);
}
