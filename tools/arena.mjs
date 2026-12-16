#!/usr/bin/env node
// Local test bench for our controller (written for this project; uses the official engine in vendor/sdk).
//
//   node tools/arena.mjs bot.js --vs starter,brawler,holder,hunter,random --seeds 30 [--family city] [--json out.json]
//
// Opponents: "starter" (vendor/starter/controller.js, the same code as the ladder's house-starter),
// a house style (brawler, holder, hunter, random) or a path to another controller file.
// Every seed is played twice with sides swapped, like a ranked set. Seeds follow the official
// local-test formula; the map family is drawn with the ladder's s3.0.1 weights (nature 7, city 2, bridge 1).
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runMatch, makeHouseBot, RULES_S3, urbanFamilyFor } from "../vendor/sdk/arena-sim.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const valued = new Set(["--vs", "--seeds", "--family", "--json", "--start", "--only"]);
const file = args.find((a, i) => !a.startsWith("--") && !valued.has(args[i - 1]));
if (!file) { console.error("usage: node tools/arena.mjs <controller.js> [--vs starter,brawler] [--seeds N] [--start S] [--family nature|city|bridge] [--json file] [--quiet]"); process.exit(2); }

// The ladder runs s3.0.1, which differs from the SDK's s3.0.0 only in the family weights (checked against GET /api/rules).
// The version string stays s3.0.0 so the terrain generator uses the same revision.
const FAMILIES = [["nature", 7], ["city", 2], ["bridge", 1]];
const rules = { ...RULES_S3, urban: { ...RULES_S3.urban, families: FAMILIES } };
const seeds = Number(opt("seeds", 20));
const start = Number(opt("start", 1));
const family = opt("family", null);
const quiet = args.includes("--quiet");
const opponents = String(opt("vs", "starter")).split(",").filter(Boolean);
const only = opt("only", null); // "seed:side" to run one game

function loadController(path) {
  const source = readFileSync(path, "utf8");
  return () => {
    delete globalThis.controller;
    new Function(source)();
    const c = globalThis.controller;
    delete globalThis.controller;
    if (!c || typeof c.tick !== "function") throw new Error(`${path} does not set globalThis.controller`);
    return c;
  };
}

globalThis.__KALE_DEBUG = !args.includes("--no-debug"); // our bot rethrows instead of swallowing errors
const mine = loadController(resolve(file));
const starterPath = resolve(here, "../vendor/starter/controller.js");
const makers = {};
for (const opp of opponents) {
  if (opp === "starter") makers[opp] = loadController(starterPath);
  else if (/\.m?js$/.test(opp)) makers[opp] = loadController(resolve(opp));
  else makers[opp] = () => makeHouseBot({ style: opp, seed: 7 });
}

let errors = 0, firstError = null;
function guard(c) {
  const w = {
    hello: h => c.hello?.(h),
    tick: o => {
      try { return c.tick(o); } catch (e) { errors++; if (!firstError) firstError = e; return { units: [] }; }
    },
  };
  if (typeof c.draft === "function") w.draft = h => c.draft(h);
  return w;
}

const results = [];
const t0 = performance.now();
for (const opp of opponents) {
  for (let s = start, played = 0; played < seeds && s < start + seeds * 60; s++) {
    const seed = (s * 2654435761) >>> 0;
    const fam = urbanFamilyFor(seed, FAMILIES);
    if (family && fam !== family) continue;
    played++;
    for (const side of [0, 1]) {
      if (only && only !== `${seed}:${side}`) continue;
      const me = guard(mine()), them = makers[opp]();
      const a = side === 0 ? me : them, b = side === 0 ? them : me;
      const dmg = { dealt: 0, taken: 0 };
      const r = runMatch(seed, a, b, {
        rules,
        onTick: (st, ev) => {
          for (const e of ev) {
            if (e.kind !== "hit" && e.kind !== "splash" && e.kind !== "mine") continue;
            const vs = e.kind === "splash" ? e.victims : [{ unit: e.unit, damage: e.damage }];
            for (const v of vs) {
              const u = st.units.find(x => x.id === v.unit);
              if (!u) continue;
              if (u.side === side) dmg.taken += v.damage; else dmg.dealt += v.damage;
            }
          }
        },
      });
      const f = r.final;
      const res = f.winner === side ? "W" : f.winner === 1 - side ? "L" : "D";
      const mineAlive = f.units.filter(u => u.side === side && u.alive).length;
      const theirAlive = f.units.filter(u => u.side !== side && u.alive).length;
      const row = { opp, seed, side, family: fam, res, reason: f.reason, tick: f.tick, score: [f.score[side], f.score[1 - side]], alive: [mineAlive, theirAlive], ...dmg };
      results.push(row);
      if (!quiet) console.log(`${res}  vs ${opp.padEnd(8)} ${fam.padEnd(6)} seed ${String(seed).padStart(10)} side ${side}  ${String(f.reason).padEnd(11)} t=${String(f.tick).padStart(4)}  score ${row.score[0]}-${row.score[1]}  alive ${mineAlive}-${theirAlive}  dmg ${dmg.dealt}/${dmg.taken}`);
    }
  }
}
const ms = performance.now() - t0;

// summary: games and sets (a set is the same seed from both sides)
const sum = rows => {
  const w = rows.filter(r => r.res === "W").length, l = rows.filter(r => r.res === "L").length, d = rows.length - w - l;
  return { games: rows.length, w, l, d, pct: rows.length ? (100 * (w + d / 2)) / rows.length : 0 };
};
const sets = rows => {
  const by = new Map();
  for (const r of rows) { const k = `${r.opp}:${r.seed}`; by.set(k, (by.get(k) ?? 0) + (r.res === "W" ? 1 : r.res === "D" ? 0.5 : 0)); }
  let w = 0, l = 0, d = 0;
  for (const p of by.values()) { if (p > 1) w++; else if (p < 1) l++; else d++; }
  return { w, l, d };
};
console.log("\n=== summary ===");
console.log("opponent  family   games  W-L-D        score%   sets W-L-D");
for (const opp of opponents) {
  for (const fam of [null, "nature", "city", "bridge"]) {
    const rows = results.filter(r => r.opp === opp && (!fam || r.family === fam));
    if (!rows.length) continue;
    const s = sum(rows), st = sets(rows);
    console.log(`${opp.padEnd(9)} ${(fam ?? "all").padEnd(8)} ${String(s.games).padStart(5)}  ${`${s.w}-${s.l}-${s.d}`.padEnd(12)} ${s.pct.toFixed(1).padStart(5)}%  ${st.w}-${st.l}-${st.d}`);
  }
}
const all = sum(results);
console.log(`total ${all.games} games, score ${all.pct.toFixed(1)}%, ${(ms / Math.max(1, results.length)).toFixed(0)} ms/game, tick errors ${errors}`);
if (firstError) console.log("first tick error:", firstError);
const json = opt("json", null);
if (json) writeFileSync(json, JSON.stringify(results, null, 1));
