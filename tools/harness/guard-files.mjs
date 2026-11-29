#!/usr/bin/env node
// PreToolUse guard: secret files are never named, and protected paths are never written (SPEC section 4).
// The rules are in rules-files.mjs. They're loaded inside the fail-closed boundary: if anything can't load,
// the call is blocked (exit 2), never let through by a crash (exit 1).
const fail = () => { try { process.stderr.write("Blocked by the harness (error): the hook couldn't run, so it blocked the call to be safe. Run the doctor.\n"); } finally { process.exit(2); } };
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
if (Number(process.versions.node.split(".")[0]) < 20) {
  process.stderr.write("Blocked by the harness (runtime): this hook needs Node 20 or later. Run the doctor.\n");
  process.exit(2);
}
try {
  const [{ runHook }, { fileDecide }] = await Promise.all([import("./common.mjs"), import("./rules-files.mjs")]);
  runHook("guard_files", fileDecide);
} catch { fail(); }
