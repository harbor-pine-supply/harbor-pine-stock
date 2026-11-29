// The text session-start prints (SPEC section 7). Mirrors python/harness/rules_session.py.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { git, lower } from "./common.mjs";

const INSTRUCTION = "Before changing anything, tell the user in five lines: the goal, what's done, what's next, "
  + "the first step you'll take, and anything you're unsure about.";
const NOTE_NAME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-.+\.md$/;
export const byCodePoint = (a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")); // UTF-8 byte order = code point order, as Python sorts

export function latestHandoff(root, folder) {
  const path = join(root, folder);
  if (!existsSync(path) || !statSync(path).isDirectory()) return null;
  const notes = readdirSync(path).filter((f) => NOTE_NAME.test(f) && statSync(join(path, f)).isFile());
  if (!notes.length) return null;
  const newest = notes.map((f) => f.slice(0, 10)).sort().pop();
  const candidates = notes.filter((f) => f.slice(0, 10) === newest).sort(byCodePoint);
  if (candidates.length === 1) return candidates[0];
  const rank = new Map(); let commit = 0; // 0 = the newest commit that touched the folder; not seen = not committed yet
  // core.quotePath=false: names come back as written, not quoted, so a note named in Unicode is still found.
  for (const line of (git(root, "-c", "core.quotePath=false", "log", "--relative", "--format=%x00", "--name-only", "--", folder) ?? "").split("\n")) {
    if (line.startsWith("\0")) commit++;
    else if (line.trim() && !rank.has(line.trim())) rank.set(line.trim(), commit);
  }
  const r = (f) => rank.get(`${folder}/${f}`) ?? -1;
  return candidates.reduce((best, f) => (r(f) < r(best) || (r(f) === r(best) && byCodePoint(f, best) > 0) ? f : best));
}

export function sessionText(root, cfg) {
  const def = cfg.project.default_branch;
  const folder = cfg.handoff.dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const limit = cfg.handoff.max_chars;
  const lines = [];
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  if (branch === null) lines.push("Current branch: unknown (not a git repository, or git isn't available)");
  else {
    lines.push(`Current branch: ${branch}`);
    if (lower(branch) === lower(def)) lines.push(`WARNING: you're on ${def}. Never commit to ${def}: create a branch before changing anything.`);
  }
  const note = latestHandoff(root, folder);
  if (note === null) lines.push("", `No handoff notes in ${folder}/ yet. Start from the plan in docs/plans/.`);
  else {
    let text = new TextDecoder().decode(readFileSync(join(root, folder, note))).replace(/\r\n/g, "\n").trim();
    const chars = [...text]; // by code point, as Python counts
    if (chars.length > limit) text = chars.slice(0, limit).join("").trimEnd() + "\n[...cut; read the full file]";
    lines.push("", `Latest handoff note: ${folder}/${note}`, "----", text, "----");
  }
  lines.push("", INSTRUCTION);
  return lines.join("\n");
}
