#!/usr/bin/env node
// A JS/TS code guard (SPEC section 19), run by check. Exit 0 or 1; the first line is PASS or FAIL.
// No setting in [code_guards] required_env read from process.env with a default.
//   node tools/harness/no-config-fallback.mjs
import { writeSync } from "node:fs";
const done = (ok, lines) => { try { writeSync(1, lines.join("\n") + "\n"); } catch { /* silent-ok: the exit code still says it */ } process.exit(ok ? 0 : 1); };
process.on("uncaughtException", () => done(false, ["FAIL: no-config-fallback hit an error, so nothing counts as checked. Run the doctor."]));
if (Number(process.versions.node.split(".")[0]) < 20) done(false, ["FAIL: no-config-fallback needs Node 20 or later. Run the doctor."]);
try {
  const [{ Block, loadConfig, sanitize }, { runGuard }] = await Promise.all([import("./common.mjs"), import("./rules-code-guards.mjs")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try { const [ok, lines] = runGuard(root, loadConfig(root), "no-config-fallback"); done(ok, lines.map(sanitize)); }
  catch (e) { done(false, [e instanceof Block ? `FAIL: ${e.reason}` : "FAIL: no-config-fallback hit an error, so nothing counts as checked. Run the doctor."]); }
} catch { done(false, ["FAIL: no-config-fallback couldn't load. Run the doctor."]); }
