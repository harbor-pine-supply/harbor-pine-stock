// start (SPEC section 13): begin a work package the same way every time: a plan first, a restore point, its own branch.
// Mirrors python/harness/rules_start.py.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { asciiOnly, git, lower, strip } from "./common.mjs";
import { append, verify } from "./ledger.mjs";

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
// [\s\S] where Python has ".", so a stray CR reads the same in both.
const HEADING = /^#{1,6}[ \t]+([\s\S]*?)[ \t#]*$/;
const NUMBER = /^[0-9]+(?:\.[0-9]+)*\.?[ \t]+/;
const LIST_ITEM = /^[ \t]*(?:[-*]|[0-9]+\.)[ \t]+([\s\S]*)$/;
const FENCE = /^(`{3,}|~{3,})([\s\S]*)$/;
const PLACEHOLDERS = new Set(["todo", "tbd", "..."]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A line that says something: at least 3 characters after any list marker, and not a placeholder.
function content(text) {
  const m = LIST_ITEM.exec(text);
  const body = strip(m ? m[1] : text);
  return body.length >= 3 && !PLACEHOLDERS.has(lower(body));
}

// [heading, its lines] for each heading outside code fences; the heading without a leading number, lowercased.
export function sections(text) {
  const out = [];
  let fence = null;
  for (const line of asciiOnly(text).replace(/\r\n/g, "\n").split("\n")) {
    const m = FENCE.exec(line.replace(/^[ \t]+/, ""));
    if (fence !== null) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence[1] && !strip(m[2])) fence = null;
      else if (out.length) out[out.length - 1][1].push(line);
      continue;
    }
    if (m) { fence = [m[1][0], m[1].length]; continue; }
    const h = HEADING.exec(line);
    if (h) out.push([lower(strip(strip(h[1]).replace(NUMBER, ""))), []]);
    else if (out.length) out[out.length - 1][1].push(line);
  }
  return out;
}

// What the plan is missing, in the order the config lists the sections; empty when it's complete.
export function planProblems(text, cfg) {
  const found = sections(text);
  const problems = [];
  for (const name of cfg.plans.required_sections) {
    const want = lower(strip(name));
    const bodies = found.filter(([heading]) => heading.startsWith(want)).map(([, lines]) => lines);
    if (!bodies.length) problems.push(`no '${name}' section`);
    else if (!bodies.some((lines) => lines.some(content))) problems.push(`'${name}' is empty`);
  }
  const criteria = strip(cfg.plans.criteria_section);
  if (criteria) {
    const want = lower(criteria);
    const items = found.filter(([heading]) => heading.startsWith(want)).flatMap(([, lines]) => lines).filter((l) => LIST_ITEM.test(l));
    if (!items.some(content)) problems.push(`'${criteria}' has no list item (a criterion that can fail)`);
  }
  return problems;
}

// The newest <plans.dir>/YYYY-MM-DD-<package>.md, by the date in its name.
export function findPlan(root, cfg, pkg) {
  const folder = join(root, cfg.plans.dir);
  const pattern = new RegExp("^[0-9]{4}-[0-9]{2}-[0-9]{2}-" + escapeRe(pkg) + "\\.md$");
  let names;
  try {
    names = readdirSync(folder).filter((n) => {
      if (!pattern.test(n)) return false;
      try { return statSync(join(folder, n)).isFile(); } catch { return false; } // silent-ok: a name that can't be read isn't counted as a plan
    }).sort();
  } catch { return null; } // silent-ok: an unreadable plans folder means no plan, so start refuses
  return names.length ? names[names.length - 1] : null;
}

export function cmdStart(root, cfg, args) {
  const usage = "usage: start <package> [--prefix <prefix>]   (package: lowercase letters, digits and -)";
  let pkg, prefix;
  if (args.length === 1) [pkg, prefix] = [args[0], null];
  else if (args.length === 3 && args[1] === "--prefix") [pkg, prefix] = [args[0], args[2]];
  else return [false, usage];
  if (!NAME.test(pkg)) return [false, `FAIL: '${pkg}' isn't a package name: lowercase letters, digits and -, up to 64 characters`];
  const prefixes = cfg.git.branch_prefixes;
  if (prefix === null) prefix = prefixes.length ? prefixes[0] : "feat/";
  else if (prefixes.length && !prefixes.includes(prefix)) return [false, `FAIL: --prefix ${prefix} isn't one of git.branch_prefixes (${prefixes.join(", ")})`];
  if (git(root, "rev-parse", "--show-toplevel") === null) return [false, "FAIL: this isn't a git repository (or git isn't installed), so there's nothing to branch from"];
  const def = cfg.project.default_branch;
  const current = git(root, "symbolic-ref", "--short", "-q", "HEAD");
  if (current !== def) return [false, `FAIL: start from ${def} (now on ${current || "a detached HEAD"}), so packages don't stack by accident: git switch ${def}`];
  const dirty = git(root, "status", "--porcelain=v1", "-uno", "--ignore-submodules=none"); // a moved submodule counts
  if (dirty === null) return [false, "FAIL: git status failed"];
  if (dirty) return [false, "FAIL: there are uncommitted changes to tracked files: commit them on a branch or put them aside first"];
  const flags = git(root, "ls-files", "-v", "--", ":/"); // the whole repository, as git status sees it
  if (flags === null) return [false, "FAIL: git ls-files failed"];
  const hidden = flags.split("\n").filter((l) => l[0] === "S" || /^[a-z]/.test(l)).map((l) => l.slice(2));
  if (hidden.length) return [false, `FAIL: ${hidden.length} tracked file(s) are marked assume-unchanged or skip-worktree (for example ${hidden[0]}), so changes to them don't show: clear the flag (git update-index --no-assume-unchanged --no-skip-worktree <file>) first`];
  const [ok, line] = verify(root);
  if (!ok) return [false, `FAIL: the ledger doesn't verify (${line}); a person needs to look before new work starts`];
  const plansDir = cfg.plans.dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const name = findPlan(root, cfg, pkg);
  if (name === null) return [false, `FAIL: no plan: write ${plansDir}/YYYY-MM-DD-${pkg}.md first, with the sections ${cfg.plans.required_sections.join(", ")}`];
  const planRel = `${plansDir}/${name}`;
  let raw, text;
  try {
    raw = readFileSync(join(root, plansDir, name));
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw); // drops one leading BOM, as Python's utf-8-sig does
  } catch { return [false, `FAIL: ${planRel} couldn't be read as UTF-8`]; }
  const problems = planProblems(text, cfg);
  if (problems.length) return [false, `FAIL: ${planRel} isn't ready: ${problems.join("; ")}`];
  const branch = prefix + pkg, tag = "pre-" + pkg;
  if (git(root, "rev-parse", "--verify", "-q", `refs/heads/${branch}`) !== null) return [false, `FAIL: the branch ${branch} already exists: pick another name, or switch to it`];
  if (git(root, "rev-parse", "--verify", "-q", `refs/tags/${tag}`) !== null) return [false, `FAIL: the tag ${tag} already exists: this package was started before`];
  const head = git(root, "rev-parse", "HEAD");
  if (!head) return [false, "FAIL: there's no commit to start from yet"];
  if (git(root, "check-ref-format", `refs/heads/${branch}`) === null) return [false, `FAIL: ${branch} isn't a valid branch name`];
  // The branch points at the same commit as HEAD, so moving HEAD to it (symbolic-ref) changes no file and runs no
  // checkout hook: a hook that fails can't leave a half-done switch. Signing is off, so the tag stays lightweight.
  if (git(root, "-c", "tag.gpgSign=false", "tag", tag, head) === null) return [false, `FAIL: couldn't create the tag ${tag}; nothing was changed`];
  const done = [`refs/tags/${tag}`];
  if (git(root, "branch", "--no-track", branch, head) === null) return undo(root, done, def, `couldn't create the branch ${branch}`);
  done.push(`refs/heads/${branch}`);
  if (git(root, "symbolic-ref", "HEAD", `refs/heads/${branch}`) === null) return undo(root, done, def, `couldn't switch to ${branch}`);
  const detail = { package: pkg, branch, tag, plan: planRel, plan_sha256: createHash("sha256").update(raw).digest("hex"), from: head };
  if (!append(root, "start", "start", detail)) {
    const damaged = !verify(root)[0]; // a write cut short can leave a partial line: say so, don't claim "nothing changed"
    return undo(root, done, def, damaged ? "the ledger couldn't be written, and it no longer verifies: a person needs to look (ledger verify)" : "the ledger couldn't be written", true, !damaged);
  }
  return [true, `OK: started ${pkg} on ${branch} from ${head.slice(0, 7)}; restore point tag ${tag}; plan ${planRel}`];
}

// Put everything back as it was, and say exactly what couldn't be put back.
function undo(root, refs, def, why, switched = false, ledgerOk = true) {
  // HEAD still names the new branch: deleting it would leave HEAD pointing at nothing, so keep everything.
  if (switched && git(root, "symbolic-ref", "HEAD", `refs/heads/${def}`) === null) return [false, `FAIL: ${why}, and HEAD couldn't be moved back, so ${refs.join(", ")} are kept: git switch ${def}; ${[...refs].reverse().map((r) => `git update-ref -d ${r}`).join("; ")}`];
  const left = [];
  for (const ref of [...refs].reverse()) if (git(root, "update-ref", "-d", ref) === null) left.push(`${ref} is still there (git update-ref -d ${ref})`);
  if (left.length) return [false, `FAIL: ${why}, and undoing it didn't finish: ${left.join("; ")}`];
  return [false, `FAIL: ${why}; ${ledgerOk ? "nothing was changed" : "git is back as it was"}`];
}
