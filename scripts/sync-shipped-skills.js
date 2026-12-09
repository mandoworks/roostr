#!/usr/bin/env node
'use strict';
// The skills repo is the one place skills are edited. The few skills roostr
// ships in ./skills are copies of it, made by this script, never edited here.
// usage: node scripts/sync-shipped-skills.js <skills-repo> [--check]
// --check changes nothing and exits 1 when a shipped copy differs.
// A shipped skill covers its SKILL.md and whichever references/ files it already
// carries. The repo's pointer to references/full-skill.md is dropped, and that
// file is never shipped.

const fs = require('node:fs');
const path = require('node:path');

const POINTER = /\nThe full original text is in `references\/full-skill\.md`[^\n]*\n/;

function defaultShipped() {
  return path.join(__dirname, '..', 'skills');
}

function shippedNames(shipped) {
  return fs.readdirSync(shipped, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(shipped, e.name, 'SKILL.md')))
    .map((e) => e.name).sort();
}

function shippedFiles(shipped, name) {
  let refs = [];
  try {
    refs = fs.readdirSync(path.join(shipped, name, 'references'), { withFileTypes: true })
      .filter((e) => e.isFile()).map((e) => `references/${e.name}`).sort();
  } catch {
    // Most shipped skills carry no references/ folder.
  }
  return ['SKILL.md', ...refs];
}

function wantedText(repo, name, file) {
  const source = path.join(repo, name, file);
  if (!fs.existsSync(source)) return null;
  const text = fs.readFileSync(source, 'utf8');
  return file === 'SKILL.md' ? text.replace(POINTER, '\n').replace(/\n+$/, '\n') : text;
}

function readShipped(shipped, name, file) {
  try {
    return fs.readFileSync(path.join(shipped, name, file), 'utf8');
  } catch {
    return null;
  }
}

// scan is the single reader behind both the checker and the writer. It never
// writes: inspect() is safe to call from a dry run or a test.
function scan(repo, shipped) {
  const differing = [];
  const missing = [];
  for (const name of shippedNames(shipped)) {
    for (const file of shippedFiles(shipped, name)) {
      const label = file === 'SKILL.md' ? name : `${name}/${file}`;
      const want = wantedText(repo, name, file);
      if (want === null) {
        missing.push(label);
        if (file === 'SKILL.md') break;
        continue;
      }
      if (readShipped(shipped, name, file) !== want) {
        differing.push({ name: label, target: path.join(shipped, name, file), want });
      }
    }
  }
  return { differing, missing };
}

function inspect(repo, { shipped = defaultShipped() } = {}) {
  const { differing, missing } = scan(repo, shipped);
  return { differing: differing.map((d) => d.name), missing };
}

function run(repo, { check = false, shipped = defaultShipped(), out = process.stdout } = {}) {
  const { differing, missing } = scan(repo, shipped);
  for (const { name, target, want } of differing) {
    if (!check) fs.writeFileSync(target, want);
    out.write(`${check ? 'differs' : 'synced'} ${name}\n`);
  }
  for (const n of missing) out.write(`not in the skills repo: ${n} (move it there)\n`);
  if (!differing.length && !missing.length) out.write('shipped skills match the skills repo\n');
  return check && (differing.length || missing.length) ? 1 : 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const repo = args.find((a) => !a.startsWith('-'));
  if (!repo) {
    process.stderr.write('usage: node scripts/sync-shipped-skills.js <skills-repo> [--check]\n');
    process.exit(2);
  }
  process.exit(run(path.resolve(repo), { check: args.includes('--check') }));
}

module.exports = { run, inspect, shippedNames, defaultShipped };
