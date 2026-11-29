// The ledger: an append-only, hash-chained record of what the harness decided (SPEC section 11).
// Mirrors python/harness/ledger.py; both write byte-identical lines (canonical JSON, keys sorted, ASCII only).
// It's also the only source of truth for open live changes: an allowance is open until its own outcome entry.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./common.mjs";

const ZERO = "0".repeat(64);
const sha = (b) => createHash("sha256").update(b).digest("hex");
export class LedgerError extends Error {}

export function harnessDir(root) {
  const gd = git(root, "rev-parse", "--absolute-git-dir");
  return gd ? join(gd, "harness") : join(root, ".scratch", "harness");
}
export const ledgerPath = (root) => join(harnessDir(root), "ledger.jsonl");

// Python's json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True), byte for byte.
export function canonical(v) {
  if (v === null || typeof v === "boolean") return JSON.stringify(v);
  if (typeof v === "number") { if (!Number.isSafeInteger(v) && !(Number.isInteger(v) && Math.abs(v) === 2 ** 53)) throw new LedgerError("integers only"); return JSON.stringify(v); } // as Python's ledger: no floats, no integers beyond 2^53
  if (typeof v === "string") return JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")); // Python escapes DEL (7f) too
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => canonical(k) + ":" + canonical(v[k])).join(",") + "}";
}

const regularOrMissing = (path) => { try { return statSync(path).isFile(); } catch (e) { if (e?.code === "ENOENT") return true; throw e; } };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// An exclusive lock file holding a random token; only the holder of that token removes it.
function withLock(path, fn) {
  const l = path + ".lock", token = randomBytes(16).toString("hex");
  const deadline = Date.now() + 3000;
  for (;;) {
    try { const fd = openSync(l, "wx"); writeSync(fd, token); closeSync(fd); break; } catch (e) {
      if (e?.code !== "EEXIST") throw new LedgerError("the ledger lock couldn't be made");
      try { if (Date.now() - statSync(l).mtimeMs > 30000) { rmSync(l, { force: true }); continue; } } catch { /* silent-ok: just released */ }
      if (Date.now() > deadline) throw new LedgerError("the ledger is locked");
      sleep(50);
    }
  }
  try { return fn(); }
  finally { try { if (readFileSync(l, "utf8") === token) rmSync(l, { force: true }); } catch { /* silent-ok: a stale lock is taken over after 30 s */ } }
}

// Every entry, checked as verify checks it. Throws LedgerError on anything that isn't an intact chain.
function read(path) {
  if (!regularOrMissing(path)) throw new LedgerError("the ledger isn't a regular file");
  let raw;
  try { raw = readFileSync(path); } catch (e) { if (e?.code === "ENOENT") return []; throw e; }
  const text = raw.toString("latin1");
  if (text && !text.endsWith("\n")) throw new LedgerError(`line ${text.split("\n").length}: the last entry is incomplete (an interrupted write)`);
  const out = []; let prev = null;
  text.split("\n").slice(0, -1).forEach((lineText, i) => {
    const n = i + 1, line = Buffer.from(lineText, "latin1");
    let entry, ok = false;
    try { entry = JSON.parse(lineText); ok = !/[^\x00-\x7f]/.test(lineText) && entry && typeof entry === "object" && !Array.isArray(entry) && canonical(entry) === lineText; } catch { ok = false; }
    if (!ok) throw new LedgerError(`line ${n}: not a ledger entry`);
    if (!Number.isInteger(entry.seq) || entry.seq !== n) throw new LedgerError(`line ${n}: expected entry ${n}`);
    if (entry.prev !== (prev === null ? ZERO : sha(prev))) throw new LedgerError(`line ${n}: it doesn't follow line ${n - 1} (an entry was changed or removed)`);
    out.push([line, entry]);
    prev = line;
  });
  return out;
}

function write(path, entries, kind, hook, detail) {
  const last = entries.length ? entries[entries.length - 1][0] : null;
  const time = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const line = canonical({ seq: entries.length + 1, time, kind, hook, detail, prev: last === null ? ZERO : sha(last) });
  const fd = openSync(path, "a");
  try { writeSync(fd, line + "\n", null, "ascii"); fsyncSync(fd); } finally { closeSync(fd); }
}

// Every live-allowed entry that no outcome entry has closed (an outcome names the allowance's seq).
function openAllowances(entries) {
  const closed = new Set(entries.filter(([, e]) => e.kind === "outcome" && Number.isInteger(e.detail?.allowance)).map(([, e]) => e.detail.allowance));
  return entries.map(([, e]) => e).filter((e) => e.kind === "live-allowed" && !closed.has(e.seq));
}
function openLiveOf(entries) {
  const a = openAllowances(entries);
  return a.length ? a[0].detail?.note ?? null : null;
}

// Under the lock: close the open allowance for this note, if its contents changed since it was allowed (the outcome
// has to be written after the change ran). [ok, message].
// The note is read inside the lock, and must be a regular file, not a link.
export function recordOutcome(root, notePath) {
  const note = notePath.replace(/\\/g, "/").split("/").pop();
  try {
    return transaction(root, (path, entries) => {
      let digest;
      try {
        if (!lstatSync(notePath).isFile()) return [false, `FAIL: ${note} must be a regular file, not a link`];
        digest = sha(readFileSync(notePath));
      } catch { return [false, `FAIL: couldn't read ${note}`]; }
      const mine = openAllowances(entries).filter((e) => e.detail?.note === note);
      if (!mine.length) return [false, `FAIL: no open live change for ${note}`];
      const allowance = mine[mine.length - 1];
      if (allowance.detail?.sha256 === digest) return [false, `FAIL: ${note} hasn't changed since that change was allowed: write its outcome after it ran`];
      write(path, entries, "outcome", "ledger", { note, sha256: digest, allowance: allowance.seq });
      return [true, `OK: outcome recorded for ${note}`];
    });
  } catch { return [false, "FAIL: the ledger couldn't be read or written"]; }
}

function transaction(root, fn) {
  const path = ledgerPath(root);
  mkdirSync(dirname(path), { recursive: true });
  return withLock(path, () => fn(path, read(path)));
}

// Add one entry. False when it couldn't be written (the caller decides what that means).
export function append(root, kind, hook, detail) {
  try { transaction(root, (path, entries) => write(path, entries, kind, hook, detail)); return true; } catch { return false; } // silent-ok: false goes back to the caller, which decides what an unwritten entry means
}

// Read-only: the note of an open live change, if any. Throws LedgerError when the ledger can't be trusted.
export const openLive = (root) => openLiveOf(read(ledgerPath(root)));

// Under the lock: if no live change is open, record this one and return null; else return the open note.
export function allowLive(root, note, digest) {
  try {
    return transaction(root, (path, entries) => {
      const current = openLiveOf(entries);
      if (current !== null) return current;
      write(path, entries, "live-allowed", "guard_commands", { note, sha256: digest });
      return null;
    });
  } catch (e) { throw e instanceof LedgerError ? e : new LedgerError(String(e?.code ?? "error")); }
}

export function verify(root) {
  let entries;
  try { entries = read(ledgerPath(root)); } catch (e) { if (e instanceof LedgerError) return [false, `BROKEN at ${e.message}`]; throw e; }
  if (!entries.length) return [true, "OK: 0 entries"];
  return [true, `OK: ${entries.length} entries, chain intact (last ${sha(entries[entries.length - 1][0]).slice(0, 16)})`];
}

export const entries = (root) => read(ledgerPath(root)).map(([, e]) => e);
