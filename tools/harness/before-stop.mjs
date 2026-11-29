#!/usr/bin/env node
// Stop hook: companion rules (a change of one kind needs a change of another) before the agent finishes (SPEC section 9).
const fail = () => { try { process.stderr.write("Not finished yet (error): the before-finishing check couldn't run. Run the doctor.\n"); } finally { process.exit(2); } };
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
if (Number(process.versions.node.split(".")[0]) < 20) {
  process.stderr.write("Not finished yet (runtime): the before-finishing check needs Node 20 or later. Run the doctor.\n");
  process.exit(2);
}
try {
  const [{ runHook }, { beforeStopDecide }] = await Promise.all([import("./common.mjs"), import("./rules-before-stop.mjs")]);
  runHook("before_stop", beforeStopDecide, "Not finished yet", false);
} catch { fail(); }
