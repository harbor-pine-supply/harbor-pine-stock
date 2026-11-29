// doctor and audit (SPEC sections 14 and 15). They read the same facts, so they never disagree.
// Mirrors python/harness/rules_doctor.py.
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { Block, git, loadConfig, lower, matches, norm, normpath, program, splitWords, strip } from "./common.mjs";
import { verify } from "./ledger.mjs";

// hook -> [event, tool names its matcher must cover (null = every tool; [] = matcher not checked), entry file names]
const HOOKS = {
  guard_files: ["PreToolUse", null, ["guard_files.py", "guard-files.mjs"]],
  guard_commands: ["PreToolUse", ["Bash", "PowerShell"], ["guard_commands.py", "guard-commands.mjs"]],
  after_edit: ["PostToolUse", ["Edit", "Write", "MultiEdit", "NotebookEdit"], ["after_edit.py", "after-edit.mjs"]],
  before_stop: ["Stop", [], ["before_stop.py", "before-stop.mjs"]],
  session_start: ["SessionStart", [], ["session_start.py", "session-start.mjs"]],
};
const GUARDS = ["guard_files", "guard_commands"];
const NAME_LIST = /^[A-Za-z0-9_\- ,|]*$/;
const RUNNERS = new Set(["py", "python", "python3", "node"]);
const RUNS = { py: ".py", python: ".py", python3: ".py", node: ".mjs" }; // which entry files each interpreter can run
// Options that can't stop the interpreter from running the file. Anything else (node --check, python -c, -m) might.
// (?![\s\S]): the very end of the text, as Python's \Z ($ would also match before a final newline)
export const SAFE_OPTIONS = { py: /^-(?:3(?:\.[0-9]+)?|[IBuEsS]+)(?![\s\S])/, python: /^-[IBuEsS]+(?![\s\S])/, python3: /^-[IBuEsS]+(?![\s\S])/, node: /^--(?:no-warnings|enable-source-maps)(?![\s\S])/ };
const PROJECT_VARS = ["${CLAUDE_PROJECT_DIR}", "$CLAUDE_PROJECT_DIR", "%CLAUDE_PROJECT_DIR%"];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } }; // silent-ok: a path that can't be read isn't a file, so the doctor reports it
// A string as JSON, ASCII only: the same text Python prints.
const q = (v) => JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
const MAX_DEPTH = 512;
// Arrays and objects nested deeper than MAX_DEPTH (outside strings): refused by both runtimes alike, so Python's
// recursion limit and Node's never decide.
export function tooDeep(text) {
  let depth = 0, inStr = false, esc = false;
  for (const c of text) {
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "[" || c === "{") { if (++depth > MAX_DEPTH) return true; }
    else if (c === "]" || c === "}") depth--;
  }
  return false;
}
// Strict UTF-8; one leading BOM is kept, so JSON.parse refuses it as Python's json.loads does.
function readJson(p) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(p));
  if (tooDeep(text)) throw new Error("nested too deep");
  return JSON.parse(text);
}

// [settings, null], or [null, why it can't be used].
export function readSettings(root) {
  let data;
  try { data = readJson(join(root, ".claude", "settings.json")); } catch (e) {
    if (e?.code === "ENOENT") return [null, "there's no .claude/settings.json, so no hook runs"];
    return [null, ".claude/settings.json isn't valid JSON (strict UTF-8, no comments)"];
  }
  if (!isObj(data)) return [null, ".claude/settings.json isn't a JSON object"];
  return [data, null];
}

// true when the matcher covers the needed tools, false when it doesn't, null when it's a regular expression.
export function covers(matcher, needed) {
  if (Array.isArray(needed) && needed.length === 0) return true;
  if (matcher === undefined || matcher === null || matcher === "" || matcher === "*") return true;
  if (typeof matcher !== "string" || !NAME_LIST.test(matcher)) return null;
  if (needed === null) return false;
  const names = new Set(matcher.split(/[|,]/).map(strip));
  return needed.every((n) => names.has(n));
}

// The kit's entry file is in a tools/harness folder, where the installer puts it (2026-11-25): a project's own hook
// that only shares the name, such as .claude/hooks/session-start.mjs, isn't the kit's hook.
export const isKitEntry = (word, name) => word === "tools/harness/" + name || word.endsWith("/tools/harness/" + name);

// [the entry file a hook command runs, as an absolute /-path; problems with how it runs it], or null when the
// command doesn't run it. The entry file is the first word, or the first word after py, python, python3 or node and
// their options: a command that only mentions the file (echo tools/harness/guard_files.py) doesn't run it.
// Exec form (args given): the words are the command, then each arg, exactly as written, with no shell.
export function entryPath(command, names, root, args = null) {
  const execForm = args !== null;
  const problems = [];
  let words;
  if (execForm && /[ 	]/.test(command) && !command.includes("/") && !command.includes("\\")) {
    problems.push("in exec form, command is one program to start -> move the rest into args");
    words = [...splitWords(command), ...args];
  } else words = execForm ? [command, ...args] : splitWords(command);
  if (!words.length || !words[0]) return null;
  // Claude Code substitutes the placeholder in command too, so a project-local interpreter is found.
  if (execForm) words[0] = words[0].split("${CLAUDE_PROJECT_DIR}").join(norm(root));
  let i = 0;
  const runner = program(words[0]);
  if (!RUNNERS.has(runner) && names.some((n) => isKitEntry(norm(words[0]), n))) problems.push("runs the file directly -> start it with an interpreter: py or python3 for .py, node for .mjs");
  if (RUNNERS.has(runner)) {
    i = 1;
    for (; i < words.length && words[i].startsWith("-"); i++) if (!SAFE_OPTIONS[runner].test(words[i])) problems.push(`the option ${words[i]} may stop ${runner} from running the file -> drop it`);
  }
  if (i >= words.length) return null;
  let w = norm(words[i]);
  if (!names.some((n) => isKitEntry(w, n))) return null;
  if (RUNNERS.has(runner) && !w.endsWith(RUNS[runner])) problems.push(`${runner} can't run ${w.split("/").pop()} -> use ${w.endsWith(".mjs") ? "node" : "py or python3"} for it`);
  if (RUNNERS.has(runner) && !which(words[0], root, execForm)) problems.push(`${words[0]} wasn't found, so the hook can't start -> install it, or fix the command`);
  // With no shell, only the placeholder reads as the project root.
  for (const v of execForm ? ["${CLAUDE_PROJECT_DIR}"] : PROJECT_VARS) w = w.split(v).join(norm(root));
  if (!(w.startsWith("/") || /^[A-Za-z]:\//.test(w))) w = norm(root).replace(/\/+$/, "") + "/" + w;
  return [normpath(w), problems];
}

// [{hook: true when fully wired}, problems, entry files found]. Each problem is one FIX line.
export function wiring(settings, root) {
  const wired = Object.fromEntries(Object.keys(HOOKS).map((h) => [h, false]));
  const problems = [], entries = [];
  if (settings === null) return [wired, problems, entries];
  const hooks = isObj(settings.hooks) ? settings.hooks : {};
  for (const [hook, [event, needed, names]] of Object.entries(HOOKS)) {
    const candidates = [];
    const groups = Object.prototype.hasOwnProperty.call(hooks, event) ? hooks[event] : null;
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!isObj(group)) continue;
      for (const h of Array.isArray(group.hooks) ? group.hooks : []) {
        if (!(isObj(h) && h.type === "command" && typeof h.command === "string")) continue;
        const hasArgs = Object.prototype.hasOwnProperty.call(h, "args");
        // Exec form with unusable args: Claude Code can't start it.
        if (hasArgs && !(Array.isArray(h.args) && h.args.every((a) => typeof a === "string"))) continue;
        const found = entryPath(h.command, names, root, hasArgs ? h.args : null);
        if (found === null) continue;
        const [path, how] = found;
        const mine = how.map((p) => `${hook}: ${p}`);
        if (!isFile(path)) mine.push(`${hook} runs ${path}, which doesn't exist -> install the kit's files there, or fix the path`);
        else entries.push(path);
        const matcher = group.matcher;
        const c = covers(matcher, needed);
        // Stop and SessionStart: the matcher isn't checked (SPEC section 14). An explicit null isn't "no matcher".
        if (Array.isArray(needed) && needed.length === 0) { /* not checked */ }
        else if (Object.prototype.hasOwnProperty.call(group, "matcher") && typeof matcher !== "string") mine.push(`${hook}'s matcher isn't a string -> use an exact list such as ${(needed || ["*"]).join("|")}`);
        else if (c === null) mine.push(`${hook}'s matcher ${q(matcher)} is a regular expression the doctor can't check -> use an exact list such as ${(needed || ["*"]).join("|")}`);
        else if (!c) {
          const want = needed === null ? 'every tool (no matcher, or "*")' : needed.join("|");
          mine.push(`${hook}'s matcher ${q(matcher)} doesn't cover ${want} -> set the matcher to ${needed === null ? '"*"' : want}`);
        }
        if (GUARDS.includes(hook) && h.onFailure !== "block") mine.push(`${hook} has no "onFailure": "block" -> add it, so a guard that crashes stops the tool call instead of letting it through`);
        candidates.push(mine);
      }
    }
    if (!candidates.length) problems.push(`${hook} isn't wired under ${event} -> add a ${event} hook that runs it`);
    else if (candidates.some((c) => !c.length)) wired[hook] = true;
    else problems.push(...candidates[0]);
  }
  return [wired, problems, entries];
}

export function denyMissing(settings, cfg) {
  const perms = isObj(settings) && isObj(settings.permissions) ? settings.permissions : {};
  const rules = new Set(Array.isArray(perms.deny) ? perms.deny.filter((r) => typeof r === "string") : []);
  return cfg.secrets.paths.filter((p) => ![`Read(${p})`, `Read(./${p})`, `Read(**/${p})`].some((r) => rules.has(r)));
}

function relative(path, root) {
  const base = normpath(norm(root)).replace(/\/+$/, "");
  return lower(path).startsWith(lower(base) + "/") ? path.slice(base.length + 1) : null;
}

const ACK_SAMPLE_ID = "0123456789abcdef"; // a real-looking reason id, for the folder check in protects() (SPEC section 14)

// [paths that should be protected and aren't, entry files outside the project]
export function protectedMissing(cfg, entries, root) {
  const wanted = ["harness.toml", ".claude/settings.json", ".git/config", ".git/hooks/pre-commit", ".git/harness/ledger.jsonl"];
  if (cfg.companions.length) wanted.push(".github/companion-acks/<id>.txt"); // a person's reasons: an agent that can write one approves its own exception (stage 1h-iii)
  const outside = [];
  for (const e of entries) {
    const rel = relative(e, root);
    if (rel === null) outside.push(e);
    else if (!wanted.includes(rel)) wanted.push(rel);
  }
  return [wanted.filter((w) => !cfg.protected.paths.some((p) => protects(p, w))), outside];
}

// A file is covered when a protected pattern matches it. "<id>" stands for every name in its folder, so only a pattern
// that matches the folder with a last segment of just `*` or `**` covers it: names or samples never do.
function protects(pattern, wanted) {
  if (!wanted.includes("<id>")) return matches(pattern, wanted);
  return ["*", "**"].includes(pattern.split("/").pop()) && matches(pattern, wanted.replace("<id>", ACK_SAMPLE_ID));
}

export const sample = (pattern) => pattern.split("**").join("x").split("*").join("x").split("?").join("x");

export function gitignoreMissing(cfg, root) {
  const allow = new Set(cfg.secrets.allow);
  const wanted = [[".scratch/", ".scratch/harness/x"], ...cfg.secrets.paths.map((p) => [p, sample(p)])];
  return wanted.filter(([, s]) => !allow.has(s.split("/").pop()) && git(root, "check-ignore", "--no-index", "-q", s) === null).map(([p]) => p);
}

const pathext = () => (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
// A file the system can start: on Windows one whose extension is in PATHEXT; elsewhere one with the execute bit.
// In exec form there's no shell, so on Windows only .exe or .com can start.
function runnable(p, execForm = false) {
  if (!isFile(p)) return false;
  if (process.platform === "win32") { const ext = lower(extname(p)); return pathext().map(lower).includes(ext) && (!execForm || ext === ".exe" || ext === ".com"); }
  try { accessSync(p, constants.X_OK); return true; } catch { return false; } // silent-ok: not runnable, so the doctor reports a FIX
}

// Found and runnable: a path from the project root, else on PATH; with PATHEXT on Windows, the execute bit elsewhere.
export function which(word, root, execForm = false) {
  const exts = [""];
  if (process.platform === "win32") exts.push(...pathext());
  if (word.includes("/") || word.includes("\\")) {
    const base = isAbsolute(word) ? word : join(root, word);
    return exts.some((ext) => runnable(base + ext, execForm));
  }
  for (const folder of (process.env.PATH || "").split(delimiter)) if (folder && exts.some((ext) => runnable(join(folder, word + ext), execForm))) return true;
  return false;
}

function ciRunsCheck(root) {
  const folder = join(root, ".github", "workflows");
  let names;
  try { names = readdirSync(folder).sort(); } catch { return false; } // silent-ok: no readable workflows folder means CI doesn't run check, and the doctor says so
  for (const n of names) {
    if (!(n.endsWith(".yml") || n.endsWith(".yaml"))) continue;
    let text;
    try { text = readFileSync(join(folder, n), "latin1"); } catch { continue; } // silent-ok: an unreadable workflow is skipped, and the search goes on to the next
    // A comment isn't a step: drop "# ..." at a line's start or after a space (a text check, not YAML).
    if (text.split("\n").map((l) => l.replace(/(?:^|[ \t])#[\s\S]*$/, "")).some((l) => /check\.(?:py|mjs)(?![A-Za-z0-9_])/.test(l))) return true;
  }
  return false;
}

function moduleTypeAbove(root) {
  let here = resolve(root);
  for (;;) {
    const parent = dirname(here);
    if (parent === here) return null;
    here = parent;
    try {
      const data = readJson(join(here, "package.json"));
      if (isObj(data) && data.type === "module") return norm(join(here, "package.json"));
    } catch { /* silent-ok: no package.json here, or not JSON */ }
  }
}

// [state, the program's name]: off, not set, not found or on. doctor and audit both use it.
export function reviewer(cfg, root) {
  const review = cfg.review;
  if (!review.required) return ["off", ""];
  if (!strip(review.command)) return ["not set", ""];
  const words = splitWords(review.command);
  return [words.length && which(words[0], root) ? "on" : "not found", words.length ? words[0] : review.command];
}

export function facts(root, cfg) {
  const [settings, settingsProblem] = readSettings(root);
  const [wired, wiringProblems, entries] = wiring(settings, root);
  return { settings, settingsProblem, wired, wiringProblems, entries, denyMissing: denyMissing(settings, cfg),
    ci: ciRunsCheck(root), git: git(root, "rev-parse", "--show-toplevel") !== null, reviewer: reviewer(cfg, root) };
}

export function cmdDoctor(root) {
  const lines = [`ok   runtime: Node ${process.versions.node}`];
  const counts = { ok: 1, warn: 0, FIX: 0 };
  const say = (status, check, text) => { counts[status]++; lines.push(`${status.padEnd(4)} ${check}: ${text}`); };
  const summary = () => `doctor: ${counts.ok} ok, ${counts.warn} warn, ${counts.FIX} to fix`;
  let cfg;
  try { cfg = loadConfig(root); } catch (e) {
    if (!(e instanceof Block)) throw e;
    say("FIX", "config", `${e.reason} -> fix harness.toml by hand; the other checks need it`);
    lines.push(summary());
    return [false, lines];
  }
  say("ok", "config", "harness.toml reads and validates");
  const f = facts(root, cfg);
  if (f.git) say("ok", "git", "inside a git repository");
  else say("FIX", "git", "this isn't a git repository (or git isn't installed) -> git init, or run the doctor from the project");
  if (f.settingsProblem) say("FIX", "settings", `${f.settingsProblem} -> add the kit's .claude/settings.json`);
  else if (f.wiringProblems.length) for (const p of f.wiringProblems) say("FIX", "settings", p);
  else say("ok", "settings", `${Object.keys(HOOKS).length} hooks wired; both guards fail closed (onFailure block)`);
  if (f.settingsProblem) say("FIX", "deny", "no settings file, so no deny rules -> add them with the settings file");
  else if (f.denyMissing.length) say("FIX", "deny", `no Read deny rule for ${f.denyMissing.join(", ")} -> add ${f.denyMissing.map((p) => `"Read(${p})"`).join(", ")} to permissions.deny in .claude/settings.json`);
  else say("ok", "deny", `a Read deny rule for each of the ${cfg.secrets.paths.length} secret patterns`);
  const [missing, outside] = protectedMissing(cfg, f.entries, root);
  if (missing.length) say("FIX", "protected", `an agent could change ${missing.join(", ")} -> add them to [protected] paths (never let the player edit the referee)`);
  else say("ok", "protected", "the config, settings, ledger and hook files are protected");
  for (const e of outside) say("warn", "protected", `${e} is outside the project, so the guards can't protect it`);
  if (!f.git) say("FIX", "gitignore", "needs git -> see the git line");
  else {
    const gi = gitignoreMissing(cfg, root);
    if (gi.length) say("FIX", "gitignore", `git doesn't ignore ${gi.join(", ")} -> add each as a line in .gitignore`);
    else say("ok", "gitignore", ".scratch/ and every secret pattern are ignored");
  }
  const [ok, line] = verify(root);
  if (ok) say("ok", "ledger", line.startsWith("OK: ") ? line.slice(4) : line);
  else say("FIX", "ledger", `${line} -> a person needs to look: entries were changed or a write was cut short`);
  const [rstate, rname] = f.reviewer;
  if (rstate === "off") say("ok", "reviewer", "review not required ([review] required = false)");
  else if (rstate === "not set") say("FIX", "reviewer", "review is required but [review] command is empty -> set it, for example codex exec --sandbox read-only");
  else if (rstate === "on") say("ok", "reviewer", `${rname} found`);
  else say("FIX", "reviewer", `${rname} wasn't found (or can't be run) -> install it, set [review] command to the reviewer you use, or set [review] required = false until you have one`);
  if (f.ci) say("ok", "ci", "a workflow runs the harness check");
  else say("warn", "ci", "no workflow in .github/workflows runs check.py or check.mjs, so check runs only when someone remembers");
  const above = moduleTypeAbove(root);
  if (above) say("warn", "module-type", `${above} sets "type": "module", so .js scripts below it run as ES modules; name CommonJS scripts .cjs`);
  else say("ok", "module-type", "no package.json above the project changes how .js scripts run");
  lines.push(summary());
  return [counts.FIX === 0, lines];
}

export function cmdAudit(root) {
  let cfg;
  try { cfg = loadConfig(root); } catch (e) { if (e instanceof Block) return [false, [`FAIL: ${e.reason}`]]; throw e; }
  const f = facts(root, cfg);
  const w = f.wired, g = cfg.git, n = cfg.secrets.paths.length;
  const state = (hook, on, text) => (!on ? "off" : hook && !w[hook] ? "not wired" : text); // off first: the config turned it off
  const denyState = n === 0 ? "off" : f.settingsProblem ? "missing" : f.denyMissing.length ? `partial: ${n - f.denyMissing.length} of ${n} patterns` : `${n} patterns`;
  const reviewState = f.reviewer[0];
  const companionsGated = cfg.check.builtins.includes("companions") && f.ci;
  const exists = (name) => isFile(join(root, name));
  const rows = [
    ["Secret files", "`guard_files` hook", "enforces", state("guard_files", n > 0, `${n} patterns`)],
    ["Read deny rules", "`.claude/settings.json`", "enforces", denyState],
    ["Protected paths", "`guard_files` hook", "enforces", state("guard_files", cfg.protected.paths.length > 0, `${cfg.protected.paths.length} paths`)],
    ["Blocked git commands", "`guard_commands` hook", "enforces", state("guard_commands", g.blocked.length > 0, `${g.blocked.length} commands`)],
    ["No pushes to the default branch", "`guard_commands` hook", "enforces", state("guard_commands", g.protect_default_branch, `on (${cfg.project.default_branch})`)],
    ["Branch names", "`guard_commands` hook", "enforces", state("guard_commands", g.branch_prefixes.length > 0, g.branch_prefixes.join(" "))],
    ["No self-merge", "`guard_commands` hook", "enforces", state("guard_commands", cfg.github.block_self_merge, "on")],
    ["No waits on a process name", "`guard_commands` hook", "enforces", state("guard_commands", cfg.waits.block_name_polling, "on")],
    ["Live changes: state note and outcome", "`guard_commands` hook and the ledger", "enforces", state("guard_commands", cfg.live_state.patterns.length > 0, `${cfg.live_state.patterns.length} patterns`)],
    ["Check after each edit", "`after_edit` hook", "enforces", state("after_edit", Boolean(strip(cfg.commands.quick)), "on")],
    // before_stop blocks once per turn, so on its own the rule asks; it enforces only when the full check runs it in CI
    // too (stage 1h-iii, from the audit's own video).
    ["Companion changes", companionsGated ? "`before_stop` hook (once per turn) and `check` in CI" : "`before_stop` hook (once per turn)",
      companionsGated ? "enforces" : "asks", state("before_stop", cfg.companions.length > 0, `${cfg.companions.length} rules`)],
    ["Full check", f.ci ? "`check` in CI" : "`check`, run by hand", f.ci ? "enforces" : "asks", f.ci ? "on" : "local only"],
    ["Second-opinion review", "`review check`", "enforces", reviewState],
    ["Project rules", "`CLAUDE.md`", "asks", exists("CLAUDE.md") ? "present" : "missing"],
    ["Rules for other agents", "`AGENTS.md`", "asks", exists("AGENTS.md") ? "present" : "missing"],
    ["Handoff from the last session", "`session_start` hook", "asks", state("session_start", true, "on")],
  ];
  const offStates = new Set(["off", "not wired", "missing", "not set", "not found"]);
  const lines = ["| Rule | How | Asks or enforces | State |", "|---|---|---|---|", ...rows.map((r) => `| ${r.join(" | ")} |`)];
  const weak = (s) => offStates.has(s) || s.startsWith("partial");
  const off = rows.filter((r) => weak(r[3])).length;
  const enforced = rows.filter((r) => r[2] === "enforces" && !weak(r[3])).length;
  const asked = rows.filter((r) => r[2] === "asks" && !weak(r[3])).length;
  lines.push("", `${enforced} enforced, ${asked} asked, ${off} off, partial or not wired`);
  return [true, lines];
}
