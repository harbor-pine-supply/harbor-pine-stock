// The rules behind before-stop (SPEC section 9). Mirrors python/harness/rules_before_stop.py.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { Block, matches, strip } from "./common.mjs";
import { byCodePoint } from "./rules-session.mjs";

// A person's reason that a companion change isn't needed. Committed, in a protected folder (`.github/**` is a protected
// path), so the agent can't write one, the pull request shows it, and the full check in CI reads it (stage 1h-iii).
export const ACK_DIR = ".github/companion-acks";

function gitBytes(root, ...args) {
  try {
    const r = spawnSync("git", ["-C", root, ...args], { timeout: 20000, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
    return r.status === 0 ? r.stdout : null;
  } catch { return null; } // silent-ok: null tells the caller git couldn't run, and the caller treats that as a failure
}
const text = (b) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(b); // keep a BOM in a name, as Python does
const unreadable = (what) => new Block("companions", `it couldn't read what changed (${what}). Check git, then finish.`);

// Files changed on this branch since it left the default branch, plus uncommitted and untracked files, as paths
// relative to the project root (which may be a subfolder of the repository). Renames count on both sides. The reasons
// folder never counts as a change. requireBase (the full check): no default branch to compare with is an error, never
// "nothing changed" (in CI, a shallow checkout has no default branch).
export function changedFiles(root, def, requireBase = false) {
  if (gitBytes(root, "rev-parse", "--git-dir") === null) throw unreadable("not a git repository, or git isn't available");
  const prefixRaw = gitBytes(root, "rev-parse", "--show-prefix");
  if (prefixRaw === null) throw unreadable("git couldn't say where the project sits in the repository");
  const prefix = strip(text(prefixRaw));
  const files = new Set();
  let foundBase = false;
  const hasHead = gitBytes(root, "rev-parse", "--verify", "-q", "HEAD") !== null;
  for (const ref of [`refs/remotes/origin/${def}`, `refs/heads/${def}`]) { // fully qualified: a local branch named origin/main can't stand in
    if (!hasHead || gitBytes(root, "rev-parse", "--verify", "-q", ref) === null) continue; // this ref doesn't exist
    const base = gitBytes(root, "merge-base", ref, "HEAD");
    if (base === null) throw unreadable(`this branch shares no history with ${ref}`);
    const diff = gitBytes(root, "diff", "--name-only", "--no-renames", "--no-relative", "-z", strip(text(base)), "HEAD"); // repo-root paths
    if (diff === null) throw unreadable(`git diff against ${ref} failed`);
    for (const p of text(diff).split("\0")) if (p) files.add(p);
    foundBase = true;
    break;
  }
  if (requireBase && !foundBase) {
    throw unreadable(`neither refs/remotes/origin/${def} nor refs/heads/${def} exists, so there's nothing to compare this branch with;`
      + " fetch the default branch (in CI: actions/checkout with fetch-depth: 0)");
  }
  const status = gitBytes(root, "status", "--porcelain=v1", "-z", "-uall", "--no-renames", ":/"); // porcelain: repo-root paths
  if (status === null) throw unreadable("git status failed");
  for (const e of text(status).split("\0")) if (e.length > 3) files.add(e.slice(3));
  return [...files].filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length))
    .filter((p) => !p.startsWith(ACK_DIR + "/")).sort(byCodePoint); // a recorded reason is never itself a change
}

// Length-prefixed records with an explicit state per file (F = its bytes, D = deleted, X = unreadable), so two
// different sets of files and contents can never produce the same input.
export function ackPath(root, ruleWhen, paths) {
  const field = (b) => Buffer.concat([Buffer.from(`${b.length}:`), b]);
  const h = createHash("sha256").update(field(Buffer.from(ruleWhen, "utf8")));
  for (const p of [...paths].sort(byCodePoint)) {
    h.update(field(Buffer.from(p, "utf8")));
    try { h.update(Buffer.concat([Buffer.from("F"), field(readFileSync(join(root, p)))])); }
    catch (e) { h.update(e?.code === "ENOENT" ? Buffer.from("D") : Buffer.concat([Buffer.from("X"), field(randomBytes(16))])); } // unreadable: never matches a recorded reason
  }
  return `${ACK_DIR}/${h.digest("hex").slice(0, 16)}.txt`;
}

// A person's reason: a regular file at its own real path (a link to the file or to a folder on the way could point
// somewhere an agent can write), at least 15 characters of strict UTF-8, one leading BOM dropped (the decoder's
// default), line endings kept: as Python reads it.
function acked(root, rel) {
  const path = join(root, ...rel.split("/"));
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  try {
    if (!same(realpathSync.native(path), join(realpathSync.native(root), ...rel.split("/"))) || !statSync(path).isFile()) return false;
    return [...strip(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)))].length >= 15;
  } catch { return false; } // silent-ok: an unreadable reason counts as no reason, so the stop stays blocked
}

// Each companion rule that's broken, with the files that broke it and the path its reason would have, in rule order.
// Shared by before-stop and the full check's `companions` step, so the two never disagree.
export function brokenRules(cfg, root, requireBase = false) {
  const rules = cfg.companions;
  if (!rules.length) return [];
  const files = changedFiles(root, cfg.project.default_branch, requireBase);
  // A companion is a regular file the change adds or keeps: a deleted one never satisfies `needs`, and nor does a
  // folder or a link put where it was, so deleting the test isn't "a change in tests/**" (stage 1h-iii-c, the
  // practice repo's review gate, then the Codex review).
  const regular = (p) => { try { return lstatSync(p).isFile(); } catch { return false; } }; // silent-ok: a path that can't be read is not a companion
  const present = files.filter((f) => regular(join(root, ...f.split("/"))));
  const broken = [];
  for (const rule of rules) {
    const hits = files.filter((f) => matches(rule.when, f));
    if (!hits.length || present.some((f) => matches(rule.needs, f))) continue;
    const path = ackPath(root, rule.when, hits);
    if (acked(root, path)) continue;
    broken.push([rule, hits, path]);
  }
  return broken;
}

export function describe(broken) {
  const [rule, hits, path] = broken[0];
  const more = broken.length > 1 ? ` (+${broken.length - 1} more rules)` : "";
  return `${rule.why}. Changed ${hits.length} file(s) matching ${rule.when} (for example ${hits[0]}) but nothing matching ${rule.needs}.`
    + ` Add it, or a person records why it isn't needed in ${path} (agents can't write there).${more}`;
}

export function beforeStopDecide(call, cfg, root) {
  if (call.stop_hook_active === true) return; // already continuing because of a Stop hook: never loop
  const broken = brokenRules(cfg, root);
  if (broken.length) throw new Block("companions", `Before finishing: ${describe(broken)}`);
}
