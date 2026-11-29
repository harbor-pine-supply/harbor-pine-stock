#!/usr/bin/env node
// SessionStart hook: the branch, the latest handoff note and the five-line restatement (SPEC section 7).
// Context, not a guard: it never blocks and never fails the session. On any problem it prints one short line.
import { writeSync } from "node:fs";
const say = (text) => { try { writeSync(1, text + "\n"); } catch { /* silent-ok: the session continues either way */ } process.exit(0); };
process.on("uncaughtException", () => say("Session start (harness): it couldn't read the branch or the handoff notes. Run the doctor."));
if (Number(process.versions.node.split(".")[0]) < 20) say("Session start (harness): this hook needs Node 20 or later, so no handoff note was loaded. Run the doctor.");
// The SessionStart input isn't needed, and isn't read: waiting for it could hang if the pipe never closes.
try {
  const [{ Block, loadConfig }, { sessionText }] = await Promise.all([import("./common.mjs"), import("./rules-session.mjs")]);
  const root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try { say(sessionText(root, loadConfig(root))); }
  catch (e) { say(e instanceof Block ? `Session start (harness): ${e.reason}` : "Session start (harness): it couldn't read the branch or the handoff notes. Run the doctor."); }
} catch { say("Session start (harness): the hook couldn't load, so no handoff note was loaded. Run the doctor."); }
