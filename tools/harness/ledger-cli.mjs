#!/usr/bin/env node
// The ledger command (SPEC section 11). One line; exit 0 or 1.
//   node tools/harness/ledger-cli.mjs verify
//   node tools/harness/ledger-cli.mjs note-outcome <state note file>
//   node tools/harness/ledger-cli.mjs note-outcome --command "<the live command>"
// The note must already have its "Outcome: …" line; recording it closes that live change.
import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { basename } from "node:path";
const done = (ok, line) => { try { writeSync(1, line + "\n"); } catch { /* silent-ok: the exit code still says it */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, "FAIL: the ledger command hit an error."));
const USAGE = 'usage: ledger-cli.mjs verify | note-outcome <state note file> | note-outcome --command "<the live command>"';
try {
  const [{ loadConfig }, { recordOutcome, verify }, { notePath, outcomeOk }, { dirname, resolve }] = await Promise.all([import("./common.mjs"), import("./ledger.mjs"), import("./rules-commands.mjs"), import("node:path")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "verify") { const [ok, line] = verify(root); done(ok, line); }
  else if (args[0] === "note-outcome" && (args.length === 2 || (args.length === 3 && args[1] === "--command"))) {
    const cfg = loadConfig(root);
    const path = args.length === 3 ? notePath(args[2], cfg, root) : args[1];
    const fold = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
    if (fold(dirname(resolve(path))) !== fold(resolve(root, cfg.live_state.notes_dir))) done(false, "FAIL: that isn't one of this project's state notes (they're in live_state.notes_dir)");
    if (!outcomeOk(path)) done(false, `FAIL: ${basename(path)} has no 'Outcome: …' line yet (at least 3 characters, not 'unknown'). Write what actually happened first.`);
    const [ok, line] = recordOutcome(root, path); // hashed inside the lock, so a stale read can't close a newer change
    done(ok, line);
  } else done(false, USAGE);
} catch { done(false, "FAIL: the ledger command couldn't load. Run the doctor."); }
