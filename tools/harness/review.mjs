#!/usr/bin/env node
// The review gate command (SPEC section 12). One line; exit 0 or 1.
//   node tools/harness/review.mjs prompt | run | check
import { writeSync } from "node:fs";
const done = (ok, line) => { try { writeSync(1, line + "\n"); } catch { /* silent-ok: the exit code still says it */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, "FAIL: the review gate hit an error, so nothing counts as reviewed."));
if (Number(process.versions.node.split(".")[0]) < 20) done(false, "FAIL: the review gate needs Node 20 or later.");
try {
  const [{ Block, loadConfig, sanitize }, review] = await Promise.all([import("./common.mjs"), import("./rules-review.mjs")]);
  const commands = { prompt: review.cmdPrompt, run: review.cmdRun, check: review.cmdCheck };
  const cmd = process.argv[2];
  if (process.argv.length !== 3 || !Object.prototype.hasOwnProperty.call(commands, cmd)) done(false, "usage: review.mjs prompt | run | check");
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try { const [ok, line] = commands[cmd](root, loadConfig(root)); done(ok, sanitize(line)); }
  catch (e) { done(false, e instanceof Block ? `FAIL: ${e.reason}` : "FAIL: the review gate hit an error, so nothing counts as reviewed."); }
} catch { done(false, "FAIL: the review gate couldn't load. Run the doctor."); }
