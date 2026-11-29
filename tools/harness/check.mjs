#!/usr/bin/env node
// One command checks everything (SPEC section 10). Prints one line; exit 0 on PASS, 1 on FAIL.
//   node tools/harness/check.mjs
import { writeSync } from "node:fs";
const done = (ok, line) => { try { writeSync(1, line + "\n"); } catch { /* silent-ok: the exit code still says it */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, "FAIL: check hit an error, so nothing counts as checked. Run the doctor."));
if (Number(process.versions.node.split(".")[0]) < 20) done(false, "FAIL: check needs Node 20 or later. Run the doctor.");
try {
  const [{ Block, loadConfig, sanitize }, { runCheck }] = await Promise.all([import("./common.mjs"), import("./rules-check.mjs")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try { const [ok, line] = runCheck(root, loadConfig(root)); done(ok, sanitize(line)); }
  catch (e) { done(false, e instanceof Block ? `FAIL: ${e.reason}` : "FAIL: check hit an error, so nothing counts as checked. Run the doctor."); }
} catch { done(false, "FAIL: check couldn't load. Run the doctor."); }
