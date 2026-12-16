#!/usr/bin/env node
// Builds sparring partners and experiments from our own controller: same tactics, another draft and/or doctrine.
//   node tools/variant.mjs bot.js mbt,mbt,mbt results/variants/kale-3mbt.js [doctrine]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
const [src, kinds, out, doctrine] = process.argv.slice(2);
let code = readFileSync(src, "utf8");
const line = /const pick = \[[^\]]*\];/;
if (!line.test(code)) { console.error("draft line not found"); process.exit(1); }
if (kinds && kinds !== "-") code = code.replace(line, `const pick = ${JSON.stringify(kinds.split(","))};`);
if (doctrine) {
  const d = /const DOCTRINE = "[a-z]+";/;
  if (!d.test(code)) { console.error("doctrine line not found"); process.exit(1); }
  code = code.replace(d, `const DOCTRINE = ${JSON.stringify(doctrine)};`);
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, code);
console.log(`wrote ${out} (draft ${kinds}${doctrine ? `, doctrine ${doctrine}` : ""})`);
