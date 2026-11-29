// The rules behind after-edit (SPEC section 8). Mirrors python/harness/rules_after_edit.py.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Block, Unsupported, asciiOnly, matches, relativeToRoot, strip } from "./common.mjs";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const FAILURE_LINE = /FAIL|Error|error:|failed|Traceback|AssertionError/;

export function firstFailure(output) {
  const lines = output.replace(/\r\n/g, "\n").split("\n").map(strip);
  const hit = lines.find((l) => l && FAILURE_LINE.test(asciiOnly(l)));
  if (hit) return [...hit].slice(0, 240).join("");
  const nonempty = lines.filter(Boolean);
  return nonempty.length ? [...nonempty[nonempty.length - 1]].slice(0, 240).join("") : "(no output)";
}

const RUN_TREE = fileURLToPath(new URL("./run-tree.mjs", import.meta.url));

// [exit code or null, output, problem]. The command runs from the project root through the system shell, via
// run-tree.mjs, so a timeout stops everything it started.
export function runCommand(command, root, timeoutSeconds, stdinPath = "") {
  if (!strip(command)) return [null, "", "has no command to run"];
  let r;
  // Its own deadline too: the wrapper should always answer, but never wait on it forever.
  try { r = spawnSync(process.execPath, [RUN_TREE, command, root, String(timeoutSeconds), ...(stdinPath ? [stdinPath] : [])], { maxBuffer: 256 * 1024 * 1024, windowsHide: true, timeout: (timeoutSeconds + 60) * 1000 }); }
  catch (e) { return [null, "", `couldn't start (${e?.code ?? "error"})`]; }
  let result;
  try { result = JSON.parse(new TextDecoder().decode(r.stdout)); } catch { return [null, "", r.error?.code === "ETIMEDOUT" ? `timed out after ${timeoutSeconds} s` : "couldn't start (the runner gave no result)"]; }
  if (!result || typeof result.out !== "string") return [null, "", "couldn't start (the runner's result was malformed)"];
  return [result.code, new TextDecoder().decode(Buffer.from(result.out, "base64")) + (result.cut ? "\n[output cut at 32 MiB]" : ""), result.problem];
}

// Where the full output is, for the one-line message: the log's path, or a note that it couldn't be written
// (so the message never points at a missing or stale log).
export function writeLog(root, name, text) {
  try {
    mkdirSync(join(root, ".scratch", "harness"), { recursive: true });
    writeFileSync(join(root, ".scratch", "harness", name), text);
    return `.scratch/harness/${name}`;
  } catch { return "not saved: .scratch/harness couldn't be written"; }
}

export function afterEditDecide(call, cfg, root) {
  if (!EDIT_TOOLS.has(call.tool_name)) return;
  const inp = call.tool_input;
  const target = inp.file_path || inp.notebook_path;
  const quick = cfg.commands.quick;
  if (typeof target !== "string" || !strip(quick)) return;
  let rel;
  try { rel = relativeToRoot(target, root, call.cwd || root); } catch (e) { if (e instanceof Unsupported) return; throw e; }
  if (!rel || !cfg.after_edit.paths.some((p) => matches(p, rel))) return;
  const [code, output, problem] = runCommand(quick, root, cfg.after_edit.timeout_seconds);
  const where = writeLog(root, "after-edit.log", `$ ${quick}\n(after editing ${rel})\n\n${output}`);
  if (problem) throw new Block("after-edit", `the check after editing ${rel} ${problem}, so it didn't pass (output: ${where}).`);
  if (code !== 0) throw new Block("after-edit", `Check failed after editing ${rel}: ${firstFailure(output)} (full output: ${where})`);
}
