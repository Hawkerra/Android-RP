#!/usr/bin/env node
// Keeps the line numbers in CHANGES.md current.
//
// Every location in CHANGES.md is written as   lines 12–40 <!--loc:KEY-->   (or "line 12" for a single line).
// This script finds what KEY points at in the code and rewrites the numbers in front of it.
// Run it after every change:   node tools/codemap.mjs          (updates CHANGES.md)
//                              node tools/codemap.mjs --check  (fails if anything is stale or missing)
//
// KEY forms:
//   path                     the whole file
//   path#Section name        a section, found by its header comment:
//                              // ---------- Section name ----------      (ends before the next header)
//                              /* ---------- Section name ---------- */
//                              // ====… / // SECTION NAME / // ====…     (ends before the next ==== banner)
//   path#region:Name         an explicit block between  // #region Name  and  // #endregion  (or # in YAML)
//   path@some text           the single line containing that text (first match)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const docPath = path.join(root, 'CHANGES.md');
const check = process.argv.includes('--check');

const cache = new Map();
function sections(file) {
  if (cache.has(file)) return cache.get(file);
  const full = path.join(root, file);
  if (!fs.existsSync(full)) throw new Error(`file not found: ${file}`);
  const lines = fs.readFileSync(full, 'utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const heads = []; // { name, start, kind: 'banner' | 'dash' }
  const regions = new Map();
  const open = [];
  lines.forEach((l, i) => {
    const n = i + 1;
    let m;
    if (/^\/\/ ={5,}$/.test(l) && /^\/\/ [A-Z]/.test(lines[i + 1] || '') && /^\/\/ ={5,}$/.test(lines[i + 2] || '')) heads.push({ name: lines[i + 1].slice(3).trim(), start: n, kind: 'banner' });
    else if ((m = l.match(/^\s*(?:\/\/|\/\*) -{5,} (.+?) -{5,}(?: \*\/)?$/))) heads.push({ name: m[1], start: n, kind: 'dash' });
    if ((m = l.match(/(?:\/\/|\/\*|^\s*#)\s*#region\s+(.+?)\s*(?:\*\/)?$/))) open.push({ name: m[1], start: n });
    else if (/(?:\/\/|\/\*|^\s*#)\s*#endregion/.test(l) && open.length) { const r = open.pop(); regions.set(r.name.toLowerCase(), [r.start, n]); }
  });
  const byName = new Map();
  heads.forEach((h, k) => {
    const next = heads.slice(k + 1).find((x) => (h.kind === 'banner' ? x.kind === 'banner' : true));
    let end = next ? next.start - 1 : lines.length;
    while (end > h.start && !lines[end - 1].trim()) end--; // drop trailing blank lines
    byName.set(h.name.toLowerCase(), [h.start, end]);
  });
  const info = { lines, byName, regions };
  cache.set(file, info);
  return info;
}

function locate(key) {
  const at = key.indexOf('@');
  const hash = key.indexOf('#');
  if (at > 0 && (hash < 0 || at < hash)) {
    const file = key.slice(0, at), text = key.slice(at + 1);
    const i = sections(file).lines.findIndex((l) => l.includes(text));
    if (i < 0) throw new Error(`text not found in ${file}: "${text}"`);
    return [i + 1, i + 1];
  }
  if (hash < 0) return [1, sections(key).lines.length];
  const file = key.slice(0, hash), name = key.slice(hash + 1);
  const s = sections(file);
  const r = name.startsWith('region:') ? s.regions.get(name.slice(7).toLowerCase()) : s.byName.get(name.toLowerCase());
  if (!r) throw new Error(`section not found in ${file}: "${name}"`);
  return r;
}

const doc = fs.readFileSync(docPath, 'utf8');
const problems = [];
let seen = 0;
const updated = doc.replace(/(lines? )(\S+?)( <!--loc:(.+?)-->)/g, (all, word, _old, tail, key) => {
  seen++;
  try {
    const [a, b] = locate(key.trim());
    return a === b ? `line ${a}${tail}` : `lines ${a}–${b}${tail}`;
  } catch (e) { problems.push(e.message); return all; }
});

// Every tag must have been in the "lines N–M <!--loc:…-->" form; anything else would silently stay stale.
const tags = (doc.match(/<!--loc:/g) || []).length;
if (tags !== seen) problems.push(`${tags - seen} location tag(s) aren't written as "lines N–M <!--loc:KEY-->"`);
if (/lines? \? <!--loc:/.test(updated)) problems.push('some locations still read "?"');

if (problems.length) { console.error('codemap: ' + problems.join('\ncodemap: ')); process.exit(1); }
if (check) {
  if (updated !== doc) { console.error('codemap: CHANGES.md line numbers are out of date. Run: node tools/codemap.mjs'); process.exit(1); }
  console.log('codemap: CHANGES.md is up to date');
} else {
  fs.writeFileSync(docPath, updated);
  const n = (updated.match(/<!--loc:/g) || []).length;
  console.log(`codemap: ${updated === doc ? 'no changes' : 'updated'} (${n} locations)`);
}
