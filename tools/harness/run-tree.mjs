#!/usr/bin/env node
// Runs one shell command with a timeout and prints {code, problem, out(base64)} as JSON. Mirrors run_command in
// python/harness/rules_after_edit.py:
// - stdout and stderr go to ONE temporary file, so the operating system merges them the same way for both runtimes,
//   and no pipe is left for a stray program to hold open (a timeout always ends);
// - on a timeout it stops the shell AND everything it started (taskkill /T on Windows, the process group elsewhere),
//   waits at most 10 s more, and reports the timeout either way.
// rules-after-edit.mjs calls this synchronously, because spawnSync can't kill a tree.
//   node run-tree.mjs <command> <folder> <timeout seconds>
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [command, cwd, seconds, stdinPath] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), "harness-run-"));
const outPath = join(dir, "out");
const fd = openSync(outPath, "w");
let finished = false, timer = null, grace = null;

function finish(code, problem) {
  if (finished) return;
  finished = true;
  clearTimeout(timer); clearTimeout(grace);
  try { closeSync(fd); } catch { /* silent-ok: already closed */ }
  let out = Buffer.alloc(0), cut = false;
  try { out = readFileSync(outPath); } catch { /* silent-ok: no output */ }
  const CAP = 32 * 1024 * 1024; // both runtimes keep the same first 32 MiB, so huge output decides the same way
  if (out.length > CAP) { out = out.subarray(0, CAP); cut = true; }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* silent-ok: a stray program may still hold it */ }
  // Exit only after the JSON is written: process.exit right after write can drop the tail of a large result.
  process.stdout.write(JSON.stringify({ code, problem, out: out.toString("base64"), cut }), () => process.exit(0));
}

let child, inFd = "ignore";
if (stdinPath) { try { inFd = openSync(stdinPath, "r"); } catch (e) { finish(null, `couldn't read its input (${e?.code ?? "error"})`); } }
try {
  if (!finished) child = spawn(command, { shell: true, cwd, detached: process.platform !== "win32", stdio: [inFd, fd, fd], windowsHide: true });
} catch (e) { finish(null, `couldn't start (${e?.code ?? "error"})`); }
if (typeof inFd === "number") { try { closeSync(inFd); } catch { /* silent-ok: the child has its own copy */ } }

if (child) {
  const killTree = () => {
    try {
      if (process.platform === "win32") {
        const r = spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { timeout: 30000, windowsHide: true });
        if (r.status !== 0) child.kill("SIGKILL");
      } else process.kill(-child.pid, "SIGKILL");
    } catch { try { child.kill("SIGKILL"); } catch { /* silent-ok: it may have exited */ } }
  };
  timer = setTimeout(() => {
    killTree();
    grace = setTimeout(() => finish(null, `timed out after ${seconds} s`), 10000); // don't wait forever for the exit
    child.once("exit", () => finish(null, `timed out after ${seconds} s`));
  }, Number(seconds) * 1000);
  child.on("error", (e) => finish(null, `couldn't start (${e?.code ?? "error"})`));
  child.on("exit", (code) => { if (timer && !grace) finish(code, ""); });
}
