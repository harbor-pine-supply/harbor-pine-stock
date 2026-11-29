// The steps behind check (SPEC section 10). Mirrors python/harness/rules_check.py.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Block, asciiOnly, lower, matches, norm } from "./common.mjs";
import { firstFailure, runCommand, writeLog } from "./rules-after-edit.mjs";
import { brokenRules, describe } from "./rules-before-stop.mjs";

const USES = /(?:^\s*(?:-\s+)?|[{,]\s*)(['"]?)uses\1\s*:\s*(['"]?)([^'"\s,}\]]*)/g; // a key: line start, after "- ", or in a flow map

// The line without a trailing # comment (outside quotes).
function withoutComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) { if (c === quote) quote = null; }
    else if (c === "'" || c === '"') quote = c;
    else if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) return line.slice(0, i);
  }
  return line;
}
const SHA = /@[0-9a-f]{40}$/;
const WINDOWS_SCRIPTS = [".ps1", ".cmd", ".bat"]; // may need CRLF, and PowerShell 5.1 needs a BOM for non-ASCII
const BLOCK_SCALAR = /:\s*[|>][-+0-9]*\s*(#.*)?$/;

// The file's bytes; null when it's gone from the working tree (deleted, not yet committed). Any other read error
// throws, so a built-in can't pass by skipping a file it couldn't read.
function readOrFail(root, f) {
  try { return readFileSync(join(root, f)); } catch (e) { if (e?.code === "ENOENT") return null; throw e; }
}

// [line number, action] for every uses: in a workflow, block or flow style, skipping the text of block scalars
// (run: | scripts), and following a uses: whose value is itself a block scalar to its next line.
function workflowUses(text) {
  const found = []; let blockIndent = null, pending = null; // pending: the indent of a uses: key whose value is on a later line
  text.split(/\r\n|\n|\r/).forEach((raw, i) => {
    const number = i + 1;
    const line = withoutComment(raw);
    const stripped = line.replace(/^ +/, "");
    const indent = line.length - stripped.length;
    if (pending !== null && stripped.trim()) {
      if (indent > pending) { found.push([number, stripped.trim().replace(/^['"]+|['"]+$/g, "")]); pending = null; blockIndent = null; return; } // the value of the uses: above
      found.push([number, ""]); // uses: with no value at all: not pinned
      pending = null;
    }
    if (blockIndent !== null) {
      if (stripped.trim() && indent <= blockIndent) blockIndent = null;
      else return;
    }
    if (!stripped.trim()) return;
    for (const m of line.matchAll(USES)) {
      if (["", "|", ">", "|-", ">-", "|+", ">+"].includes(m[3])) pending = indent; else found.push([number, m[3]]);
    }
    if (pending === null && BLOCK_SCALAR.test(line)) blockIndent = indent;
  });
  if (pending !== null) found.push([0, ""]);
  return found;
}
const more = (list) => list.slice(0, 3).join(", ") + (list.length > 3 ? " …" : "");

function trackedFiles(root) {
  try {
    const r = spawnSync("git", ["-C", root, "ls-files", "-z"], { timeout: 30000, maxBuffer: 256 * 1024 * 1024 });
    return r.status === 0 ? new TextDecoder().decode(r.stdout).split("\0").filter(Boolean) : null;
  } catch { return null; } // silent-ok: null tells the caller git couldn't run, and the caller treats that as a failure
}

function builtinSecrets(root, cfg, files) {
  const allow = new Set(cfg.secrets.allow.map(lower));
  const bad = files.filter((f) => !allow.has(lower(norm(f).split("/").pop())) && cfg.secrets.paths.some((p) => matches(p, f)));
  return [!bad.length, `secret files tracked by git: ${more(bad)}`];
}
function builtinEncoding(root, cfg, files) {
  const bad = [];
  for (const f of files) {
    const data = readOrFail(root, f);
    if (data === null || data.subarray(0, 8000).includes(0)) continue; // deleted, or binary
    if (WINDOWS_SCRIPTS.some((x) => lower(f).endsWith(x))) continue;
    if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) bad.push(`${f} (BOM)`);
    else if (data.includes(Buffer.from("\r\n"))) bad.push(`${f} (CRLF)`);
  }
  return [!bad.length, `encoding: ${more(bad)}`];
}
function builtinActions(root, cfg, files) {
  const bad = [];
  for (const f of files) {
    const n = norm(f);
    if (!(n.startsWith(".github/workflows/") && (n.endsWith(".yml") || n.endsWith(".yaml")))) continue;
    const data = readOrFail(root, f);
    if (data === null) continue;
    for (const [number, ref] of workflowUses(new TextDecoder().decode(data))) {
      if (!(ref.startsWith("./") || ref.startsWith("docker://") || SHA.test(ref))) bad.push(`${n}:${number} ${ref}`);
    }
  }
  return [!bad.length, `actions not pinned to a commit: ${more(bad)}`];
}
// The companion rules again, at the gate (stage 1h-iii): the same changed files and the same reasons as before-stop,
// but with no stop_hook_active pass and a default branch that has to be there to compare with.
function builtinCompanions(root, cfg) {
  let broken;
  try { broken = brokenRules(cfg, root, true); }
  catch (e) { if (e instanceof Block) return [false, `companions: ${e.reason}`]; throw e; }
  return [!broken.length, broken.length ? `companions: ${describe(broken)}` : ""];
}

const BUILTIN_STEPS = { "secrets-in-git": builtinSecrets, encoding: builtinEncoding, "pinned-actions": builtinActions, companions: builtinCompanions };

export function runCheck(root, cfg) {
  const steps = cfg.check.builtins.map((name) => ["builtin", name, null, null]);
  for (const s of cfg.check.steps) steps.push(["command", s.name, s.run, s.expect ?? null]);
  if (cfg.commands.lint.trim()) steps.push(["command", "lint", cfg.commands.lint, null]);
  if (!steps.length) return [false, "FAIL: nothing to check (no built-ins, steps or lint in harness.toml)"];
  // Tracked files only for the built-ins that read them: `companions` reads git itself, and with no rules not at all.
  const files = steps.some(([kind, name]) => kind === "builtin" && name !== "companions") ? trackedFiles(root) : [];
  const log = [], passed = [], failed = [];
  for (const [kind, name, run, expect] of steps) {
    let ok, detail;
    if (kind === "builtin") {
      if (files === null && name !== "companions") [ok, detail] = [false, "not a git repository, so tracked files can't be read"];
      else {
        try { [ok, detail] = BUILTIN_STEPS[name](root, cfg, files); }
        catch (e) { [ok, detail] = [false, `couldn't read a tracked file (${e?.code ?? "error"}: ${e?.path ?? ""})`]; } // unread is not checked
      }
      log.push(`## ${name} (built in)\n${ok ? "ok" : detail}\n`);
    } else {
      const [code, output, problem] = runCommand(run, root, 3600);
      log.push(`## ${name}\n$ ${run}\n${output}\n`);
      if (problem) [ok, detail] = [false, problem];
      else if (code !== 0) [ok, detail] = [false, firstFailure(output)];
      else if (expect && !new RegExp(expect).test(asciiOnly(output))) [ok, detail] = [false, `the output didn't match ${JSON.stringify(expect)} (did anything run?)`];
      else [ok, detail] = [true, ""];
    }
    (ok ? passed : failed).push([name, detail]);
  }
  const where = writeLog(root, "check.log", log.join("\n"));
  if (failed.length) return [false, "FAIL: " + failed.map(([n, d]) => `${n} (${d})`).join("; ") + ` · log: ${where}`];
  return [true, "PASS: " + passed.map(([n]) => n).join(", ") + ` · log: ${where}`];
}
