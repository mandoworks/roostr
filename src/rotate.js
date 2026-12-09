'use strict';
// Shared rotation helper for JSONL append-only stores.
// Keeps files bounded by archiving to <file>.1 when reaching size threshold.
// Atomic rename guarantees zero lost writes across rotation boundaries.
//
// Privacy line:
// samples store numbers and names, never prompts, transcripts or screens.

const fs = require('fs');
const path = require('path');
const crewfile = require('./crewfile');

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const DEFAULT_MAX_DAYS = 30;
const DEFAULT_ARCHIVE_SUFFIX = '.1';
const DEFAULT_MAX_ARCHIVES = 10;
// The ledger is the audit trail the state backup exists to protect, so it keeps
// more generations than the sampled stores. Everything else stays at ten. The
// state backup script copies these archives along with the active file.
const LEDGER_BASENAME = 'orchestration.jsonl';
const LEDGER_MAX_ARCHIVES = 30;

// The keep count for one file: an explicit caller option wins, then the ledger
// gets its own raised default, then every other store keeps ten.
function maxArchivesFor(file, options = {}) {
  if (Number.isInteger(options.maxArchives) && options.maxArchives > 0) return options.maxArchives;
  return path.basename(file) === LEDGER_BASENAME ? LEDGER_MAX_ARCHIVES : DEFAULT_MAX_ARCHIVES;
}

function resolveRetentionDays(options = {}) {
  if (typeof options.maxDays === 'number' && Number.isFinite(options.maxDays) && options.maxDays > 0) {
    return options.maxDays;
  }
  let crewPath = options.crewPath;
  if (!crewPath && crewfile.findCrewFile) {
    crewPath = crewfile.findCrewFile(process.cwd());
  }
  if (crewPath && crewfile.loadCrew) {
    const crew = crewfile.loadCrew(crewPath);
    if (crew && typeof crew.rotationDays === 'number' && crew.rotationDays > 0) {
      return crew.rotationDays;
    }
  }
  return DEFAULT_MAX_DAYS;
}

// Archives for `file`, oldest first: `<file>.2`, `<file>.1` when both exist. A
// suffix given by the caller wins and keeps the single-generation behaviour.
function archiveList(file, options = {}) {
  if (options.suffix) {
    const one = file + options.suffix;
    return fs.existsSync(one) ? [one] : [];
  }
  const dir = path.dirname(file);
  const base = path.basename(file) + '.';
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(base) && /^\d+$/.test(name.slice(base.length)))
    .sort((a, b) => Number(b.slice(base.length)) - Number(a.slice(base.length)))
    .map((name) => path.join(dir, name));
}

function rotate(file, options = {}) {
  const maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;
  const maxDays = resolveRetentionDays(options);
  const suffix = options.suffix || DEFAULT_ARCHIVE_SUFFIX;
  const now = options.now !== undefined ? options.now : Date.now();

  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return false;
  }

  const retentionMs = maxDays * 24 * 60 * 60 * 1000;
  const ageExceeded = (now - st.mtimeMs) >= retentionMs;
  const sizeExceeded = st.size >= maxBytes;

  if (!options.force && !sizeExceeded && !ageExceeded) {
    return false;
  }
  if (options.suffix) {
    try {
      fs.renameSync(file, file + options.suffix);
      return true;
    } catch {
      return false;
    }
  }
  try {
    // Numbered archives keep more than one generation. Rename from the top
    // down so nothing is overwritten, and prune beyond the keep count.
    const keep = maxArchivesFor(file, options);
    const existing = archiveList(file)
      .map((p) => Number(p.slice((file + '.').length)))
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    // Shift upward from the oldest so nothing is overwritten, then the active
    // file becomes generation 1.
    for (const n of existing.reverse()) {
      try { fs.renameSync(`${file}.${n}`, `${file}.${n + 1}`); } catch { /* keep going */ }
    }
    fs.renameSync(file, `${file}.1`);
    // archiveList is oldest first, so the excess sits at the front.
    const archives = archiveList(file);
    for (const old of archives.slice(0, Math.max(0, archives.length - keep))) {
      try { fs.unlinkSync(old); } catch { /* keep it */ }
    }
    return true;
  } catch {
    return false;
  }
}

function maybeRotate(file, options = {}) {
  try {
    return rotate(file, options);
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_DAYS,
  DEFAULT_ARCHIVE_SUFFIX,
  DEFAULT_MAX_ARCHIVES,
  LEDGER_BASENAME,
  LEDGER_MAX_ARCHIVES,
  archiveList,
  maxArchivesFor,
  resolveRetentionDays,
  rotate,
  maybeRotate,
};
