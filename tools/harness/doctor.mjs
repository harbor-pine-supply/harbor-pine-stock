#!/usr/bin/env node
// The doctor (SPEC section 14). Exit 0 or 1.
//   node tools/harness/doctor.mjs
import { writeSync } from "node:fs";
const done = (ok, lines) => { try { writeSync(1, lines.map((l) => l + "\n").join("")); } catch { /* silent-ok: the exit code still says it */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, ["FAIL: the doctor hit an error."]));
if (Number(process.versions.node.split(".")[0]) < 20) done(false, [`FIX  runtime: Node ${process.versions.node} is too old -> install Node 20 or later`]);
try {
  const [{ sanitize }, { cmdDoctor }] = await Promise.all([import("./common.mjs"), import("./rules-doctor.mjs")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  let result;
  try { result = cmdDoctor(root); } catch { result = [false, ["FAIL: the doctor hit an error."]]; }
  done(result[0], result[1].map(sanitize));
} catch { done(false, ["FIX  runtime: the kit's files couldn't load -> reinstall tools/harness"]); }
