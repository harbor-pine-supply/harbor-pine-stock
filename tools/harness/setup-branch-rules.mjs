#!/usr/bin/env node
// The rules GitHub enforces on every pull request into the default branch (SPEC section 17). Exit 0 or 1.
//   node tools/harness/setup-branch-rules.mjs              (a dry run: what would change)
//   node tools/harness/setup-branch-rules.mjs --apply      (change GitHub, then read it back)
import { writeSync } from "node:fs";
const ERROR = "FAIL: setup_branch_rules hit an error. Nothing more was changed; run it again without --apply to see where GitHub stands.";
const done = (ok, lines) => { try { writeSync(1, lines.map((l) => l + "\n").join("")); } catch { /* silent-ok: stdout is gone; the exit code still tells */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, [ERROR]));
if (Number(process.versions.node.split(".")[0]) < 20) done(false, [`FAIL: setup_branch_rules needs Node 20 or later (this is ${process.versions.node}).`]);
try {
  const [{ Block, loadConfig, sanitize }, { cmdBranchRules }] = await Promise.all([import("./common.mjs"), import("./rules-branch-rules.mjs")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let result;
  try { result = cmdBranchRules(root, loadConfig(root), process.argv.slice(2)); }
  catch (e) { result = [false, [e instanceof Block ? `FAIL: ${e.reason}` : ERROR]]; }
  done(result[0], result[1].map(sanitize));
} catch { done(false, ["FAIL: setup_branch_rules couldn't load. Run the doctor."]); }
