// The rules behind guard-files (SPEC section 4). Mirrors python/harness/rules_files.py function for function.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { git as commonGit, isAbs } from "./common.mjs";
import { gitCall, flagPresent } from "./rules-commands.mjs";
import { Block, Unsupported, checkForm, globRegex, literalTop, lower, maskQuotes, matches, norm, normpath, program,
  relativeToRoot, resolve, splitSegments, strip, commandWords } from "./common.mjs";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const REMOVERS = new Set(["rm", "del", "erase", "rd", "rmdir", "remove-item", "ri", "clear-content", "clc", "truncate", "shred", "unlink"]);
const WRITERS = new Set(["tee", "touch", "set-content", "sc", "add-content", "ac", "out-file", "new-item", "ni", "mkdir", "md",
  "rename-item", "ren", "chmod", "chown"]);
const MOVERS = new Set(["mv", "move", "move-item", "mi"]);
const COPIERS = new Set(["cp", "copy", "copy-item", "cpi", "install", "rsync", "ln"]);
const COPY_VALUE_OPTS = { install: ["-m", "-o", "-g", "--mode", "--owner", "--group", "-S", "--suffix"], rsync: ["-e", "--rsh", "--exclude", "--include", "-f", "--filter"] };
// Stage 1g: programs that write names the command line doesn't show (from an archive), into a folder.
const EXTRACTORS = new Set(["tar", "bsdtar", "unzip", "expand-archive", "7z", "7za", "7zr"]);
const DECOMPRESSORS = new Set(["gunzip", "unxz", "bunzip2", "unzstd"]);
const MESSAGE_OPTS = new Set(["-m", "--message", "--title", "--body", "-t", "-b", "--notes"]);
const TEMP_PREFIXES = ["$tmpdir", "${tmpdir}", "$tmp", "$temp", "$env:temp", "$env:tmp", "%temp%", "%tmp%"];
const SPLIT = /[ \t\r\n\f\v"'`=;|&<>(),{}:]+/;
const WILDCARD = /[*?[]/;
const EXCLUDE = ["!", ":!", ":^", ":(exclude)"];

// ---- secret files ----

export const secretCandidates = (text) => [text, ...text.split(SPLIT)].map((w) => w.replace(/^!+/, "")).filter(Boolean);

export function shellSecretCandidates(words) {
  if (words.length && ["git", "gh"].includes(program(words[0]))) {
    const kept = []; let skip = false;
    for (const w of words) {
      if (skip) skip = false;
      else if (MESSAGE_OPTS.has(w) || /^-[A-Za-z]*m$/.test(w)) skip = true; // -m, -am: the next word is the message
      else if (!(w.startsWith("--message=") || w.startsWith("--title=") || w.startsWith("--body=") || /^-[A-Za-z]*m./.test(w))) kept.push(w);
    }
    words = kept;
  }
  const out = [];
  for (const w of words) {
    const variants = new Set([w, w.replace(/`/g, ""), w.replace(/\\/g, "")]);
    if ([...variants].some((v) => EXCLUDE.some((x) => v.startsWith(x)))) continue;
    for (const v of [...variants]) {
      if (!v.includes("{")) continue;
      try { for (const e of expandBraces(v)) variants.add(e); } // cat .{env,x}, .e{nv,}
      catch (e) { if (e instanceof Block) throw new Block("secret-file", `${v} expands to more than ${MAX_EXPANSIONS} names, so it can't check them all. Use literal paths.`); throw e; }
    }
    for (const v of variants) for (const t of [v, ...v.split(SPLIT)]) if (t && !EXCLUDE.some((x) => t.startsWith(x))) out.push(t);
  }
  return out;
}

export function isSecret(word, cfg, root, cwd, shellPattern = false) {
  let forms;
  try {
    checkForm(word);
    forms = [normpath(word)];
    const rel = relativeToRoot(word, root, cwd);
    if (rel) forms.push(rel);
  } catch (e) {
    if (!(e instanceof Unsupported)) throw e;
    forms = [norm(word)];
  }
  const last = forms[0].replace(/\/+$/, "").split("/").pop();
  if (!last || last === "..") return false;
  if (new Set(cfg.allow.map(lower)).has(lower(last))) return false;
  if (cfg.paths.some((p) => forms.some((f) => matches(p, f)))) return true;
  // A shell pattern (shell words, Grep's glob) that could name a secret (.en[v], .e?v, .env.loc*): compared with
  // each secret pattern as the shell would expand it, leaving out mere coincidences of two wildcards (deploy* and
  // *.pem). One starting with * (cat *, grep x *.txt) is left out too: like a search that never names the file,
  // it's the known limit in SPEC section 4, and checking it would block nearly every wildcard.
  if (shellPattern) {
    const rel = forms.length > 1 ? forms[1] : null;
    for (const p of cfg.paths) {
      if (norm(p).replace(/\/+$/, "").includes("/")) { // a folder pattern: a wildcard anywhere in the path counts (secret[s]/x)
        const wild = rel !== null ? rel.split("/").find((x) => WILDCARD.test(x)) : undefined;
        if (wild !== undefined && !wild.startsWith("*") && mayReach(rel, p, false)) return true; // */x, ** : the search limit
      } else if (WILDCARD.test(last) && !last.startsWith("*") && globsMeet(tokens(lower(last), true), tokens(lower(p), false), false)) return true;
    }
  }
  return false;
}

// ---- protected paths ----

function readWord(original, pos) {
  let i = pos;
  while (i < original.length && (original[i] === " " || original[i] === "\t")) i++;
  let out = "", quote = null;
  for (; i < original.length; i++) {
    const c = original[i];
    if (quote) { if (c === quote) quote = null; else out += c; }
    else if (c === "'" || c === '"') quote = c;
    else if (" \t\r\n;&|<>".includes(c)) break;
    else out += c;
  }
  return out;
}

export function redirectTargets(segment) {
  const masked = maskQuotes(segment), targets = [];
  for (let i = 0; i < masked.length; i++) {
    if (masked[i] === ">" && (i === 0 || masked[i - 1] !== ">")) {
      let j = i + 1;
      if (masked[j] === ">") j++;
      if (masked[j] === "|") j++;
      if (masked[j] === "&") { i = j; continue; } // >&2: a file descriptor, not a file
      const t = readWord(segment, j);
      if (t) targets.push(t);
      i = j - 1;
    }
  }
  return targets;
}


function positional(args, valueOpts = new Set()) {
  const out = []; let skip = false;
  for (const a of args) {
    if (skip) skip = false;
    else if (valueOpts.has(a)) skip = true;
    else if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

/** Does this copy take folders whole? cp -r/-R/-a (alone or in a cluster such as -rf), --recursive, --archive; rsync
 * -r/-a (its -R is --relative, read elsewhere), --recursive, --archive; Copy-Item -Recurse (or a prefix of it:
 * PowerShell takes any unambiguous one). */
function recursiveCopy(prog, args) {
  const letters = { cp: "rRa", rsync: "ra" }[prog];
  // A cluster's letters are read in order, as the program reads them: any character counts (rsync -a4, -6r: digits
  // are options too), and a letter that takes a value ends it (the rest is that value: rsync -essh, cp -Ssuffix).
  const takesValue = { cp: "tS", rsync: "efBTM" }[prog] ?? "";
  for (const a of args) {
    const la = lower(a);
    if (letters && (la === "--recursive" || la === "--archive")) return true;
    if (letters && a.length > 1 && a[0] === "-" && a[1] !== "-") {
      for (const c of a.slice(1)) {
        if (letters.includes(c)) return true;
        if (takesValue.includes(c)) break;
      }
    }
    if ((prog === "copy-item" || prog === "cpi") && la.length >= 2 && "-recurse".startsWith(la)) return true;
  }
  return false;
}

export function commandTargets(words) {
  if (!words.length) return [];
  const prog = program(words[0]), args = words.slice(1), out = [];
  if (REMOVERS.has(prog)) out.push(...positional(args).map((a) => [a, "remove"]));
  else if (WRITERS.has(prog)) out.push(...positional(args).map((a) => [a, "write"]));
  else if (MOVERS.has(prog) || COPIERS.has(prog)) {
    const ps = ["copy-item", "cpi", "move-item", "mi"].includes(prog);
    let dest = null; const srcs = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i], la = lower(a);
      if (["-destination", "--target-directory", "-t"].includes(la) && i + 1 < args.length) { dest = args[++i]; continue; }
      if (la.startsWith("--target-directory=")) { dest = a.split("=").slice(1).join("="); continue; }
      if (ps && ["-path", "-literalpath"].includes(la) && i + 1 < args.length) { srcs.push(args[++i]); continue; }
      if ((COPY_VALUE_OPTS[prog] ?? []).includes(a)) { i++; continue; } // install -m 644, rsync -e ssh: the value isn't a file
      if (!a.startsWith("-")) srcs.push(a);
    }
    if (dest === null && srcs.length >= 2) dest = srcs.pop();
    if (MOVERS.has(prog)) out.push(...srcs.map((s) => [s, "remove"]));
    if (dest !== null) {
      // Stage 1g: rsync src/ dest copies src's contents, and cp/mv/ln/install -T make dest the source itself:
      // either way the names that land in dest are the source's, so "." stands for "anything could land here".
      const noTarget = ["cp", "mv", "ln", "install"].includes(prog) && args.some((a) => a === "--no-target-directory" || /^-[A-Za-z]*T[A-Za-z]*$/.test(a));
      // rsync -R and cp --parents keep each source's whole path inside dest: anything could land there too.
      const keepsPath = (prog === "rsync" && args.some((a) => a === "--relative" || /^-[A-Za-z]*R[A-Za-z]*$/.test(a))) || (prog === "cp" && args.includes("--parents"));
      const into = noTarget || keepsPath ? ["."] : srcs.map((x) => (prog === "rsync" && norm(x).endsWith("/") ? x + "." : x));
      // dest is the folder that receives them, whether or not it exists yet
      // Stage 1h: a recursive copy of a folder lands everything in it, so dest/<name> is checked as a folder that could
      // hold a protected path, not as one file.
      out.push([noTarget || keepsPath ? norm(dest).replace(/\/+$/, "") + "/" : dest, (recursiveCopy(prog, args) ? "dest-r:" : "dest:") + into.join("\n")]);
    }
  } else if (EXTRACTORS.has(prog)) out.push(...extractDests(prog, args).map((d) => [d, "remove"]));
  else if (DECOMPRESSORS.has(prog) || ["gzip", "xz", "bzip2", "zstd"].includes(prog)) {
    out.push(...decompressTargets(prog, args));
  } else if (prog === "dd") out.push(...args.filter((a) => a.startsWith("of=")).map((a) => [a.slice(3), "write"]));
  else if (prog === "sed") {
    const inplace = args.some((a) => (/^-[A-Za-z]*i/.test(a) && !a.startsWith("--")) || a === "--in-place" || a.startsWith("--in-place="));
    if (inplace) {
      const hasScript = args.some((a) => ["-e", "-f", "--expression", "--file"].includes(a) || (/^-[A-Za-z]*[ef]./.test(a) && !a.startsWith("--"))
        || a.startsWith("--expression=") || a.startsWith("--file="));
      const pos = positional(args, new Set(["-e", "-f", "--expression", "--file"]));
      out.push(...(hasScript ? pos : pos.slice(1)).map((a) => [a, "write"]));
    }
  } else if (prog === "perl") {
    if (args.some((a) => /^-[A-Za-z]*i/.test(a) && !a.startsWith("--"))) out.push(...positional(args, new Set(["-e", "-E"])).map((a) => [a, "write"]));
  }
  return out;
}

// gzip's own suffixes, from its manual: each one stripped on decompression (case aside), and .tgz/.taz to .tar.
const GZIP_SUFFIXES = [".gz", "-gz", ".z", "-z", "_z"];
const COMPRESSED_SUFFIX = { gzip: ".gz", xz: ".xz", bzip2: ".bz2", zstd: ".zst" };
// gzip's and xz's long options (both read them with getopt_long, so any unambiguous prefix counts: --suff is --suffix).
// bzip2 and zstd match long options whole.
const COMPRESS_LONGS = ["--stdout", "--to-stdout", "--list", "--test", "--decompress", "--uncompress", "--name", "--no-name",
  "--keep", "--recursive", "--suffix", "--force", "--quiet", "--verbose", "--help", "--version", "--fast",
  "--best", "--ascii", "--license", "--rsyncable", "--synchronous", "--no-time", "--threads", "--format",
  "--check", "--memlimit", "--extreme", "--single-stream", "--no-sparse", "--files", "--files0", "--robot",
  "--compress", "--filters", "--block-size", "--memlimit-compress", "--memlimit-decompress"];

/** The long option `name` stands for: itself, or for gzip and xz the one option it's an unambiguous prefix of (an
 * ambiguous or unknown one stops the program, so it's left as it is and matches nothing). */
function longName(prog, name) {
  if (!["gzip", "gunzip", "xz", "unxz"].includes(prog) || COMPRESS_LONGS.includes(name)) return name;
  const hits = COMPRESS_LONGS.filter((n) => n.startsWith(name));
  return hits.length === 1 ? hits[0] : name;
}

/** Every name decompressing `a` could write: gzip tries the -S suffix, then its own list; the others their -S suffix,
 * then the usual ones. All the candidates are checked (fail closed); with none, the name itself is. */
function decompressedNames(prog, a, suffix) {
  const la = lower(a), names = [];
  if (prog === "gzip" || prog === "gunzip") {
    for (const s of [...(suffix ? [suffix] : []), ...GZIP_SUFFIXES]) if (s && a.length > s.length && la.endsWith(lower(s))) names.push(a.slice(0, a.length - s.length));
    if (la.endsWith(".tgz") || la.endsWith(".taz")) names.push(a.slice(0, -4) + ".tar");
  } else {
    if (suffix && a.length > suffix.length && a.endsWith(suffix)) names.push(a.slice(0, a.length - suffix.length));
    if (/\.t[gx]z$/i.test(a)) names.push(a.slice(0, -4) + ".tar");
    const t = a.replace(/\.(gz|z|xz|bz2|zst|lz|lzma)$/i, "");
    if (t !== a) names.push(t);
  }
  const unique = [...new Set(names)];
  return unique.length ? unique : [a];
}

// A refspec side against a ref: what its one * matched ("" with no *), or null. git's * can span a /.
function refspecMatch(pattern, s) {
  if (!pattern.includes("*")) return pattern === s ? "" : null;
  const k = pattern.indexOf("*"), pre = pattern.slice(0, k), post = pattern.slice(k + 1);
  return s.length >= pre.length + post.length && s.startsWith(pre) && s.endsWith(post) ? s.slice(pre.length, s.length - post.length) : null;
}

/** Whether git checkout <name> would guess a branch from a remote one, decided as git decides it (stage 1h-iii-b): a
 * configured remote's fetch rule maps refs/heads/<name> to a remote-tracking ref that exists. A ref under refs/remotes/
 * that no fetch rule maps doesn't count. A negative rule (^...) doesn't stop the guess (git 2.49 still guesses), so
 * it's skipped. The rules are read with the command's own -c settings (git config -l, which succeeds with none).
 * null: git can't say. */
export function remoteTrackingExists(folder, cfg, name) {
  const listing = commonGit(folder, ...cfg, "config", "-l", "-z");
  if (listing === null) return null;
  const rules = new Map();
  for (const entry of listing.split("\0")) {
    const nl = entry.indexOf("\n"), key = nl < 0 ? entry : entry.slice(0, nl), value = nl < 0 ? "" : entry.slice(nl + 1);
    const m = /^remote\.([\s\S]+)\.fetch$/.exec(key); // git lowercases the section and the key, not the remote's name
    if (m) rules.set(m[1], [...(rules.get(m[1]) ?? []), value]);
  }
  const src = "refs/heads/" + name;
  for (const [remote, specs] of rules) {
    if (remote.startsWith("/")) continue; // git ignores a remote whose name starts with / (Codex review of 1h-iii-b, checked with git 2.49)
    for (const s of specs) {
      if (s.startsWith("^")) continue;
      const t = s.startsWith("+") ? s.slice(1) : s, c = t.indexOf(":");
      if (c < 0) continue;
      const a = t.slice(0, c), b = t.slice(c + 1), mid = refspecMatch(a, src);
      if (mid === null) continue; // no colon (no destination at all) was skipped above, as git skips it
      if (!b) break; // an empty destination (refs/heads/x:) is the first match, and it maps to nothing: no guess (git 2.49)
      // Only the remote's first matching rule counts: git checks its ref and doesn't try later ones (checked with git 2.49).
      // git resolves the destination as any name (remotes/origin/x is refs/remotes/origin/x), so rev-parse, not show-ref.
      if (commonGit(folder, "rev-parse", "--verify", "-q", "--end-of-options", a.includes("*") ? b.replace("*", () => mid) : b) !== null) return true;
      break;
    }
  }
  return false;
}

const DEC_FAMILY = { gzip: "gzip", gunzip: "gzip", xz: "xz", unxz: "xz", bzip2: "bzip2", bunzip2: "bzip2", zstd: "zstd", unzstd: "zstd" };
// The short options that take a value (the rest of the word, or the next word), per family; zstd's -T, -B and -M take
// a number attached to them (-T4, -B64K) and the group goes on after it.
const DEC_VALUE_SHORTS = { gzip: "S", xz: "STMFC", bzip2: "", zstd: "oD" };
const DEC_LONG_FLAGS = { "--stdout": "c", "--to-stdout": "c", "--list": "l", "--test": "t", "--decompress": "d",
  "--uncompress": "d", "--compress": "z", "--name": "N", "--no-name": "n", "--keep": "k", "--recursive": "r" };
// The long options that take a value, per family (zstd's --check is a flag; xz's takes a value).
const DEC_LONG_VALUES = { gzip: ["--suffix"], bzip2: [], zstd: ["--output", "--output-dir-flat", "--output-dir-mirror"],
  xz: ["--suffix", "--format", "--check", "--threads", "--memlimit", "--memlimit-compress", "--memlimit-decompress", "--filters", "--block-size"] };

/** What a compressor or decompressor writes and removes, with its options read in order as its program reads them
 * (stage 1h). Each family's value options take the rest of the word or the next one (-Spacked is a suffix, not -c;
 * zstd -Ddict is a dictionary); the last -S wins. The mode is ordered for xz, bzip2 and zstd (the last of -d, -z, -t,
 * -l wins); gzip's -t and -l stay on. -c writes to the output (for zstd, the later of -c and -o wins). Decompressing
 * x.gz writes x (gzip's own suffixes: .gz, -gz, .z, -z, _z; x.tgz writes x.tar); compressing x writes x.gz. Either way
 * the input is removed, unless -k/--keep (zstd keeps it unless --rm, the later of the two winning). -N takes the name
 * from the file's header, so anything could land in its folder; a later -n turns that off. -r walks a folder. A list
 * of file names (xz --files, --files0, zstd --filelist) blocks: it can't see the names. */
function decompressTargets(prog, args) {
  const fam = DEC_FAMILY[prog] ?? "gzip";
  const zstd = fam === "zstd", ordered = ["xz", "bzip2", "zstd"].includes(fam);
  if (fam === "bzip2") { // bzip2 reads all its short options, then all its long ones, each pass stopping at -- (stage 1h-iii-b)
    const cut = args.includes("--") ? args.indexOf("--") : args.length, head = args.slice(0, cut), tail = args.slice(cut);
    const isLong = (a) => a.startsWith("--"), isShort = (a) => a.startsWith("-") && a.length > 1 && !isLong(a);
    args = [...head.filter(isShort), ...head.filter(isLong), ...head.filter((a) => !isShort(a) && !isLong(a)), ...tail];
  }
  let mode = DECOMPRESSORS.has(prog) ? "d" : "z";
  const sticky = new Set(); // gzip's -t and -l, and every family's -c but zstd's
  let stdout = false, restoreName = false, rm = false;
  const flags = new Set(), suffixes = [], files = [], outs = [], dirs = [];
  const on = (ch) => {
    flags.add(ch);
    if ("dztl".includes(ch)) {
      if (ordered) mode = ch;
      else if (ch === "d") mode = "d";
      else if (ch === "t" || ch === "l") sticky.add(ch);
    } else if (ch === "c") { if (zstd) stdout = true; else sticky.add("c"); }
    else if (ch === "N" || ch === "n") restoreName = ch === "N";
    else if (ch === "k") rm = false;
  };
  const noList = () => new Block("protected", `${prog} reads its file names from a list here, so it can't tell which files it writes. Name the files.`);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { files.push(...args.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("="), name = longName(prog, eq >= 0 ? a.slice(0, eq) : a);
      let val = eq >= 0 ? a.slice(eq + 1) : "";
      if (["--files", "--files0", "--filelist"].includes(name)) throw noList();
      if (DEC_LONG_VALUES[fam].includes(name)) {
        if (eq < 0 && i + 1 < args.length) val = args[++i];
        if (name === "--suffix") suffixes.push(val);
        else if (name === "--output" && zstd) { stdout = val === "-"; outs.splice(0, outs.length, ...(stdout ? [] : [val])); } // --output=- is its output, as -c is; the last one wins (stage 1h-iii-b)
        else if ((name === "--output-dir-flat" || name === "--output-dir-mirror") && zstd) { dirs.push(val); stdout = false; }
      } else if (name === "--rm") rm = true;
      else if (Object.prototype.hasOwnProperty.call(DEC_LONG_FLAGS, name)) on(DEC_LONG_FLAGS[name]);
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      let j = 1;
      while (j < a.length) {
        const ch = a[j];
        if (DEC_VALUE_SHORTS[fam].includes(ch)) {
          let val = a.slice(j + 1);
          if (!val && i + 1 < args.length) val = args[++i];
          if (ch === "S") suffixes.push(val);
          else if (ch === "o") { stdout = val === "-"; outs.splice(0, outs.length, ...(stdout ? [] : [val])); } // -o - is its output, as -c is; zstd writes only the last -o (stage 1h-iii-b)
          break;
        }
        if (zstd && "TBM".includes(ch)) { // a number attached, maybe with a size suffix: the group goes on after it
          j += 1 + /^[0-9]*(?:[KMG](?:i?B)?)?/.exec(a.slice(j + 1))[0].length;
          continue;
        }
        on(ch);
        j++;
      }
      continue;
    }
    files.push(a);
  }
  if (mode === "t" || mode === "l" || sticky.size || stdout) return []; // a test, a listing, or to its output: no file written, and the input stays
  const removesInput = zstd ? rm : !flags.has("k");
  const suffix = suffixes.length ? suffixes.at(-1) : null; // the last -S wins
  const out = [];
  for (const a of files) {
    const n = norm(a);
    if (a === "-") continue; // its input and output: no file
    if (flags.has("r")) out.push([a, "remove"]); // a folder walked: anything in it can be replaced; a file operand is still read as one
    if (removesInput) out.push([a, "write"]);
    if (outs.length || dirs.length) continue; // zstd's -o names the one output, and --output-dir-* the folder they go into
    if (mode !== "d") out.push([a + (suffix || COMPRESSED_SUFFIX[prog] || COMPRESSED_SUFFIX[fam] || ".gz"), "write"]); // an empty -S counts as none, as in Python
    else if (restoreName) out.push([n.includes("/") ? n.slice(0, n.lastIndexOf("/")) : ".", "remove"]);
    else out.push(...decompressedNames(prog, a, suffix).map((t) => [t, "write"]));
  }
  return [...out, ...outs.map((o) => [o, "write"]), ...dirs.map((d) => [d, "remove"])];
}

/** The folders an extraction writes into ("." when it doesn't say), or [] when the command only lists or tests. */
function extractDests(prog, args) {
  const valuesAfter = (names) => args.slice(0, -1).flatMap((a, i) => (names.includes(a) ? [args[i + 1]] : []));
  if (prog === "tar" || prog === "bsdtar") {
    const first = args[0] ?? "";
    const old = /^[A-Za-z]+$/.test(first); // tar xf x.tar: the first word is the options
    if (!((old && first.includes("x")) || args.some((a) => a === "--extract" || a === "--get" || /^-[A-Za-z]*x[A-Za-z]*$/.test(a)))) return [];
    if (args.some((a) => a === "--to-stdout" || /^-[A-Za-z]*O[A-Za-z]*$/.test(a)) || (old && first.includes("O"))) return [];
    if ((old && first.includes("P")) || args.some((a) => a === "--absolute-names" || /^-[A-Za-z]*P[A-Za-z]*$/.test(a))) {
      throw new Block("protected", "this tar keeps absolute and ../ names (-P), so it can write anywhere. Extract without -P.");
    }
    if ((old && first.includes("C")) || args.some((a) => /^-[A-Za-z]+C[A-Za-z]*$/.test(a))) {
      throw new Block("protected", "this tar's -C is inside a group of options, so it can't tell where it extracts. Give -C <folder> on its own.");
    }
    const dests = [...valuesAfter(["-C", "--directory"]), ...args.filter((a) => a.startsWith("--directory=")).map((a) => a.split("=").slice(1).join("=")),
      ...args.filter((a) => a.startsWith("-C") && a.length > 2).map((a) => a.slice(2))];
    return dests.length ? dests : ["."];
  }
  if (prog === "unzip") {
    if (args.some((a) => /^-[A-Za-z]*[ltpczZv][A-Za-z]*$/.test(a))) return [];
    if (args.some((a) => /^-[A-Za-z]*:[A-Za-z]*$/.test(a))) throw new Block("protected", "this unzip keeps ../ names (-:), so it can write anywhere. Extract without -:.");
    const dests = [...valuesAfter(["-d"]), ...args.filter((a) => a.startsWith("-d") && a.length > 2).map((a) => a.slice(2))];
    return dests.length ? dests : ["."];
  }
  if (prog === "expand-archive") {
    const dests = [], pos = [];
    for (let i = 0; i < args.length; i++) {
      const la = lower(args[i]);
      if (la === "-destinationpath" && i + 1 < args.length) { dests.push(args[++i]); continue; }
      if ((la === "-path" || la === "-literalpath") && i + 1 < args.length) { pos.push(args[++i]); continue; }
      if (!args[i].startsWith("-")) pos.push(args[i]);
    }
    return dests.length ? dests : pos.length > 1 ? [pos[1]] : ["."];
  }
  const pos = positional(args); // 7z x / 7z e
  if (!pos.length || !["x", "e"].includes(lower(pos[0]))) return [];
  const dests = args.filter((a) => a.startsWith("-o") && a.length > 2).map((a) => a.slice(2));
  return dests.length ? dests : ["."];
}

// Stage 1g: git commands that write files into the working tree. Moving to another commit (switch, checkout <branch>,
// merge, pull, rebase, cherry-pick, revert) is a known limit (SPEC section 4); these name or carry the files they write.
const GIT_TREE_SUBS = new Set(["restore", "checkout", "rm", "mv", "reset", "stash", "apply", "am", "checkout-index", "read-tree", "clone", "worktree"]);
const CLONE_VALUE_OPTS = new Set(["-b", "--branch", "-o", "--origin", "--depth", "--reference", "--reference-if-able", "-c", "--config", "-u",
  "--upload-pack", "--template", "--separate-git-dir", "-j", "--jobs", "--filter", "--shallow-since",
  "--shallow-exclude", "--server-option", "--bundle-uri", "--ref-format"]);
const PATCH_SHORT_VALUE = "BDdFgiopVYrxz"; // the short options that take a value (the rest of the word, or the next word)
const PATCH_LONG = { "--prefix": "B", "--ifdef": "D", "--directory": "d", "--fuzz": "F", "--get": "g", "--input": "i",
  "--output": "o", "--strip": "p", "--reject-file": "r", "--version-control": "V", "--basename-prefix": "Y",
  "--suffix": "z", "--debug": "x", "--quoting-style": "", "--reject-format": "", "--read-only": "" };
const PATCH_LONG_FLAGS = ["--backup", "--backup-if-mismatch", "--no-backup-if-mismatch", "--batch", "--binary", "--context",
  "--dry-run", "--ed", "--remove-empty-files", "--force", "--help", "--ignore-whitespace", "--merge",
  "--normal", "--forward", "--posix", "--quiet", "--silent", "--reverse", "--set-time", "--set-utc",
  "--unified", "--verbose", "--version", "--follow-symlinks"];

/** patch's options, read in order as GNU getopt reads them (stage 1h): a short option that takes a value takes the
 * rest of its word or the next word (so in `-r --dry-run` the --dry-run is -r's value), a long option may be any
 * unambiguous prefix and takes `=value` or the next word, and `--` ends the options. Returns each value option's
 * values in order (keyed by its short letter), dry_run, p (the strip level, null when not given) and pos. */
export function patchOptions(args) {
  const o = { dry_run: false, pos: [], b: false };
  for (const k of "BDdFgioprVYxz") o[k] = [];
  const longs = [...Object.keys(PATCH_LONG), ...PATCH_LONG_FLAGS];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { o.pos.push(...args.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("="), name = eq >= 0 ? a.slice(0, eq) : a;
      let val = eq >= 0 ? a.slice(eq + 1) : "";
      const exact = longs.filter((n) => n === name), hits = exact.length ? exact : longs.filter((n) => n.startsWith(name));
      const full = hits.length === 1 ? hits[0] : null; // an ambiguous or unknown one: patch stops, writing nothing
      if (full !== null && Object.prototype.hasOwnProperty.call(PATCH_LONG, full)) {
        if (eq < 0 && i + 1 < args.length) val = args[++i];
        if (PATCH_LONG[full]) o[PATCH_LONG[full]].push(val);
      } else if (full === "--dry-run") o.dry_run = true;
      else if (full === "--backup") o.b = true;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (a[j] === "b") o.b = true;
        if (PATCH_SHORT_VALUE.includes(a[j])) {
          let val = a.slice(j + 1);
          if (!val && i + 1 < args.length) val = args[++i];
          o[a[j]].push(val);
          break;
        }
      }
      continue;
    }
    o.pos.push(a);
  }
  // GNU patch's compatibility form: with -b, three operands mean -b SUFFIX ORIGFILE PATCHFILE (-z SUFFIX).
  if (o.b && o.pos.length === 3) o.z.push(o.pos.shift());
  const strip = o.p.filter((v) => /^[0-9]+$/.test(v));
  o.p = strip.length ? Number(strip.at(-1)) : null;
  return o;
}

const VERSION_CONTROL = ["none", "off", "simple", "never", "existing", "nil", "numbered", "t"];

/** patch's -V value as patch reads it: an exact word, or a unique abbreviation of one. null (no -V), or a value that's
 * ambiguous or unknown (patch refuses it), leaves numbered backups possible. */
function versionControl(v) {
  if (v === null || VERSION_CONTROL.includes(v)) return v;
  const hits = v ? VERSION_CONTROL.filter((w) => w.startsWith(v)) : [];
  return hits.length === 1 ? hits[0] : null;
}

/** The N patch's next numbered backup of path gets, as a decimal string: the highest <name>.~N~ in its folder plus 1
 * ("1" when there's none, or no folder yet). Names compare exactly, but case-insensitively on Windows. BigInt, so a
 * huge N reads as Python reads it. A folder that exists but can't be listed blocks (stage 1h-iii-c). */
function nextNumbered(path) {
  const k = path.lastIndexOf("/"), folder = path.slice(0, k), name = path.slice(k + 1);
  let entries;
  try { entries = readdirSync(folder || "/"); }
  catch (e) {
    if (e?.code === "ENOENT") return "1";
    throw new Block("protected", `it couldn't list ${folder} to work out the name of patch's numbered backup there, so it can't check it. Use -V simple, or -B with a prefix.`);
  }
  const fold = process.platform === "win32" ? (s) => s.toLowerCase() : (s) => s;
  const pre = fold(name) + ".~";
  let max = 0n;
  for (const e of entries) {
    const f = fold(e);
    if (!f.startsWith(pre) || !f.endsWith("~") || f.length < pre.length + 2) continue;
    const digits = f.slice(pre.length, -1);
    if (/^[1-9][0-9]*$/.test(digits) && BigInt(digits) > max) max = BigInt(digits); // patch's scanner skips a number starting with 0 (~010~)
  }
  return String(max + 1n);
}

function join2(folder, p) {
  const n = norm(p);
  return isAbs(n) ? n : norm(folder).replace(/\/+$/, "") + "/" + n;
}

/** A git pathspec as a remove-kind target (it can name a folder). Its * also matches /, so a wildcard is checked as
 * the folder before it. :(exclude) and :! drop names; other magic (:/, :(top)) can reach the whole tree. */
function pathspecTarget(p, folder, top) {
  if (p.startsWith(":!") || p.startsWith(":^")) return null;
  if (p.startsWith(":(")) { // :(glob,top)src/*.py: the long form; exclude drops names, top starts at the top
    const end = p.indexOf(")");
    const attrs = end > 0 ? p.slice(2, end).split(",").map((a) => strip(a).split(":")[0]) : ["?"];
    if (attrs.includes("exclude")) return null;
    if (attrs.some((a) => !["top", "glob", "literal", "attr"].includes(a))) return [top(), "remove"]; // icase, or one it doesn't know
    if (attrs.includes("top")) folder = top();
    p = p.slice(end + 1);
  } else if (p.startsWith(":/")) { folder = top(); p = p.slice(2); } // :/src: from the top
  else if (p.startsWith(":")) return [top(), "remove"];
  const n = norm(p) || ".", m = WILDCARD.exec(n);
  if (m) {
    const head = n.slice(0, m.index);
    return [join2(folder, head.includes("/") ? head.slice(0, head.lastIndexOf("/")) : "."), "remove"];
  }
  return [join2(folder, n), "remove"];
}

/** [the words before --, the pathspecs after it], with option values skipped; --pathspec-from-file blocks. */
function gitPathspecs(args, valueOpts) {
  const before = []; let after = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (after !== null) after.push(a);
    else if (a === "--") after = [];
    else if (a.startsWith("--pathspec-from-file")) throw new Block("protected", "--pathspec-from-file names the files somewhere it can't read, so it can't check them. Name the paths.");
    else if (valueOpts.has(a)) i++;
    else if (!a.startsWith("-")) before.push(a);
  }
  return [before, after ?? []];
}

/** The file names a patch writes (---, +++, diff --git, rename/copy to), with stripN leading folders removed; for
 * stripN null (patch with no -p), every trailing part of each name, since patch may use any of them. */
export function patchNames(path, stripN) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)); }
  catch { throw new Block("protected", "it couldn't read the patch as UTF-8 text, so it can't tell which files it writes."); }
  const raw = [], plain = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("--- ") || line.startsWith("+++ ")) raw.push(line.slice(4).split("\t")[0].replace(/ +$/, ""));
    else if (line.startsWith("diff --git ")) {
      const rest = line.slice(11), h = Math.floor((rest.length - 1) / 2);
      if (rest.length % 2 === 1 && rest[h] === " " && rest.slice(0, 2) === "a/" && rest.slice(h + 1, h + 3) === "b/" && rest.slice(2, h) === rest.slice(h + 3)) raw.push(rest.slice(0, h));
      else if (!rest.startsWith('"')) continue; // a rename: its "rename to" line names it
      else raw.push(rest);
    } else if (line.startsWith("rename to ") || line.startsWith("rename from ") || line.startsWith("copy to ")) plain.push(line.split(" ").slice(2).join(" "));
  }
  if ([...raw, ...plain].some((n) => n.startsWith('"'))) throw new Block("protected", "the patch has a quoted file name, so it can't tell which file it writes.");
  const names = [...plain]; // rename and copy lines name the file without a/ or b/
  for (const n of raw) {
    if (n === "/dev/null") continue;
    const parts = n.split("/").filter(Boolean);
    if (stripN === null) for (let k = 0; k < parts.length; k++) names.push(parts.slice(k).join("/"));
    else if (parts.length > stripN) names.push(parts.slice(stripN).join("/"));
  }
  if (!names.length) throw new Block("protected", "it found no file names in the patch, so it can't tell which files it writes.");
  return names;
}

function stripLevel(args, dflt) {
  for (let i = 0; i < args.length; i++) {
    const m = /^(?:-p([0-9]+)|--strip=([0-9]+))$/.exec(args[i]);
    if (m) return Number(m[1] ?? m[2]);
    if ((args[i] === "-p" || args[i] === "--strip") && i + 1 < args.length && /^[0-9]+$/.test(args[i + 1])) return Number(args[i + 1]);
  }
  return dflt;
}

/** [the words without input redirects (< file, <file, 0< file, << heredoc, <<< string), whether there was one].
 * Output redirects are removed earlier (stripRedirects); input ones stay in the words, so they're taken out here. */
function withoutInput(words) {
  const out = []; let had = false, skip = false;
  for (const w of words) {
    if (skip) { skip = false; continue; }
    const m = /^(\d*)(<{1,3})([\s\S]*)$/.exec(w);
    if (m && !w.startsWith("<(")) { had = true; skip = m[3] === ""; continue; }
    out.push(w);
  }
  return [out, had];
}

/** [target, kind] pairs for git commands that write the working tree, and for patch: the files they name or carry. */
export function treeTargets(words, cwd) {
  if (!words.length) return [];
  words = withoutInput(words)[0];
  if (!words.length) return [];
  const prog = program(words[0]);
  const valuesAfter = (args, names) => args.slice(0, -1).flatMap((a, i) => (names.includes(a) ? [args[i + 1]] : []));
  const valuesEq = (args, name) => args.filter((a) => a.startsWith(name + "=")).map((a) => a.split("=").slice(1).join("="));
  const noFolder = () => new Block("protected", "the folder this command runs in couldn't be worked out (after a cd), so it can't check what it writes. Use full paths.");
  if (prog === "patch") {
    if (cwd === null || cwd === undefined) throw noFolder();
    const o = patchOptions(words.slice(1));
    if (o.dry_run) return []; // prints what it would do; writes nothing
    let base = cwd, written;
    try {
      // every -d in turn, each from the folder the one before reached; every other name is read from the last
      for (const d of o.d) base = resolve(d, base);
      if (o.o.length) written = o.o.filter((x) => x !== "-"); // -o -: to its output; rejects follow the output's name
      else if (o.pos.length) written = [o.pos[0]]; // patch <file> [<patch>]: it writes the file it's given
      else {
        const inputs = [...o.i, ...o.pos.slice(1)];
        if (!inputs.length) throw new Block("protected", "patch reads the patch from its input here, so it can't tell which files it writes. Use patch -i <file>, or git apply <file>.");
        written = inputs.flatMap((i) => patchNames(resolve(i, base), o.p));
      }
    } catch (e) {
      if (e instanceof Unsupported) throw new Block("protected", "it couldn't resolve a path patch reads or writes, so it can't tell which files it writes. Use a literal path.");
      throw e;
    }
    // Stage 1h: the reject file (-r, else <file>.rej) and the backup (-B prefix, -Y basename prefix, -z simple
    // suffix, else .orig; GNU patch backs up on a mismatch even without -b) are writes too.
    // Stage 1h-iii-c: a numbered backup is <name>.~N~, the highest N already in its folder plus 1, and that one name
    // is checked. It's possible unless -B, -Y or -z (--suffix) names the backup, or the last -V (a unique abbreviation counts, as
    // patch reads it) is simple, never, none or off; with no -V, the VERSION_CONTROL setting, which the guard can't
    // see, can ask for one. Known limit: an earlier part of the same command line that adds numbered backups changes N
    // after the guard has read the folder (that part's own writes are checked).
    const numbered = !(o.B.length || o.Y.length || o.z.length) && !["never", "simple", "none", "off"].includes(versionControl(o.V.length ? o.V.at(-1) : null));
    const extra = o.r.filter((x) => x !== "-");
    for (const f of written) {
      const nf = norm(f);
      if (!o.r.length) extra.push(nf + ".rej");
      extra.push(nf + (o.z.length ? o.z.at(-1) : ".orig"));
      if (numbered) extra.push(`${nf}.~${nextNumbered(join2(base, nf))}~`);
      if (o.B.length || o.Y.length) {
        // as GNU patch builds it: the -B prefix, the file's folder, the -Y prefix, its name, the -z suffix
        const k = nf.lastIndexOf("/"); // the folder keeps its slash, a leading / included
        const named = (o.B.length ? o.B.at(-1) : "") + nf.slice(0, k + 1) + (o.Y.length ? o.Y.at(-1) : "") + nf.slice(k + 1);
        extra.push(named, named + (o.z.length ? o.z.at(-1) : ".orig")); // with and without a suffix: both checked
      }
    }
    return [...written, ...extra].map((x) => [join2(base, x), "write"]);
  }

  const call = gitCall(words);
  if (call === null || !GIT_TREE_SUBS.has(call.sub)) return [];
  const { sub, args } = call;
  if (call.gitdir) throw new Block("protected", `git ${sub} with --git-dir or --work-tree writes into a working tree it can't check. Run it from inside the project without them.`);
  if (cwd === null || cwd === undefined) throw noFolder();
  let folder = cwd;
  try { for (const d of call.dirs) folder = resolve(d, folder); }
  catch (e) {
    if (e instanceof Unsupported) throw new Block("protected", "it couldn't resolve git's -C folder, so it can't check what this writes. Use a literal path.");
    throw e;
  }
  const top = () => {
    // The way up from this folder (--show-cdup), not git's absolute path: on Windows git may print a long name
    // where the project's path uses a short one (RUNNER~1), and the two wouldn't compare as the same folder.
    const up = commonGit(folder, "rev-parse", "--show-cdup");
    if (up === null) throw new Block("protected", `it couldn't find the git working tree git ${sub} writes, so it can't check what it changes.`);
    return resolve(up || ".", folder);
  };
  const specs = (paths) => {
    const out = paths.map((p) => pathspecTarget(p, folder, top)).filter(Boolean);
    return paths.length && !out.length ? [[top(), "remove"]] : out; // only exclusions: git applies them to everything, so everything else is written
  };

  if (sub === "restore") {
    const [before, after] = gitPathspecs(args, new Set(["-s", "--source"]));
    if ((flagPresent("--staged", args) || flagPresent("-S", args)) && !(flagPresent("--worktree", args) || flagPresent("-W", args))) return []; // the index only
    return specs([...before, ...after]);
  }
  if (sub === "checkout") {
    const [before, after] = gitPathspecs(args, new Set(["-b", "-B", "--orphan", "--conflict"]));
    if (args.includes("--")) return specs(after);
    if (before.length >= 2) { // checkout <tree-ish> <path>..., or checkout <path> <path>... when the first isn't a commit
      const firstIsTree = commonGit(folder, "rev-parse", "--verify", "-q", before[0] + "^{tree}") !== null;
      return specs(firstIsTree ? before.slice(1) : before);
    }
    if (before.length === 1) {
      // Stage 1h: one word is a path unless git resolves it as a commit (a branch, tag or hash: moving to another
      // commit, the known limit) or as a remote branch it would make a local one from (checkout <name> DWIM). A word
      // starting with : is pathspec magic. So a deleted tracked file (git checkout CLAUDE.md) is a path.
      const p = before[0];
      if (p.startsWith(":") || p === "." || WILDCARD.test(p)) return specs([p]); // pathspec magic, ".", or a wildcard (git never guesses a branch for one): a path
      if (commonGit(folder, "rev-parse", "--verify", "-q", p + "^{commit}") !== null) return []; // p never starts with -
      // git guesses a branch from a remote one only when guessing is on: the later of --guess and --no-guess, else
      // checkout.guess (a -c on the command line, else git's setting; default true). With it off, the word is a path.
      // git takes an unambiguous abbreviation of a long option: --no-g is --no-guess, --gu is --guess
      const said = args.filter((a) => (a.startsWith("--no-g") && "--no-guess".startsWith(a)) || (a.startsWith("--g") && "--guess".startsWith(a)))
        .map((a) => (a.startsWith("--no-g") ? "--no-guess" : "--guess"));
      // git reads checkout.guess itself, with the command's own -c settings in order (overrides, include.path, 00 and
      // 0x0 as false). Unset means on; a value git can't read stops the checkout, so nothing is written.
      const cfg = call.configs.flatMap((kv) => ["-c", kv]);
      const setting = commonGit(folder, ...cfg, "config", "--type=bool", "--get", "checkout.guess");
      if (said.length ? said.at(-1) === "--guess" : setting !== "false") {
        const remote = remoteTrackingExists(folder, cfg, p);
        if (remote === null) throw new Block("protected", `it couldn't ask git whether ${p} is a branch or a path, so it can't check what git checkout writes. Use git switch for a branch, or git restore for a file.`);
        if (remote) return [];
      }
      return specs([p]);
    }
    return [];
  }
  if (sub === "rm") {
    if (flagPresent("--cached", args)) return [];
    const [before, after] = gitPathspecs(args, new Set());
    return specs([...before, ...after]);
  }
  if (sub === "mv") {
    const [before, after] = gitPathspecs(args, new Set());
    const names = [...before, ...after];
    if (names.length < 2) return [];
    return [...names.slice(0, -1).map((x) => [join2(folder, x), "remove"]), [join2(folder, names.at(-1)), "dest:" + names.slice(0, -1).join("\n")]];
  }
  if (sub === "reset") return ["--hard", "--merge", "--keep"].some((f) => flagPresent(f, args)) ? [[top(), "remove"]] : [];
  if (sub === "read-tree") return flagPresent("-u", args) ? [[top(), "remove"]] : [];
  if (sub === "checkout-index") {
    // --prefix=<p> is put in front of each name as text: --prefix=.claude/ writes .claude/<name>
    const prefixes = args.flatMap((a, i) => (a === "--prefix" ? [i + 1 < args.length ? args[i + 1] : ""] : a.startsWith("--prefix=") ? [a.split("=").slice(1).join("=")] : []));
    const pre = prefixes.length ? prefixes.at(-1) : "";
    if (flagPresent("-a", args) || flagPresent("--all", args) || flagPresent("--stdin", args)) {
      if (!pre) return [[top(), "remove"]];
      const np = norm(pre);
      return [[join2(folder, np.includes("/") ? np.slice(0, np.lastIndexOf("/")) : "."), "remove"]];
    }
    const names = positional(args, new Set(["--prefix", "--stage"]));
    return pre ? names.map((x) => [join2(folder, pre + x), "remove"]) : specs(names);
  }
  if (sub === "clone") {
    const pos = positional(args, CLONE_VALUE_OPTS);
    // the folder it fills, whatever the repository holds: checked as a folder that could hold a protected path
    if (pos.length >= 2) return [[join2(folder, pos[1]), "remove"]];
    if (pos.length) { // no folder given: git makes one named after the repository
      const last = norm(pos[0]).replace(/\/+$/, "").split("/").at(-1).split(":").at(-1);
      return [[join2(folder, last.replace(/\.git$/, "") || "."), "remove"]];
    }
    return [];
  }
  if (sub === "worktree") {
    const pos = positional(args, new Set(["-b", "-B", "--reason"]));
    return pos.length >= 2 && pos[0] === "add" ? [[join2(folder, pos[1]), "remove"]] : [];
  }
  if (sub === "stash") {
    const pos = positional(args);
    const action = pos.length ? pos[0] : "push";
    const ref = action === "branch" ? (pos.length > 2 ? pos[2] : null) : (pos.length > 1 ? pos[1] : null);
    if (!["pop", "apply", "branch"].includes(action)) return []; // push, save, list, show, drop, clear: back to HEAD, or nothing written
    const t = top();
    const names = commonGit(t, "stash", "show", "-z", "--name-only", "--include-untracked", ref ?? "stash@{0}");
    if (names === null) throw new Block("protected", `it couldn't list the files in the stash git stash ${action} writes, so it can't check them.`);
    return names.split("\0").filter(Boolean).map((n) => [t.replace(/\/+$/, "") + "/" + n, "write"]);
  }
  // apply and am: the files the patches name, from the top of the working tree
  if (sub === "apply" && ((flagPresent("--cached", args) && !flagPresent("--index", args))
    || (["--check", "--stat", "--numstat", "--summary"].some((f) => flagPresent(f, args)) && !flagPresent("--apply", args)))) return [];
  if (sub === "am") {
    if (args.some((a) => a === "--abort" || a === "--quit" || a.startsWith("--show-current-patch"))) return [];
    if (args.some((a) => ["--continue", "--skip", "--resolved", "-r"].includes(a))) {
      throw new Block("protected", "git am --continue or --skip applies stored patches it can't read, so it can't check what they write. Ask a person.");
    }
  }
  const files = positional(args);
  if (!files.length || files.includes("-")) throw new Block("protected", `git ${sub} reads the patch from its input here, so it can't tell which files it writes. Give the patch file.`);
  const t = top();
  const dirs = valuesEq(args, "--directory");
  const base = dirs.length ? join2(t, dirs.at(-1)) : t;
  const out = [];
  for (const f of files) {
    let p;
    try { p = resolve(f, folder); }
    catch (e) {
      if (e instanceof Unsupported) throw new Block("protected", "it couldn't resolve the patch's path, so it can't tell which files it writes. Use a literal path.");
      throw e;
    }
    if (isDir(p)) throw new Block("protected", `git ${sub} reads a folder of patches here, so it can't tell which files they write. Give each patch file.`);
    out.push(...patchNames(p, stripLevel(args, 1)).map((n) => [base.replace(/\/+$/, "") + "/" + n, "write"]));
  }
  return out;
}

function isAncestorOfRoot(absolute, root) {
  const a = lower(absolute).replace(/\/+$/, "");
  const r = lower(normpath(norm(root))).replace(/\/+$/, "");
  return r === a || r.startsWith(a + "/") || a === "" || a === "/" || (/^[a-z]:$/.test(a) && r.startsWith(a));
}

const protectedReps = (patterns) => patterns.map((p) => lower(literalTop(p))).filter(Boolean);
const isDir = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } }; // silent-ok: a path that can't be read is taken as a file name, not a folder
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } }; // silent-ok: a path that can't be read isn't a file; the caller decides what that means
const blocked = (what) => new Block("protected", `${what} is protected: agents may read it but not change it. If it needs to change, describe the change for a person to make.`);

export const MAX_EXPANSIONS = 256;

/** A sequence expression as bash expands it ({1..10}, {01..10} zero-padded, {10..1..3}, {a..e}), or null when
 * `body` isn't one. More than MAX_EXPANSIONS items is a Block. */
function braceRange(body) {
  let m = /^([+-]?[0-9]+)\.\.([+-]?[0-9]+)(?:\.\.([+-]?[0-9]+))?$/.exec(body);
  if (m) {
    // BigInt, as Python's integers: past 2^53 a Number can't step by one (Codex 1f round 3: it looped forever).
    const big = (g) => BigInt(g.replace(/^\+/, ""));
    const a = big(m[1]), b = big(m[2]);
    const absBig = (x) => (x < 0n ? -x : x);
    const step = absBig(big(m[3] ?? "1")) || 1n;
    if (absBig(b - a) / step + 1n > BigInt(MAX_EXPANSIONS)) throw new Block("protected", `{${body}} expands to more than ${MAX_EXPANSIONS} names, so it can't check them all. Use literal paths.`);
    const pad = [m[1], m[2]].some((g) => /^[+-]?0[0-9]+$/.test(g));
    const width = pad ? Math.max(m[1].length, m[2].length) : 0;
    const out = [];
    for (let n = a; a <= b ? n <= b : n >= b; n += a <= b ? step : -step) {
      out.push(pad ? (n < 0n ? "-" : "") + absBig(n).toString().padStart(width - (n < 0n ? 1 : 0), "0") : n.toString());
    }
    return out;
  }
  m = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.([+-]?[0-9]+))?$/.exec(body);
  if (m) {
    const a = m[1].charCodeAt(0), b = m[2].charCodeAt(0);
    const step = Math.abs(parseInt(m[3] ?? "1", 10)) || 1;
    const out = [];
    for (let c = a; a <= b ? c <= b : c >= b; c += a <= b ? step : -step) out.push(String.fromCharCode(c));
    return out;
  }
  return null;
}

/** What a shell's brace expansion could make of `word`: {a,b} gives each alternative, and a sequence ({1..9},
 * {a..e}) each item; a brace with neither stays literal. More than MAX_EXPANSIONS results is a Block: it can't
 * check them all. */
export function expandBraces(word) {
  const out = [];
  const find = (w, start) => {
    for (let i = start; i < w.length; i++) {
      if (w[i] === "\\") { i++; continue; }
      if (w[i] === "{" && !(i > 0 && w[i - 1] === "$")) {
        let depth = 0, last = i + 1; const parts = [];
        for (let j = i; j < w.length; j++) {
          const c = w[j];
          if (c === "\\") { j++; continue; }
          if (c === "{") depth++;
          else if (c === "}") { depth--; if (depth === 0) { parts.push(w.slice(last, j)); return [i, j, parts]; } }
          else if (c === "," && depth === 1) { parts.push(w.slice(last, j)); last = j + 1; }
        }
        return null; // unbalanced: the shell leaves it as it is
      }
    }
    return null;
  };
  const go = (w, start) => {
    if (out.length > MAX_EXPANSIONS) return;
    for (;;) {
      const hit = find(w, start);
      if (!hit) { out.push(w); return; }
      const [i, j, parts] = hit;
      if (parts.length > 1) { for (const p of parts) go(w.slice(0, i) + p + w.slice(j + 1), i); return; }
      const seq = braceRange(parts[0]);
      if (seq !== null) { for (const p of seq) go(w.slice(0, i) + p + w.slice(j + 1), i + p.length); return; }
      start = i + 1; // {x} alone isn't an expansion
    }
  };
  go(word, 0);
  if (out.length > MAX_EXPANSIONS) throw new Block("protected", `${word} expands to more than ${MAX_EXPANSIONS} names, so it can't check them all. Use literal paths.`);
  return out;
}

/** A path segment as tokens, one per character position: ["lit", c], ["any"] for ?, ["star"] for *, and, when
 * `shell`, ["set", negated, items] for a [set] (items: [lo, hi] code point ranges). A set it can't read (a POSIX
 * class like [[:punct:]], a collating element, a reversed range) is ["any"]: one character, any. Without `shell` (a
 * protected or secret pattern, as matches() reads it) only * and ? are special. Characters are code points. */
export function tokens(seg, shell) {
  const out = [], cs = Array.from(seg);
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i];
    if (c === "*") { if (!out.length || out[out.length - 1][0] !== "star") out.push(["star"]); }
    else if (c === "?") out.push(["any"]);
    else if (c === "[" && shell) {
      let j = i + 1;
      const neg = j < cs.length && "!^".includes(cs[j]);
      if (neg) j++;
      let k = j < cs.length && cs[j] === "]" ? j + 1 : j; // a ] first is part of the set
      let unreadable = false;
      while (k < cs.length && cs[k] !== "]") {
        if (cs[k] === "[" && k + 1 < cs.length && ":.=".includes(cs[k + 1])) { // [:punct:], [.a.], [=a=]: up to its own close
          const close = cs.slice(k + 2).join("").indexOf(cs[k + 1] + "]");
          if (close < 0) break;
          unreadable = true; k = k + 2 + Array.from(cs.slice(k + 2).join("").slice(0, close)).length + 2;
          continue;
        }
        k++;
      }
      if (k >= cs.length) out.push(["lit", c]); // no closing ]: a literal [
      else {
        const body = cs.slice(j, k), items = [];
        let ok = !unreadable && !body.includes("["), m = 0;
        while (ok && m < body.length) {
          if (m + 2 < body.length && body[m + 1] === "-") {
            const lo = body[m].codePointAt(0), hi = body[m + 2].codePointAt(0);
            if (lo > hi) ok = false;
            items.push([lo, hi]); m += 3;
          } else { const v = body[m].codePointAt(0); items.push([v, v]); m += 1; }
        }
        out.push(ok ? ["set", neg, items] : ["any"]);
        i = k;
      }
    } else out.push(["lit", c]);
  }
  return out;
}

/** Can one character match both single-character tokens? */
function tokenCharsMeet(a, b) {
  if (a[0] === "any" || b[0] === "any") return true;
  if (a[0] === "lit" && b[0] === "lit") return a[1] === b[1];
  if (a[0] === "lit") [a, b] = [b, a];
  if (b[0] === "lit") { // a is a set
    const cp = b[1].codePointAt(0);
    const inside = a[2].some(([lo, hi]) => lo <= cp && cp <= hi);
    return inside !== a[1];
  }
  return true; // two sets: can't tell cheaply, so yes
}

/** Is there a name both token lists match? Exact for literals, ? and *; sets as above. With coincidence=false, a
 * name only counts if it doesn't need both a's * to stand for b's fixed characters and b's * to stand for a's
 * (deploy* and *.pem meet in deploy.pem only that way; .e* and .env, or .env.loc* and .env.*, don't need it).
 *
 * Worked out as a table, not by recursion, so a long word (a heredoc holding a script, stage 1h) can't run out of
 * stack. Past GLOB_CELLS cells it answers yes, the fail-closed reading, rather than spend the time. */
export const GLOB_CELLS = 1_000_000;
export function globsMeet(ta, tb, coincidence = true) {
  const n = ta.length, m = tb.length;
  if ((n + 1) * (m + 1) > GLOB_CELLS) return true;
  // dp[f][i][j]: can ta[i:] and tb[j:] still meet, with f's two bits saying whether a's * has taken one of b's fixed
  // characters (2) and b's * one of a's (1). Steps only ever set bits, so tables with more bits are filled first.
  const dp = [0, 1, 2, 3].map(() => Array.from({ length: n + 1 }, () => new Array(m + 1).fill(false)));
  for (const f of [3, 2, 1, 0]) {
    const aTookB = !!(f & 2), bTookA = !!(f & 1), d = dp[f];
    for (let i = n; i >= 0; i--) {
      for (let j = m; j >= 0; j--) {
        let r;
        if (i === n && j === m) r = coincidence || !(aTookB && bTookA);
        else if (i < n && ta[i][0] === "star") r = d[i + 1][j] || (j < m && dp[f | (tb[j][0] === "lit" ? 2 : 0)][i][j + 1]);
        else if (j < m && tb[j][0] === "star") r = d[i][j + 1] || (i < n && dp[f | (ta[i][0] === "lit" || ta[i][0] === "set" ? 1 : 0)][i + 1][j]);
        else if (i === n || j === m) r = false;
        else r = tokenCharsMeet(ta[i], tb[j]) && d[i + 1][j + 1];
        d[i][j] = r;
      }
    }
  }
  return dp[0][0][0];
}

// A segment holding ** (alone or not) can stand for any number of folders.
const segments = (path) => lower(norm(path)).split("/").filter(Boolean).map((s) => (s.includes("**") ? "**" : s));

/** Can one path segment match both a (from the command, read as the shell reads it) and b (from a protected or
 * secret pattern, read as matches() reads it: * and ? only)? Exact, except that a set it can't read counts as any
 * one character. */
export function segmentMayMatch(a, b, coincidence = true) {
  return globsMeet(tokens(a, true), tokens(b, false), coincidence);
}

/** Could the wildcard `target` (relative to the project root) name a path the protected `pattern` matches, or a
 * folder above one? Compared segment by segment, so a wildcard inside a protected folder counts (tools/harness/*,
 * tools/*\/guard_files.py). A pattern without / is compared at the project root only (the known limit in SPEC
 * section 4). */
export function mayReach(target, pattern, coincidence = true) {
  const t = segments(target), p = segments(pattern);
  if (!t.length || !p.length) return false;
  const n = t.length, m = p.length;
  if ((n + 1) * (m + 1) > GLOB_CELLS) return true; // fail closed, as globsMeet does
  // A table, as in globsMeet, so a word with thousands of / can't run out of stack.
  const d = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(false));
  for (let i = n; i >= 0; i--) {
    for (let j = m; j >= 0; j--) {
      let r;
      if (i === n) r = true; // the target is that path, or a folder above it
      else if (j === m) r = t[i] === "**" && d[i + 1][m]; // every segment left is **: one step at a time, not a copy per row
      else if (t[i] === "**" || p[j] === "**") r = d[i + 1][j] || d[i][j + 1];
      else r = d[i + 1][j + 1] && segmentMayMatch(t[i], p[j], coincidence);
      d[i][j] = r;
    }
  }
  return d[0][0];
}

export function checkProtected(target, kind, cwd, root, patterns) {
  const t = strip(target);
  if (!t || ["/dev/null", "nul", "$null", "/dev/stdout", "/dev/stderr"].includes(lower(t)) || TEMP_PREFIXES.some((p) => lower(t).startsWith(p))) return;
  if (t.includes("{")) { // brace expansion: check every name it could make (tools/{harness,x}/*, CLAUDE.{md,txt})
    const alternatives = expandBraces(t);
    if (!(alternatives.length === 1 && alternatives[0] === t)) {
      for (const a of alternatives) checkProtected(a, kind, cwd, root, patterns);
      return;
    }
  }
  if (cwd === null && !(norm(t).startsWith("/") || /^[A-Za-z]:\//.test(norm(t)))) {
    throw new Block("protected", "the folder this command runs in couldn't be worked out (after a cd), so it can't check what it writes. Use full paths.");
  }
  const base = cwd || root;

  const n = norm(t);
  const w = WILDCARD.exec(n);
  if (w) {
    if (n.slice(w.index).split("/").includes("..")) { // b*/../.claude: where it lands depends on what the wildcard expands to
      throw new Block("protected", `${t} has .. after a wildcard, so it can't tell where it writes. Use a literal path.`);
    }
    const lit = n.slice(0, w.index);
    const head = lit.includes("/") ? lit.slice(0, lit.lastIndexOf("/")) : "";
    let relHead;
    try { relHead = head === "" && n.startsWith("/") ? relativeToRoot("/", root, base) : relativeToRoot(head || ".", root, base); }
    catch (e) { if (e instanceof Unsupported) throw new Block("protected", "it couldn't resolve where this wildcard writes. Use a literal path."); throw e; }
    if (relHead === null) {
      const headAbs = head || !n.startsWith("/") ? resolve(head || ".", base) : "/";
      const tailOut = head ? n.slice(head.length + 1) : n.replace(/^\/+/, "");
      if (isAncestorOfRoot(headAbs, root)) {
        // Does the wildcard reach the project? Match its parts against the path from headAbs down to the root.
        const rootParts = normpath(norm(root)).slice(headAbs.replace(/\/+$/, "").length).split("/").filter(Boolean);
        const tailParts = tailOut.split("/").filter(Boolean);
        if (tailParts.includes("**")) { // ** can match any number of folders, including none: block if the parts before it fit
          const before = tailParts.slice(0, tailParts.indexOf("**"));
          if ([...Array(Math.min(before.length, rootParts.length)).keys()].every((j) => segmentMayMatch(lower(before[j]), lower(rootParts[j])))) throw blocked(t + " (** above the project can reach it)");
          return;
        }
        const k = Math.min(rootParts.length, tailParts.length);
        if ([...Array(k).keys()].every((j) => segmentMayMatch(lower(tailParts[j]), lower(rootParts[j])))) {
          if (tailParts.length <= rootParts.length) throw blocked(t + " (it matches the project folder)");
          checkProtected(normpath(norm(root)).replace(/\/+$/, "") + "/" + tailParts.slice(rootParts.length).join("/"), kind, cwd, root, patterns);
        }
      }
      return;
    }
    const tail = head ? n.slice(head.length + 1) : n;
    const full = (relHead ? relHead + "/" : "") + tail;
    if (patterns.some((p) => mayReach(full, p))) throw blocked(t);
    return;
  }

  let rel;
  try { rel = relativeToRoot(t, root, base); }
  catch (e) { if (e instanceof Unsupported) throw new Block("protected", `it couldn't resolve the path ${JSON.stringify(t)} (a variable, ~, or a network path), so it blocked the write. Use a literal path.`); throw e; }
  if (rel === null) {
    if (kind === "remove" && isAncestorOfRoot(resolve(t, base), root)) throw blocked("the project folder (inside what this removes)"); // rm -rf ..
    return;
  }
  if (kind.startsWith("dest:") || kind.startsWith("dest-r:")) {
    if (rel !== "" && patterns.some((p) => matches(p, rel))) throw blocked(rel); // the destination itself is protected
    const recursive = kind.startsWith("dest-r:");
    const sources = kind.slice(kind.indexOf(":") + 1).split("\n").filter(Boolean);
    const destAbs = resolve(t, base);
    // Does this source bring a whole folder? It's a folder on disk, or the copy is recursive and the source can't be
    // read here (gone, a wildcard, a form the guard can't resolve): then it could be one.
    const aFolder = (s) => {
      let src;
      try { src = resolve(s, base); } catch (e) { if (e instanceof Unsupported) return recursive; throw e; }
      return isDir(src) || (recursive && !isFile(src));
    };
    const last = n.replace(/\/+$/, "").split("/").pop();
    const intoFolder = n.endsWith("/") || last === "." || last === ".." || rel === "" || isDir(destAbs) || sources.length > 1;
    if (intoFolder && sources.length) {
      for (const s of sources) {
        const name = norm(s).replace(/\/+$/, "").split("/").pop();
        if (name === "" || name === "." || name === "..") checkProtected(destAbs, "remove", cwd, root, patterns);
        else checkProtected(destAbs.replace(/\/+$/, "") + "/" + name, aFolder(s) ? "remove" : "write", cwd, root, patterns);
      }
      return;
    }
    kind = sources.some(aFolder) ? "remove" : "write";
  }
  if (rel !== "" && patterns.some((p) => matches(p, rel))) throw blocked(rel);
  if (kind === "remove") {
    const lrel = lower(rel);
    if (lrel === "" || protectedReps(patterns).some((r) => r === lrel || r.startsWith(lrel + "/"))) throw blocked(rel || "the project folder");
  }
}

// [segment, its command words, the folder it runs in, the wrapper words dropped], following cd / Set-Location / pushd
// between segments and a wrapper's own change of folder (env -C, sudo -D) within one.
function* segmentsWithCwd(command, cwd) {
  for (const seg of splitSegments(command)) {
    const [rawWords, rawDropped, chdirs] = commandWords(seg);
    // Brace expansion happens before the command runs, so the words are what it makes: cp {README.md,CLAUDE.md}
    // is cp README.md CLAUDE.md, and the second is the destination.
    const words = rawWords.flatMap((w) => expandBraces(w)), dropped = rawDropped.flatMap((w) => expandBraces(w));
    let segCwd = cwd;
    for (const d of chdirs) {
      try { segCwd = segCwd !== null ? resolve(d, segCwd) : null; } catch (e) { if (e instanceof Unsupported) segCwd = null; else throw e; }
    }
    // A wrapper's change of folder (env -C) moves only the command: the shell opens redirect targets before it runs.
    yield [seg, words, segCwd, dropped, cwd];
    if (words.length && ["cd", "chdir", "set-location", "sl", "pushd"].includes(program(words[0])) && cwd !== null) {
      const p = positional(words.slice(1), new Set(["-Path", "-LiteralPath"]));
      const args = p.length ? p : words.slice(1).filter((x) => !x.startsWith("-"));
      if (args.length) {
        try { cwd = resolve(args[0], cwd); } catch (e) { if (e instanceof Unsupported) cwd = null; else throw e; }
      }
    }
  }
}

export function fileDecide(call, cfg, root) {
  const tool = call.tool_name, inp = call.tool_input;
  const cwd = call.cwd || root;
  const secrets = cfg.secrets, patterns = cfg.protected.paths;

  const secret = new Block("secret-file", "secret files are never read or named by agents. Use .env.example for variable names, and ask a person if you need a value.");
  for (const key of ["file_path", "notebook_path", "path", "pattern", "glob", "command"]) {
    const text = inp[key];
    if (typeof text !== "string") continue;
    if (key === "command" && SHELL_TOOLS.has(tool)) {
      for (const [seg, words, segCwd, dropped, shellCwd] of segmentsWithCwd(text, cwd)) { // each segment from where it runs
        // The command's words, plus what parsing set aside: wrapper arguments (xargs -a .env) and redirect targets
        // (opened by the shell, from the shell's folder).
        if ([...shellSecretCandidates(words), ...shellSecretCandidates(dropped)].some((w) => isSecret(w, secrets, root, segCwd || root, true))) throw secret;
        if (shellSecretCandidates(redirectTargets(seg)).some((w) => isSecret(w, secrets, root, shellCwd || root, true))) throw secret;
      }
    } else if (secretCandidates(text).some((w) => isSecret(w, secrets, root, cwd, tool === "Grep" && key === "glob"))) throw secret; // Grep reads what its glob matches; a Glob listing only shows names
  }
  if (EDIT_TOOLS.has(tool)) {
    const target = inp.file_path || inp.notebook_path;
    if (typeof target === "string") checkProtected(target, "write", cwd, root, patterns);
  }
  if (SHELL_TOOLS.has(tool) && typeof inp.command === "string") {
    for (const [seg, words, segCwd, , shellCwd] of segmentsWithCwd(inp.command, cwd)) { // (the wrapper words can't write files)
      for (const t of redirectTargets(seg)) checkProtected(t, "write", shellCwd, root, patterns); // the shell opens these, before any wrapper chdir
      for (const [t, kind] of [...commandTargets(words), ...treeTargets(words, segCwd)]) checkProtected(t, kind, segCwd, root, patterns);
    }
  }
}
