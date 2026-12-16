#!/usr/bin/env node
// Writes an experiment copy of the controller with other TUNE values: node tools/tune.mjs bot.js out.js '{"lat":4}'
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
const [src, out, json] = process.argv.slice(2);
let code = readFileSync(src, "utf8");
const re = /const TUNE = (\{[^}]*\});/;
const m = code.match(re);
if (!m) { console.error("TUNE not found"); process.exit(1); }
const cur = Function(`return ${m[1]}`)();
const next = { ...cur, ...JSON.parse(json) };
code = code.replace(re, `const TUNE = ${JSON.stringify(next).replace(/"(\w+)":/g, "$1: ").replace(/,/g, ", ")};`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, code);
console.log(out, JSON.stringify(next));
