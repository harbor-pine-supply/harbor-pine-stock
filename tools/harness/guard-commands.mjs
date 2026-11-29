#!/usr/bin/env node
// PreToolUse guard for shell commands (SPEC section 5). The rules are in rules-commands.mjs. They're loaded inside
// the fail-closed boundary: if anything can't load, the call is blocked (exit 2), never let through by a crash (exit 1).
const fail = () => { try { process.stderr.write("Blocked by the harness (error): the hook couldn't run, so it blocked the call to be safe. Run the doctor.\n"); } finally { process.exit(2); } };
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
if (Number(process.versions.node.split(".")[0]) < 20) {
  process.stderr.write("Blocked by the harness (runtime): this hook needs Node 20 or later. Run the doctor.\n");
  process.exit(2);
}
try {
  const [{ runHook }, { commandDecide }] = await Promise.all([import("./common.mjs"), import("./rules-commands.mjs")]);
  runHook("guard_commands", commandDecide);
} catch { fail(); }
