// The rules behind guard-commands (SPEC section 5). Mirrors python/harness/rules_commands.py function for function.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { allowLive, openLive } from "./ledger.mjs";
import { Block, Unsupported, asciiOnly, commandWords, lower, maskQuotes, program, resolve, splitSegments, strip, unwrap } from "./common.mjs";

const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const GIT_VALUE_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix"]);
const WAIT_LOOP = /\b(until|while)\b[\s\S]*\b(sleep|Start-Sleep)\b|\bdo\s*\{[\s\S]*Start-Sleep[\s\S]*\}\s*(while|until)\b/i;
const BY_NAME = /\b(tasklist|pgrep|pidof|Get-Process)\b|\bps\s+(aux|-e|-ef|-A)\b|\bps\b\s*\|\s*grep|Win32_Process/i;
const MERGE_API = /\/pulls\/[^/\s]+\/merge\b|mergepullrequest|enablepullrequestautomerge/i;
const NOTE_FIELDS = ["What:", "Current value:", "Also read by:", "How I'll verify:"];
const PUSH_VALUE_OPTS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const GIT_CONFIG_RISKY = /^(alias\.|push\.|remote\..+\.(push|pushurl|mirror)$|branch\..+\.(remote|merge|pushremote)$|core\.hookspath$)/; // subsection names can contain dots
const BRANCH_NONCREATE = new Set(["-d", "-D", "--delete", "-m", "-M", "--move", "-c", "-C", "--copy", "-l", "--list", "-a", "--all", "-r",
  "--remotes", "-v", "-vv", "--verbose", "--contains", "--no-contains", "--merged", "--no-merged",
  "--show-current", "-u", "--set-upstream-to", "--unset-upstream", "--edit-description", "--points-at"]);

export function gitCall(words) {
  words = unwrap(words);
  if (!words.length || program(words[0]) !== "git") return null;
  const dirs = [], configs = []; let gitdir = false, i = 1;
  while (i < words.length) {
    const w = words[i];
    if (w === "-C" && i + 1 < words.length) { dirs.push(words[i + 1]); i += 2; }
    else if (w.startsWith("-C") && w.length > 2) { dirs.push(w.slice(2)); i++; }
    else if (w === "-c" && i + 1 < words.length) { configs.push(words[i + 1]); i += 2; }
    else if (w.startsWith("-c") && !w.startsWith("--") && w.length > 2) { configs.push(w.slice(2)); i++; }
    else if (GIT_VALUE_OPTS.has(w)) { gitdir = gitdir || w === "--git-dir" || w === "--work-tree"; i += 2; }
    else if (w.startsWith("--") && GIT_VALUE_OPTS.has(w.split("=")[0])) { const k = w.split("=")[0]; gitdir = gitdir || k === "--git-dir" || k === "--work-tree"; i++; }
    else if (w.startsWith("-")) i++;
    else return { sub: w, args: words.slice(i + 1), dirs, configs, gitdir };
  }
  return null;
}

export function flagPresent(flag, args) {
  return args.some((a) => a === flag || (flag.startsWith("--") && a.startsWith(flag + "="))
    || (/^-[A-Za-z]$/.test(flag) && /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(flag[1])));
}

function positional(args, valueOpts) {
  const out = []; let skip = false;
  for (const a of args) {
    if (skip) skip = false;
    else if (valueOpts.has(a)) skip = true;
    else if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

function currentBranch(folder) {
  if (folder === null) return null;
  try {
    const r = spawnSync("git", ["-C", folder, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8", timeout: 5000 });
    const out = strip(r.stdout ?? "");
    return r.status === 0 && out ? out : null;
  } catch { return null; } // silent-ok: an unknown branch blocks the push (push-target)
}

function checkConfig(args) {
  const reading = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l", "--get-urlmatch", "--get-color", "--get-colorbool"]);
  const writingFlags = new Set(["--unset", "--unset-all", "--add", "--replace-all", "--rename-section", "--remove-section", "-e", "--edit"]);
  const pos = positional(args, new Set(["--file", "-f", "--blob", "--type", "--default", "--comment"]));
  let writing, key;
  if (pos.length && ["set", "unset", "rename-section", "remove-section", "edit"].includes(pos[0])) { writing = true; key = pos[1] ?? ""; }
  else if (pos.length && ["get", "list", "get-regexp", "get-urlmatch", "get-color", "get-colorbool"].includes(pos[0])) return;
  else {
    if (args.some((a) => reading.has(a))) return;
    writing = pos.length >= 2 || args.some((a) => writingFlags.has(a));
    key = pos[0] ?? "";
  }
  if (writing && (args.some((a) => a === "-e" || a === "--edit") || pos[0] === "edit" || GIT_CONFIG_RISKY.test(lower(key)))) {
    throw new Block("git-config", "changing git aliases, push settings or hooks changes what later git commands do. Ask a person to make that change.");
  }
}

function checkPush(args, cfg, folder, gitdir) {
  const def = lower(cfg.project.default_branch);
  const forceBlocked = cfg.git.blocked.some((e) => { const p = e.split(/\s+/).filter(Boolean); return p.length === 2 && p[0] === "push" && (p[1] === "--force" || p[1] === "-f"); });
  if (args.some((a) => a === "--all" || a === "--mirror")) throw new Block("push-target", "--all and --mirror push the default branch too. Push one branch by name: git push origin <branch>.");
  const pos = positional(args, PUSH_VALUE_OPTS);
  // --repo names the remote, so every positional is a refspec; found only as an option, not as -o's value.
  let hasRepo = false;
  for (let i = 0, skip = false; i < args.length; i++) {
    const a = args[i];
    if (skip) skip = false;
    else if (a === "--repo") { hasRepo = true; skip = true; }
    else if (a.startsWith("--repo=")) hasRepo = true;
    else if (PUSH_VALUE_OPTS.has(a)) skip = true;
  }
  const refspecs = hasRepo ? pos : pos.slice(1);
  if (forceBlocked && refspecs.some((s) => s.startsWith("+"))) throw new Block("git-blocked", "a refspec starting with + is a force push. Push without + and open a pull request.");
  if (!cfg.git.protect_default_branch) return;
  if (!refspecs.length) throw new Block("push-target", "name the remote and the branch, so it can't land on the default branch by local settings: git push origin <branch> (or -u origin <branch> the first time).");
  for (const spec of refspecs) {
    const s = spec.replace(/^\++/, "");
    if (s === ":" || s.includes("*")) throw new Block("push-target", "matching (:) and wildcard refspecs can include the default branch. Push one branch by name.");
    let dst = s.split(":").pop();
    if (lower(dst).startsWith("refs/heads/")) dst = dst.slice("refs/heads/".length);
    if (lower(dst) === def) throw new Block("push-target", `nothing is pushed to ${def} directly. Push your branch and open a pull request.`);
    if ((lower(dst) === "head" || dst === "@") && !s.includes(":")) {
      const branch = gitdir ? null : currentBranch(folder);
      if (branch === null || lower(branch) === def) throw new Block("push-target", `HEAD is ${def}, or the current branch couldn't be read. Switch to a branch and push it by name.`);
    }
  }
}

function newBranchName(sub, args) {
  const after = (opts, attached) => {
    let name = null;
    args.forEach((a, i) => {
      if (opts.includes(a) && i + 1 < args.length) name = args[i + 1];
      for (const p of attached) if (a.startsWith(p) && a.length > p.length) name = a.slice(p.length);
    });
    return name;
  };
  if (sub === "switch") return after(["-c", "-C", "--create", "--force-create"], ["--create=", "--force-create=", "-c", "-C"]);
  if (sub === "checkout") return after(["-b", "-B"], ["-b", "-B"]);
  if (sub === "worktree" && args[0] === "add") return after(["-b", "-B"], ["-b", "-B"]);
  if (sub === "branch") {
    if (args.some((a) => BRANCH_NONCREATE.has(a.split("=")[0]))) return null;
    const pos = positional(args, new Set()); // "--track" takes no value: git branch --track <name> <start>
    return pos.length ? pos[0] : null;
  }
  return null;
}

function checkGit(words, cfg, cwd) {
  const call = gitCall(words);
  if (!call) return;
  const { sub, args } = call;
  if (call.configs.some((c) => lower(c).startsWith("alias."))) throw new Block("git-blocked", "an inline git alias (-c alias.…) hides the real command. Run the command itself.");
  let folder = cwd;
  for (const d of call.dirs) {
    try { folder = folder !== null ? resolve(d, folder) : null; } catch (e) { if (e instanceof Unsupported) folder = null; else throw e; }
  }
  if (sub === "config") checkConfig(args);
  for (const entry of cfg.git.blocked) {
    const parts = entry.split(/\s+/).filter(Boolean);
    if (parts.length && parts[0] === sub && parts.slice(1).every((p) => flagPresent(p, args))) {
      throw new Block("git-blocked", `'git ${entry}' is blocked: it can destroy work or rewrite shared history. Use a new commit, git revert, or a new branch, and ask a person if it's really needed.`);
    }
  }
  if (sub === "push") checkPush(args, cfg, folder, call.gitdir);
  const prefixes = cfg.git.branch_prefixes;
  const name = newBranchName(sub, args);
  if (prefixes.length && name !== null && !prefixes.some((p) => name.startsWith(p))) {
    throw new Block("branch-name", `branch names start with the kind of change: ${prefixes.join(", ")} (for example ${prefixes[0]}${name}).`);
  }
}

export const notePath = (command, cfg, root) => join(root, cfg.live_state.notes_dir,
  createHash("sha256").update(strip(command), "utf8").digest("hex").slice(0, 16) + ".md");

function noteComplete(path) {
  let text;
  try {
    const data = readFileSync(path);
    if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return false; // a note that starts with a byte-order mark doesn't count
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch { return false; } // silent-ok: an unreadable note counts as incomplete, so the command stays blocked
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return NOTE_FIELDS.every((f) => lines.some((l) => strip(l).startsWith(f) && [...strip(strip(l).slice(f.length))].length >= 3));
}

export function commandDecide(call, cfg, root) {
  if (!SHELL_TOOLS.has(call.tool_name)) return;
  const command = call.tool_input.command;
  if (typeof command !== "string") throw new Block("bad-input", "the shell call had no command, so it blocked it to be safe.");
  let cwd = call.cwd || root;

  const masked = asciiOnly(maskQuotes(command));
  if (cfg.waits.block_name_polling && WAIT_LOOP.test(masked) && BY_NAME.test(masked)) {
    throw new Block("wait-loop", "this loop waits for a process by NAME, and other programs can share the name, so it may never end. Wait on your own command: run it in the foreground with a timeout, or poll a PID or a file it writes, with a deadline.");
  }
  const segments = splitSegments(command);
  const joined = segments.map((seg) => commandWords(seg)[0].join(" "));
  if (cfg.github.block_self_merge && [command, ...joined].some((t) => MERGE_API.test(asciiOnly(t)))) {
    throw new Block("self-merge", "agents open pull requests; a person merges them. Say the PR is ready and stop.");
  }

  for (const seg of segments) {
    const [words, , chdirs] = commandWords(seg); // redirects removed first: 'git >out push --force' is still a push
    let segCwd = cwd;
    for (const d of chdirs) { // env -C dir / sudo -D dir: this command runs there
      try { segCwd = segCwd !== null ? resolve(d, segCwd) : null; } catch (e) { if (e instanceof Unsupported) segCwd = null; else throw e; }
    }
    checkGit(words, cfg, segCwd);
    if (cfg.github.block_self_merge && words.length >= 3 && program(words[0]) === "gh" && words[1] === "pr") {
      if (words[2] === "merge") throw new Block("self-merge", "agents open pull requests; a person merges them. Say the PR is ready and stop.");
      if (words[2] === "review" && words.slice(3).some((w) => w === "--approve" || w === "-a" || w.startsWith("--approve="))) throw new Block("self-merge", "agents don't approve pull requests; a person reviews and approves. Say the PR is ready and stop.");
    }
    if (words.length > 1 && ["cd", "chdir", "set-location", "sl", "pushd"].includes(program(words[0])) && cwd !== null) {
      const target = words.slice(1).find((w) => !w.startsWith("-"));
      if (target) { try { cwd = resolve(target, cwd); } catch (e) { if (e instanceof Unsupported) cwd = null; else throw e; } }
    }
  }
  const patterns = cfg.live_state.patterns;
  if (patterns.some((p) => [command, ...joined].some((text) => new RegExp(p, "i").test(asciiOnly(text))))) {
    const notesRel = cfg.live_state.notes_dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const unknownBlock = (noteName) => new Block("outcome-unknown", `an earlier live change has no outcome yet: ${notesRel}/${noteName}. Check what it actually did, add a line 'Outcome: <what happened, checked where>' to that note, record it with the ledger command (note-outcome --command "<that command>"), then run this.`);
    let current;
    try { current = openLive(root); } catch { throw new Block("ledger", "the ledger can't be trusted (run ledger verify), so no live change is allowed until a person checks it."); }
    if (current) throw unknownBlock(current);
    const path = notePath(command, cfg, root);
    if (!noteComplete(path)) {
      const rel = relative(root, path).replace(/\\/g, "/");
      throw new Block("live-state", `this changes live state, so it needs a state note first. Write ${rel} with four lines: 'What: <what changes>', 'Current value: <the value now>', 'Also read by: <what else reads it>', 'How I'll verify: <the check, and where>'. Then run the same command again.`);
    }
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    try { current = allowLive(root, basename(path), digest); } // the check and the record happen under one lock
    catch { throw new Block("ledger", "the ledger couldn't be written, so this live change couldn't be recorded, and it was blocked. Run the doctor."); }
    if (current) throw unknownBlock(current);
  }
}

export function outcomeOk(note) {
  let lines;
  try { lines = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(note)).replace(/\r\n/g, "\n").split("\n"); } catch { return false; } // silent-ok: an unreadable note has no outcome, so the next live change stays blocked
  return lines.some((line) => {
    const s = strip(line);
    if (!s.startsWith("Outcome:")) return false;
    const value = strip(s.slice("Outcome:".length));
    return [...value].length >= 3 && lower(value) !== "unknown";
  });
}

