#!/usr/bin/env node
// PostToolUse hook: after an edit to a matching file, run the quick check; one line back on a failure (SPEC section 8).
const fail = () => { try { process.stderr.write("Harness check (error): the after-edit check couldn't run, so it didn't pass. Run the doctor.\n"); } finally { process.exit(2); } };
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
if (Number(process.versions.node.split(".")[0]) < 20) {
  process.stderr.write("Harness check (runtime): the after-edit check needs Node 20 or later, so it didn't run. Run the doctor.\n");
  process.exit(2);
}
try {
  const [{ runHook }, { afterEditDecide }] = await Promise.all([import("./common.mjs"), import("./rules-after-edit.mjs")]);
  runHook("after_edit", afterEditDecide, "Harness check");
} catch { fail(); }
