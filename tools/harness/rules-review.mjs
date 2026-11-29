// The review gate (SPEC section 12): a second opinion, pinned to the exact change it reviewed.
// Mirrors python/harness/rules_review.py.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Block, asciiOnly, matches, strip } from "./common.mjs";
import { LedgerError, append, entries as ledgerEntries, harnessDir } from "./ledger.mjs";
import { runCommand } from "./rules-after-edit.mjs";

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// A whole line: optional markdown emphasis or heading marks, "Verdict:", one verdict, optional trailing marks. A quoted
// line ("> Verdict: …") or one inside a ``` code fence doesn't count.
const VERDICT = /^[ \t*#_-]*verdict[ \t*_]*:[ \t*_]*(NOT READY|SHIP WITH FIXES|SHIP)[ \t*_.!]*$/i;
const DIFF_FLAGS = ["--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--binary", "--no-relative"];
const MIN_REVIEW = 200;
const INSTRUCTIONS = `# Review request

You are reviewing a change as a second reader: you didn't write it. Read it as if it could be wrong.

Answer these, each with file:line and a concrete input:
1. Where would this pass when it should fail (a check that can't fail, a test that doesn't test the change)?
2. What does the change claim that it doesn't do, or do that it doesn't say?
3. What is missing: a test, an error path, a limit, a rollback?
4. What would you want a person to look at first?

The harness kit's known limits are below. A limit listed there, or one the project documents itself, isn't a finding
unless the change makes it worse: name it as accepted.

Known limits of the harness kit (accepted; the server side covers them: branch rules, required checks, code owners and
a person's approval):
- CI can't run \`review check\`: the saved review lives in the git folder of the machine that ran it. On GitHub the gate
  is a person's approval, with the verdict posted on the pull request.
- The file and command guards read the command line. They don't see a script that opens files itself, a variable that
  holds a file's name, shell aliases, filesystem links, or a move to another commit (switch, checkout <branch>, merge,
  pull, rebase, cherry-pick, revert), whose files were committed and reviewed.
- A shell pattern starting with \`*\`, or two wildcards that meet only by coincidence, isn't tested for secret files.
- The code guards don't follow data flow: an environment object held in a variable, or a default set after the read.
- patch's simple backup suffix set by the SIMPLE_BACKUP_SUFFIX setting, which the guard can't see (-z is read), and a
  numbered backup whose number an earlier part of the same command line changes (the guard reads the folder first).

If you couldn't read the code, say so plainly rather than reviewing nothing.
End with one final line of exactly this form, choosing one verdict:
Verdict: <SHIP | SHIP WITH FIXES | NOT READY>
`;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const utf8 = (b) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b); // keep a BOM, as Python's decode does

function gitBytes(root, ...args) {
  try {
    const r = spawnSync("git", ["-C", root, ...args], { timeout: 60000, maxBuffer: 512 * 1024 * 1024, windowsHide: true });
    return r.status === 0 ? r.stdout : null;
  } catch { return null; } // silent-ok: null tells the caller git couldn't run, and the caller treats that as a failure
}

// [base, head commit, diff bytes, changed files] from one snapshot; refs fully qualified.
export function change(root, def) {
  const headRaw = gitBytes(root, "rev-parse", "--verify", "-q", "HEAD^{commit}");
  if (headRaw === null) throw new Block("review", "there's no commit to review yet (or this isn't a git repository).");
  const head = strip(utf8(headRaw));
  let base = null;
  for (const ref of [`refs/remotes/origin/${def}`, `refs/heads/${def}`]) {
    if (gitBytes(root, "rev-parse", "--verify", "-q", ref) === null) continue;
    const mb = gitBytes(root, "merge-base", ref, head);
    if (mb === null) throw new Block("review", `this branch shares no history with ${ref}, so the change can't be worked out.`);
    base = strip(utf8(mb));
    break;
  }
  base = base || EMPTY_TREE;
  const diff = gitBytes(root, "diff", ...DIFF_FLAGS, base, head);
  const names = gitBytes(root, "diff", "--name-only", "--no-renames", "--ignore-submodules=none", "--no-relative", "-z", base, head);
  if (diff === null || names === null) throw new Block("review", "git diff failed, so the change can't be worked out.");
  return [base, head, diff, utf8(names).split("\0").filter(Boolean)];
}

const reviewFile = (root, digest) => join(harnessDir(root), "reviews", digest.slice(0, 16) + ".md");

export function verdictOf(text) {
  if ([...strip(text)].length < MIN_REVIEW) return null;
  let found = null, fence = null; // [character, length] of the open code fence, as Markdown defines one
  for (const line of asciiOnly(text).replace(/\r\n/g, "\n").split("\n")) { // ASCII only, so both runtimes read the same lines
    const m = /^(`{3,}|~{3,})(.*)$/.exec(line.replace(/^[ \t]+/, ""));
    if (fence === null) { if (m) { fence = [m[1][0], m[1].length]; continue; } }
    else {
      if (m && m[1][0] === fence[0] && m[1].length >= fence[1] && !strip(m[2])) fence = null; // same kind, at least as long, nothing after
      continue;
    }
    const v = VERDICT.exec(line);
    if (v) found = v[1].toUpperCase();
  }
  return found;
}

function writeRequest(root, files, diff) {
  const folder = join(root, ".scratch", "harness", "review");
  mkdirSync(folder, { recursive: true });
  const path = join(folder, "request.md");
  writeFileSync(path, Buffer.concat([
    Buffer.from(INSTRUCTIONS, "utf8"),
    Buffer.from("\n## Changed files\n" + files.map((p) => `- ${p}`).join("\n") + "\n\n## The diff\n```diff\n", "utf8"),
    diff, Buffer.from("\n```\n"),
  ]));
  return path;
}

export function cmdPrompt(root, cfg) {
  const [, , diff, files] = change(root, cfg.project.default_branch);
  writeRequest(root, files, diff);
  return [true, `OK: review request written to .scratch/harness/review/request.md (${files.length} file(s), ${diff.length} bytes)`];
}

export function cmdRun(root, cfg) {
  const command = cfg.review.command;
  if (!strip(command)) return [false, "FAIL: no reviewer is set. Set [review] command in harness.toml (for example codex exec --sandbox read-only)."];
  const [, head, diff, files] = change(root, cfg.project.default_branch); // one snapshot: the request and the hash match
  const digest = sha(diff);
  const request = writeRequest(root, files, diff);
  let [code, output, problem] = runCommand(command, root, cfg.review.timeout_seconds, request);
  const verdict = verdictOf(output);
  const after = gitBytes(root, "rev-parse", "--verify", "-q", "HEAD^{commit}");
  if (after === null || strip(utf8(after)) !== head) problem = problem || "ran while the branch moved (a new commit), so its review covers neither version";
  if (problem || code !== 0) { // a failed run never leaves an eligible review behind
    append(root, "review", "review", { diff: digest, verdict: "failed", sha256: sha(Buffer.from(output, "utf8")) });
    return [false, `FAIL: the reviewer ${problem || `exited with ${code}`}; no review saved`];
  }
  if (verdict === null) {
    append(root, "review", "review", { diff: digest, verdict: "none", sha256: sha(Buffer.from(output, "utf8")) });
    return [false, `FAIL: no review: the reviewer's output had no 'Verdict:' line or was under ${MIN_REVIEW} characters`];
  }
  const path = reviewFile(root, digest);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.from(output, "utf8"));
  if (!append(root, "review", "review", { diff: digest, verdict, sha256: sha(readFileSync(path)) })) {
    rmSync(path, { force: true });
    return [false, "FAIL: the ledger couldn't be written, so the review wasn't saved"];
  }
  return [verdict !== "NOT READY", `${verdict !== "NOT READY" ? "OK" : "FAIL"}: review ${verdict} for change ${digest.slice(0, 16)}`];
}

export function cmdCheck(root, cfg) {
  if (!cfg.review.required) return [true, "PASS: review not required ([review] required = false)"];
  const dirty = gitBytes(root, "status", "--porcelain=v1", "-uno", "--ignore-submodules=none");
  if (dirty === null) return [false, "FAIL: git status failed, so the change can't be checked"];
  if (strip(utf8(dirty))) return [false, "FAIL: commit first: the review covers commits, and there are uncommitted changes"];
  const [, , diff, files] = change(root, cfg.project.default_branch);
  // A protected file is never "docs only", even when it's Markdown: CLAUDE.md, AGENTS.md and the skills are the
  // agent's rules, so a change to them is reviewed (stage 1h, from the install PR's review).
  if (files.length && files.every((f) => cfg.review.exempt.some((p) => matches(p, f)) && !cfg.protected.paths.some((p) => matches(p, f)))) return [true, "PASS: docs only, no review needed"];
  if (!files.length) return [true, "PASS: no change to review"];
  const digest = sha(diff);
  let saved;
  try { saved = readFileSync(reviewFile(root, digest)); }
  catch (e) { if (e?.code === "ENOENT") return [false, `FAIL: no review for this change (${digest.slice(0, 16)}); run review run (a changed line needs a new review)`]; throw e; }
  const verdict = verdictOf(utf8(saved));
  if (verdict === null) return [false, `FAIL: the saved review for ${digest.slice(0, 16)} has no verdict`];
  let recorded;
  try { recorded = ledgerEntries(root).filter((e) => e.kind === "review" && e.detail?.diff === digest); }
  catch (e) { if (e instanceof LedgerError) return [false, "FAIL: the ledger can't be trusted (run ledger verify), so no review counts"]; throw e; }
  const last = recorded[recorded.length - 1];
  if (!last || last.detail.sha256 !== sha(saved) || last.detail.verdict !== verdict) return [false, `FAIL: the saved review for ${digest.slice(0, 16)} doesn't match the ledger's record of it`];
  if (verdict === "NOT READY") return [false, `FAIL: review NOT READY for ${digest.slice(0, 16)}: fix the findings, commit, and review again`];
  return [true, `PASS: review ${verdict} for change ${digest.slice(0, 16)}`];
}
