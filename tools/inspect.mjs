#!/usr/bin/env node
// Replays one local game and prints what happened: objectives, unit tracks, hits and kills.
//   node tools/inspect.mjs bot.js starter <seed> <side> [--every 100] [--map]
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runMatch, makeHouseBot, RULES_S3, asciiMap } from "../vendor/sdk/arena-sim.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const [file, opp, seedS, sideS] = process.argv.slice(2);
const args = process.argv.slice(2);
const every = Number(args[args.indexOf("--every") + 1] || 100) || 100;
const rules = { ...RULES_S3, urban: { ...RULES_S3.urban, families: [["nature", 7], ["city", 2], ["bridge", 1]] } };
const seed = Number(seedS) >>> 0, side = Number(sideS || 0);
globalThis.__KALE_DEBUG = true;
const load = p => { const src = readFileSync(p, "utf8"); delete globalThis.controller; new Function(src)(); const c = globalThis.controller; delete globalThis.controller; return c; };
const me = load(resolve(file));
const them = opp === "starter" ? load(resolve(here, "../vendor/starter/controller.js")) : /\.m?js$/.test(opp) ? load(resolve(opp)) : makeHouseBot({ style: opp, seed: 7 });
const a = side === 0 ? me : them, b = side === 0 ? them : me;
const log = [];
const r = runMatch(seed, a, b, {
  rules, keepStates: true,
  onTick: (st, ev) => {
    for (const e of ev) {
      if (e.kind === "hit") log.push(`t=${st.tick} hit unit ${e.unit} dmg ${e.damage} facing ${e.facing}`);
      if (e.kind === "destroyed") log.push(`t=${st.tick} DESTROYED unit ${e.unit} by ${e.by}`);
      if (e.kind === "say") log.push(`t=${st.tick} say[${e.side}] ${e.text}`);
      if (e.kind === "hill") log.push(`t=${st.tick} objective ${e.objective} -> ${e.state} ${e.side}`);
    }
  },
});
const s0 = r.states[0];
console.log(`seed ${seed} side ${side} (we are side ${side}) result winner=${r.final.winner} reason=${r.final.reason} tick=${r.final.tick} score=${r.final.score}`);
console.log("objectives:", s0.objectives.map((o, i) => `#${i} (${(o.x / 65536).toFixed(1)},${(o.y / 65536).toFixed(1)}) r=${o.radius / 65536} w=${o.weight}`).join("  "));
for (let t = 0; t < r.states.length; t += every) {
  const st = r.states[t];
  const us = st.units.map(u => `${u.side === side ? "U" : "E"}${u.id}:${u.kind[0]}${u.kind[1]}(${(u.x / 65536).toFixed(1)},${(u.y / 65536).toFixed(1)})${u.alive ? "" : "X"}${u.hp}${u.blocked ? "!" : ""}`);
  console.log(`t=${String(t).padStart(4)} score ${st.score} | ${us.join(" ")}`);
}
console.log(log.slice(0, Number(args[args.indexOf("--events") + 1] || 60) || 60).join("\n"));
if (args.includes("--map")) {
  const st = r.states[Math.min(r.states.length - 1, Number(args[args.indexOf("--map") + 1]) || 0)];
  console.log(asciiMap ? "map family: " + (r.final ? "" : "") : "");
}
