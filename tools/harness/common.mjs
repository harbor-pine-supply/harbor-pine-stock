// Shared pieces for the Node hooks. The behavior is defined in spec/SPEC.md; python/harness/common.py mirrors it
// function for function. Text handling is ASCII-only on purpose (whitespace, case, regex classes), so both runtimes
// give the same answer for the same input.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseToml } from "./toml.mjs";
import { append as ledgerAppend } from "./ledger.mjs"; // ledger.mjs imports git from here; both are used only at call time

export const BLOCK_EXIT = 2; // exit 1 would be a non-blocking error: the tool call would go ahead
export const WS = " \t\r\n\f\v";
const isWs = (c) => WS.includes(c);

export class Block extends Error {
  constructor(rule, reason) { super(reason); this.rule = rule; this.reason = reason; }
}

export const lower = (s) => s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
export function strip(s) {
  let a = 0, b = s.length;
  while (a < b && isWs(s[a])) a++;
  while (b > a && isWs(s[b - 1])) b--;
  return s.slice(a, b);
}
export function sanitize(msg) {
  return [...msg].slice(0, 700).map((c) => { const n = c.codePointAt(0); return n < 32 || n === 127 || c === " " || c === " " || c === "\u0085" ? " " : c; }).join(""); // 700 code points, as in Python
}

// ---- config (SPEC section 6) ----

const DEFAULTS = {
  project: { default_branch: "main", name: "", runtime: "python", python: "", owners: [] },
  secrets: { paths: [".env", ".env.*", "*.pem", "*.key", "*.pfx", "*.p12", "secrets/**"], allow: [".env.example"] },
  protected: { paths: [".claude/**", "tools/harness/**", ".github/**", ".git/**", "harness.toml", "CLAUDE.md", "AGENTS.md", "logs/**"] },
  git: { blocked: ["push --force", "push -f", "reset --hard", "clean -f", "clean --force", "checkout --",
    "branch -D", "branch --delete --force", "branch -d -f"], protect_default_branch: true, branch_prefixes: ["feat/", "fix/", "chore/", "docs/"] },
  github: { block_self_merge: true, gh: "gh", required_checks: ["check", "dependency-review"], approvals: 1 },
  waits: { block_name_polling: true },
  live_state: { patterns: [], notes_dir: ".scratch/harness/state-notes" },
  commands: { quick: "", check: "", lint: "" },
  after_edit: { paths: ["src/**", "lib/**", "app/**", "tests/**", "test/**"], timeout_seconds: 300 },
  handoff: { dir: "docs/handoffs", max_chars: 8000 },
  check: { builtins: ["secrets-in-git", "encoding", "pinned-actions", "companions"] },
  review: { command: "", timeout_seconds: 1800, exempt: ["docs/**", "*.md"], required: true },
  plans: { dir: "docs/plans", required_sections: ["Goal", "In scope", "Out of scope", "Done when", "How to verify", "Threat model"], criteria_section: "Done when" },
  code_guards: { python_paths: ["**/*.py"], js_paths: ["**/*.js", "**/*.mjs", "**/*.cjs", "**/*.jsx", "**/*.ts", "**/*.mts", "**/*.cts", "**/*.tsx"], required_env: [] },
};
const BUILTINS = new Set(["secrets-in-git", "encoding", "pinned-actions", "companions"]);
// A CODEOWNERS owner: @user or @org/team. A user or org name is 1 to 39 letters, digits and single hyphens, never
// starting or ending with one (GitHub's rules); a team slug is letters, digits, ".", "_" and "-".
const OWNER = /^@(?=[A-Za-z0-9-]{1,39}(?:\/|(?![\s\S])))[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,99})?(?![\s\S])/;
const INT_RANGES = { "after_edit.timeout_seconds": [1, 3600], "github.approvals": [0, 6], "handoff.max_chars": [500, 9500], "review.timeout_seconds": [1, 7200] };
const TYPES = {
  "project.default_branch": "str", "project.name": "str0", "project.runtime": "str", "project.python": "str0", "project.owners": "list", "secrets.paths": "list", "secrets.allow": "list", "protected.paths": "list",
  "git.blocked": "list", "git.protect_default_branch": "bool", "git.branch_prefixes": "list",
  "github.block_self_merge": "bool", "github.gh": "str", "github.required_checks": "list", "github.approvals": "int", "waits.block_name_polling": "bool", "live_state.patterns": "list", "live_state.notes_dir": "str",
  "commands.quick": "str0", "commands.check": "str0", "commands.lint": "str0",
  "after_edit.paths": "list", "after_edit.timeout_seconds": "int",
  "handoff.dir": "str", "handoff.max_chars": "int", "check.builtins": "list",
  "review.command": "str0", "review.timeout_seconds": "int", "review.exempt": "list", "review.required": "bool",
  "plans.dir": "str", "plans.required_sections": "list", "plans.criteria_section": "str0",
  "code_guards.python_paths": "list", "code_guards.js_paths": "list", "code_guards.required_env": "list",
};
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?![\s\S])/; // an environment variable name, for [code_guards] required_env

const REGEX_ESCAPES = new Set("dDwWsSbB.\\/-+*?()[]{}|^$ntr");
// True when the pattern stays inside the subset Python and JavaScript read the same way: escapes only from
// REGEX_ESCAPES, groups only (…) and (?:…), no {,n}. (\A, \Z, named groups and lookbehind differ, so they're out.)
export function sharedRegexOk(p) {
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === "\\") { if (i + 1 >= p.length || !REGEX_ESCAPES.has(p[i + 1])) return false; i++; continue; }
    if (c === "(" && p.startsWith("(?", i) && !p.startsWith("(?:", i)) return false;
    if (p.startsWith("{,", i)) return false;
  }
  return true;
}

function tables(value, where, required, optional) {
  if (!Array.isArray(value) || !value.every(isTable)) throw bad(`[[${where}]]`, "an array of tables");
  return value.map((t) => {
    for (const k of required) if (!(typeof t[k] === "string" && strip(t[k]))) throw bad(`${where}.${k}`, "a non-empty string in every entry"); // a blank command would "pass" without running
    for (const k of optional) if (own(t, k) && !(typeof t[k] === "string" && t[k])) throw bad(`${where}.${k}`, "a non-empty string when given");
    const out = {};
    for (const k of [...required, ...optional]) if (own(t, k)) out[k] = t[k];
    return out;
  });
}

// git's stdout (trimmed), or null when git fails or isn't there.
export function git(cwd, ...args) {
  try {
    const r = spawnSync("git", ["-C", cwd, ...args], { timeout: 20000 });
    return r.status === 0 ? strip(new TextDecoder().decode(r.stdout)) : null;
  } catch { return null; } // silent-ok: null tells the caller git couldn't run, and the caller treats that as a failure
}
const bad = (key, want) => new Block("config", `harness.toml: ${key} must be ${want}. A person needs to fix it; run the doctor to see where.`);
const isTable = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

export function validate(raw) {
  const cfg = {};
  for (const [section, defaults] of Object.entries(DEFAULTS)) {
    const given = own(raw, section) ? raw[section] : {};
    if (!isTable(given)) throw bad(`[${section}]`, "a table");
    cfg[section] = {};
    for (const [key, def] of Object.entries(defaults)) {
      const value = own(given, key) ? given[key] : def;
      const kind = TYPES[`${section}.${key}`];
      if (kind === "str" && !(typeof value === "string" && value)) throw bad(`${section}.${key}`, "a non-empty string");
      if (kind === "bool" && typeof value !== "boolean") throw bad(`${section}.${key}`, "true or false");
      if (kind === "list" && !(Array.isArray(value) && value.every((v) => typeof v === "string" && v))) throw bad(`${section}.${key}`, "a list of non-empty strings");
      if (kind === "str0" && typeof value !== "string") throw bad(`${section}.${key}`, "a string (empty to skip)");
      if (kind === "int") {
        const [low, high] = INT_RANGES[`${section}.${key}`];
        if (!(Number.isInteger(value) && value >= low && value <= high)) throw bad(`${section}.${key}`, `a whole number from ${low} to ${high}`);
      }
      cfg[section][key] = value;
    }
  }
  if (!["python", "node"].includes(cfg.project.runtime)) throw bad("project.runtime", "\"python\" or \"node\"");
  if (!cfg.project.owners.every((o) => OWNER.test(o))) throw bad("project.owners", "GitHub owners: @user or @org/team");
  if (!cfg.code_guards.required_env.every((n) => ENV_NAME.test(n))) throw bad("code_guards.required_env", "environment variable names (letters, digits and _, not starting with a digit)");
  if (!cfg.check.builtins.every((b) => BUILTINS.has(b))) throw bad("check.builtins", "some of: " + [...BUILTINS].sort().join(", "));
  cfg.companions = tables(own(raw, "companions") ? raw.companions : [], "companions", ["when", "needs", "why"], []);
  const checkRaw = own(raw, "check") ? raw.check : {};
  cfg.check.steps = tables(own(checkRaw, "steps") ? checkRaw.steps : [], "check.steps", ["name", "run"], ["expect"]);
  for (const s of cfg.check.steps) if (own(s, "expect")) {
    try { new RegExp(s.expect); } catch { throw bad("check.steps.expect", "a valid regular expression"); }
    if (!sharedRegexOk(s.expect)) throw bad("check.steps.expect", "a regular expression in the subset both runtimes share (see SPEC section 2)");
  }
  for (const [section, key] of [["live_state", "notes_dir"], ["plans", "dir"]]) {
    const folder = cfg[section][key].replace(/\\/g, "/");
    if (folder.startsWith("/") || /^[A-Za-z]:/.test(folder) || folder.split("/").includes("..")) throw bad(`${section}.${key}`, "a folder inside the project (relative, no ..)");
  }
  for (const p of cfg.live_state.patterns) {
    try { new RegExp(p, "i"); } catch { throw bad("live_state.patterns", "valid regular expressions"); }
    if (!sharedRegexOk(p)) throw bad("live_state.patterns", "regular expressions in the subset both runtimes share (see SPEC section 2)");
  }
  return cfg;
}

export function loadConfig(root) {
  const path = process.env.HARNESS_CONFIG || join(root, "harness.toml");
  let bytes;
  try { bytes = readFileSync(path); } catch (e) {
    if (e?.code === "ENOENT") throw new Block("config", "harness.toml wasn't found in the project. A person needs to restore it (agents can't edit it).");
    throw new Block("config", "harness.toml couldn't be read. A person needs to fix it; run the doctor to see where.");
  }
  let raw;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); // strict; drops exactly one leading BOM, as Python's utf-8-sig does
    raw = parseToml(text);
  } catch { throw new Block("config", "harness.toml couldn't be read. A person needs to fix it; run the doctor to see where."); }
  return validate(raw);
}

export function readCall(needTool = true) {
  let call;
  // ignoreBOM keeps a leading byte-order mark, so JSON.parse refuses it, as Python does.
  try { call = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(0))); } catch { throw new Block("bad-input", "it couldn't read the tool call, so it blocked it to be safe."); }
  if (!isTable(call)) throw new Block("bad-input", "the hook input wasn't in the expected shape, so it blocked it to be safe.");
  if (!needTool) return call;
  if (typeof call.tool_name !== "string" || !isTable(call.tool_input)) {
    throw new Block("bad-input", "the tool call wasn't in the expected shape, so it blocked it to be safe.");
  }
  if (own(call, "cwd") && typeof call.cwd !== "string") throw new Block("bad-input", "the tool call's cwd wasn't text, so it blocked it to be safe.");
  return call;
}

export function logBlock(root, hook, tool, rule) {
  // Best effort. Records the rule only: never the command, path or pattern.
  try {
    const folder = join(root, ".scratch", "harness");
    mkdirSync(folder, { recursive: true });
    const when = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const safeTool = String(tool).replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "unknown";
    appendFileSync(join(folder, "hooks.log"), `${when} ${hook} ${safeTool} blocked (${rule})\n`);
  } catch { /* silent-ok: logging is best effort and must never turn a block into an allow */ }
  try { ledgerAppend(root, "block", hook, { tool: String(tool).replace(/[^A-Za-z0-9_]/g, "").slice(0, 40) || "unknown", rule }); } // tool and rule only
  catch { /* silent-ok: a block still blocks when the ledger can't be written */ }
}

export function blockOut(root, hook, tool, rule, reason, label = "Blocked by the harness") {
  logBlock(root, hook, tool, rule);
  try { writeSync(2, sanitize(`${label} (${rule}): ${reason}`) + "\n"); } catch { /* silent-ok: the exit code still blocks */ }
  process.exit(BLOCK_EXIT);
}

// Run decide(call, config, root); exit 0 to allow, 2 with one stderr line to block. Stop hooks pass needTool = false.
export function runHook(hook, decide, label = "Blocked by the harness", needTool = true) {
  let root = ".", tool = "unknown";
  try {
    root = process.env.CLAUDE_PROJECT_DIR || process.cwd();
    const call = readCall(needTool);
    tool = typeof call.tool_name === "string" ? call.tool_name : hook;
    root = process.env.CLAUDE_PROJECT_DIR || call.cwd || process.cwd();
    decide(call, loadConfig(root), root);
  } catch (e) {
    if (e instanceof Block) blockOut(root, hook, tool, e.rule, e.reason, label);
    blockOut(root, hook, tool, "error", "the hook hit an error, so it stopped to be safe.", label);
  }
  process.exit(0);
}

// ---- paths (SPEC section 2) ----

export class Unsupported extends Error {}
export const norm = (p) => String(p).replace(/\\/g, "/");

export function normpath(p) {
  p = norm(p);
  const drive = /^[A-Za-z]:/.test(p) ? p.slice(0, 2) : "";
  const rest = p.slice(drive.length);
  const absolute = rest.startsWith("/");
  const parts = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
      else if (!absolute) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  return drive + (absolute ? "/" : "") + parts.join("/");
}

export function checkForm(p) {
  const n = norm(p);
  if (n.startsWith("//") || /^[A-Za-z]:(?!\/)/.test(n) || n.startsWith("~") || /\$|%[A-Za-z_]+%|`/.test(n)) throw new Unsupported(p);
}
export const isAbs = (p) => /^[A-Za-z]:\//.test(p) || p.startsWith("/");
export function resolve(p, base) {
  checkForm(p);
  const n = norm(p);
  return normpath(isAbs(n) ? n : norm(base).replace(/\/+$/, "") + "/" + n);
}
export function relativeToRoot(p, root, cwd) {
  const absolute = resolve(p, cwd || root);
  const base = normpath(norm(root)).replace(/\/+$/, "");
  if (lower(absolute) === lower(base)) return "";
  if (lower(absolute).startsWith(lower(base) + "/")) return absolute.slice(base.length + 1);
  return null;
}

// ---- globs ----

const escapeRe = (c) => c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
export function globRegex(pattern) {
  const p = lower(norm(pattern));
  let out = "", i = 0;
  while (i < p.length) {
    if (p.startsWith("/**", i) && i + 3 === p.length) { out += "(?:/[\\s\\S]*)?"; i += 3; continue; }
    if (p.startsWith("**/", i)) { out += "(?:[\\s\\S]*/)?"; i += 3; continue; }
    if (p.startsWith("**", i)) { out += "[\\s\\S]*"; i += 2; continue; }
    const c = [...p.slice(i)][0];
    out += c === "*" ? "[^/]*" : c === "?" ? "[^/]" : escapeRe(c);
    i += c.length;
  }
  return new RegExp("^" + out + "$", "u");
}
export function matches(pattern, relPath) {
  const rel = lower(norm(relPath)).replace(/^\/+|\/+$/g, "");
  if (norm(pattern).replace(/\/+$/, "").includes("/")) return globRegex(pattern).test(rel);
  return globRegex(pattern).test(rel.split("/").pop());
}
export function literalTop(pattern) {
  const p = norm(pattern);
  const cuts = [p.indexOf("*"), p.indexOf("?"), p.indexOf("[")].filter((i) => i >= 0);
  const cut = cuts.length ? Math.min(...cuts) : p.length;
  const head = p.slice(0, cut);
  if (cut === p.length) return head.replace(/\/+$/, "");
  return head.includes("/") ? head.slice(0, head.lastIndexOf("/")) : "";
}

// ---- shell commands (SPEC section 3) ----

export function splitSegments(command) {
  const segs = []; let cur = "", quote = null, i = 0;
  while (i < command.length) {
    const c = command[i];
    if (quote) { cur += c; if (c === quote) quote = null; i++; continue; }
    if ((c === "\\" || c === "`") && i + 1 < command.length) { cur += command.slice(i, i + 2); i += 2; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; i++; continue; }
    if (command.startsWith("&&", i) || command.startsWith("||", i)) { segs.push(cur); cur = ""; i += 2; continue; }
    if (c === "|" && cur.endsWith(">")) { cur += c; i++; continue; }
    if (c === "&" && (cur.endsWith(">") || command.startsWith("&>", i))) { cur += c; i++; continue; }
    if (";|&\n".includes(c)) { segs.push(cur); cur = ""; i++; continue; }
    cur += c; i++;
  }
  segs.push(cur);
  return segs.map(strip).filter(Boolean);
}

// Words with quotes removed, each with whether its first character was outside quotes (only then can it be a
// redirect such as >file). Backslashes are kept (they're path separators on Windows).
export function splitWordsMarked(segment) {
  const words = []; let cur = "", quote = null, has = false, firstUnquoted = null;
  for (const c of segment) {
    if (quote) { if (c === quote) quote = null; else cur += c; continue; }
    if (c === "'" || c === '"') { if (firstUnquoted === null) firstUnquoted = false; quote = c; has = true; continue; }
    if (isWs(c)) { if (cur || has) words.push([cur, Boolean(firstUnquoted)]); cur = ""; has = false; firstUnquoted = null; continue; }
    if (firstUnquoted === null) firstUnquoted = true;
    cur += c;
  }
  if (cur || has) words.push([cur, Boolean(firstUnquoted)]);
  return words;
}
export const splitWords = (segment) => splitWordsMarked(segment).map(([w]) => w);

// Words without redirect operators and their targets. Only a word whose first character was outside quotes can be a
// redirect: cp '>source' CLAUDE.md keeps '>source' as a file name. Used before reading a command's words, so
// 'git >out push --force' is still read as git push.
export function stripRedirects(marked) {
  const out = []; let skip = false;
  for (const [w, firstUnquoted] of marked) {
    if (skip) { skip = false; continue; }
    const m = firstUnquoted ? /^(\d+|&|\*)?>>?\|?([\s\S]*)$/.exec(w) : null;
    if (m && !w.startsWith("->")) { if (!m[2]) skip = true; continue; }
    out.push(w);
  }
  return out;
}

// [words, dropped wrapper words, wrapper chdirs] for one segment: redirects removed, wrappers looked through.
export const commandWords = (segment) => unwrapFull(stripRedirects(splitWordsMarked(segment)));

export function maskQuotes(segment) {
  // By UTF-16 unit, not by code point, so positions in the result line up with the original string.
  let out = "", quote = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote) { out += "_"; if (c === quote) quote = null; }
    else if (c === "'" || c === '"') { quote = c; out += "_"; }
    else out += c;
  }
  return out;
}

export function program(word) {
  const name = lower(norm(word).split("/").pop());
  return name.endsWith(".exe") ? name.slice(0, -4) : name;
}

// Wrapper programs and the options of theirs that take a value (so the value isn't mistaken for the command).
const WRAPPERS = {
  command: [], builtin: [], exec: ["-a"], nohup: [], call: [], "&": [],
  time: ["-f", "--format", "-o", "--output"],
  env: ["-u", "--unset", "-C", "--chdir"],
  sudo: ["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-D", "--chdir",
    "-r", "--role", "-t", "--type", "-U", "--other-user", "-T", "--command-timeout"],
  doas: ["-u", "-C"],
  nice: ["-n", "--adjustment"],
  xargs: ["-I", "-i", "-n", "--max-args", "-L", "--max-lines", "-P", "--max-procs", "-s", "--max-chars", "-d",
    "--delimiter", "-E", "-e", "--eof", "-a", "--arg-file", "--process-slot-var"],
};
const CHDIR_OPTS = { env: ["-C", "--chdir"], sudo: ["-D", "--chdir"] };

// [the command's words, the wrapper words that were dropped, the folders wrappers change to]. env -S "<string>" is
// split and parsed again as env arguments, so the command inside is checked.
export function unwrapFull(words) {
  words = [...words];
  const dropped = [], chdirs = [];
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { dropped.push(w); i++; continue; }
    const prog = program(w);
    if (!Object.prototype.hasOwnProperty.call(WRAPPERS, prog)) break;
    const valueOpts = WRAPPERS[prog];
    dropped.push(w); i++;
    while (i < words.length && words[i].startsWith("-") && words[i] !== "-") {
      const opt = words[i];
      if (opt === "--") { dropped.push(opt); i++; break; }
      if (prog === "env" && (opt === "-S" || opt === "--split-string" || opt.startsWith("--split-string=") || (opt.startsWith("-S") && opt.length > 2))) {
        const separate = opt === "-S" || opt === "--split-string";
        const inner = separate ? (i + 1 < words.length ? words[i + 1] : "") : opt.includes("=") ? opt.slice(opt.indexOf("=") + 1) : opt.slice(2);
        words = [...words.slice(0, i), ...splitWords(inner), ...words.slice(i + (separate ? 2 : 1))];
        continue; // the split words are env arguments too: parse them as options again
      }
      const name = opt.split("=")[0];
      if ((CHDIR_OPTS[prog] ?? []).includes(name)) chdirs.push(opt.includes("=") ? opt.slice(opt.indexOf("=") + 1) : i + 1 < words.length ? words[i + 1] : "");
      const takes = valueOpts.includes(opt) && !opt.includes("=");
      dropped.push(...words.slice(i, i + (takes ? 2 : 1)));
      i += takes ? 2 : 1;
    }
  }
  return [words.slice(i), dropped, chdirs];
}
export const unwrap = (words) => unwrapFull(words)[0];

// What regular expressions see: every non-ASCII character becomes "?", so Python and JavaScript regex engines,
// which disagree about Unicode whitespace and case, give the same answer.
export const asciiOnly = (text) => text.replace(/[^\x00-\x7f]/gu, "?");
