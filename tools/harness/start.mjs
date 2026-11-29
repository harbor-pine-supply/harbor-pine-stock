#!/usr/bin/env node
// Begin a work package (SPEC section 13): a plan first, a restore point, its own branch. One line; exit 0 or 1.
//   node tools/harness/start.mjs <package> [--prefix fix/]
import { writeSync } from "node:fs";
const done = (ok, line) => { try { writeSync(1, line + "\n"); } catch { /* silent-ok: the exit code still says it */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, "FAIL: start hit an error. Run the doctor."));
if (Number(process.versions.node.split(".")[0]) < 20) done(false, "FAIL: start needs Node 20 or later.");
try {
  const [{ Block, loadConfig, sanitize }, { cmdStart }] = await Promise.all([import("./common.mjs"), import("./rules-start.mjs")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try { const [ok, line] = cmdStart(root, loadConfig(root), process.argv.slice(2)); done(ok, sanitize(line)); }
  catch (e) { done(false, e instanceof Block ? sanitize(`FAIL: ${e.reason}`) : "FAIL: start hit an error. Run the doctor."); }
} catch { done(false, "FAIL: start couldn't load. Run the doctor."); }
