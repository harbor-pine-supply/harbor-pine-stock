// setup-branch-rules (SPEC section 17): the rules GitHub enforces on every pull request into the default branch.
// A dry run by default; --apply changes GitHub through the gh CLI, then reads it back to check. It only tightens:
// a setting already stricter on GitHub stays, and the plan says so. python/harness/rules_branch_rules.py is the same.
import { spawnSync } from "node:child_process";
import { splitWords } from "./common.mjs";
import { append, canonical } from "./ledger.mjs";

const NAME = "harness: protect the default branch";
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}(?![\s\S])/;
const SECURITY = [["secret_scanning", "secret scanning"], ["secret_scanning_push_protection", "push protection"]];
const WRITABLE = ["name", "target", "enforcement", "conditions", "bypass_actors", "rules"];
const FIELDS = [["name", "name"], ["target", "target"], ["enforcement", "enforcement"],
  ["conditions", "the branches it covers"], ["bypass_actors", "who can bypass it"]];
const STRICT_TRUE = new Set(["dismiss_stale_reviews_on_push", "require_code_owner_review", "require_last_push_approval",
  "required_review_thread_resolution", "strict_required_status_checks_policy"]);
const NOT_SHOWN = "GitHub doesn't show it for this repo (a private repo needs GitHub Secret Protection, and only admins, "
  + "organization owners and security managers see these settings) -> the kit's guards and .gitignore still apply";
const LOOK = "look at it in the repo's settings";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const get = (o, k) => (isObj(o) && has(o, k) ? o[k] : undefined);
const isInt = (v) => Number.isSafeInteger(v); // as Python: a whole number below 2^53 in size (7.0 reads as 7 in both)
const isId = (v) => isInt(v) && v > 0;

class Stop extends Error {}
class Unsafe extends Error {}

// GitHub's answer with each number checked: Node can't tell 7.0 from 7, or keep 2^53 + 1, so both runtimes refuse those.
function norm(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") { if (!isInt(v)) throw new Unsafe(); return v === 0 ? 0 : v; }
  if (Array.isArray(v)) return v.map(norm);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]));
}

function wanted(cfg) {
  const gh = cfg.github;
  const rules = [{ type: "deletion" }, { type: "non_fast_forward" },
    { type: "pull_request", parameters: {
      required_approving_review_count: gh.approvals, dismiss_stale_reviews_on_push: true,
      require_code_owner_review: cfg.project.owners.length > 0, require_last_push_approval: false,
      required_review_thread_resolution: true } }];
  if (gh.required_checks.length) rules.push({ type: "required_status_checks", parameters: {
    strict_required_status_checks_policy: false, required_status_checks: gh.required_checks.map((c) => ({ context: c })) } });
  return { name: NAME, target: "branch", enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } }, bypass_actors: [], rules };
}

// conditions.ref_name.<key>, where a missing or null level counts as empty.
function names(rs, key, strict = false) {
  const cond = get(rs, "conditions");
  const ref = isObj(cond) ? get(cond, "ref_name") : undefined;
  const value = isObj(ref) ? get(ref, key) : undefined;
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return strict ? [null] : [];
  return value;
}

const rulesOf = (rs) => (Array.isArray(get(rs, "rules")) ? rs.rules : []);
const paramsOf = (r) => (isObj(get(r, "parameters")) ? r.parameters : {});

// A ruleset the kit can merge exactly: rules are objects with a type, one of each type, known parameters well formed.
function checkRuleset(rs, what) {
  if (!isObj(rs) || (has(rs, "rules") && !Array.isArray(rs.rules))) throw new Stop(`${what}: GitHub's answer wasn't a ruleset -> check that gh works: gh auth status`);
  const cond = get(rs, "conditions");
  const ref = cond !== undefined && cond !== null ? (isObj(cond) ? get(cond, "ref_name") : undefined) : undefined;
  if ((cond !== undefined && cond !== null && !isObj(cond)) || (ref !== undefined && ref !== null && !isObj(ref))
    || !["include", "exclude"].every((k) => names(rs, k, true).every((x) => typeof x === "string"))) {
    throw new Stop(`${what}: the ruleset's branch conditions aren't lists of names -> ${LOOK}`);
  }
  if (has(rs, "bypass_actors") && !Array.isArray(rs.bypass_actors)) throw new Stop(`${what}: the ruleset's bypass list isn't a list -> ${LOOK}`);
  const seen = new Set();
  for (const r of rulesOf(rs)) {
    if (!isObj(r) || typeof r.type !== "string" || !r.type) throw new Stop(`${what}: the ruleset has a rule without a type -> ${LOOK}`);
    if (seen.has(r.type)) throw new Stop(`${what}: the ruleset has two ${r.type} rules -> ${LOOK}`);
    seen.add(r.type);
    if (has(r, "parameters") && !isObj(r.parameters)) throw new Stop(`${what}: the ${r.type} rule's parameters aren't an object -> ${LOOK}`);
    const p = paramsOf(r);
    const checks = has(p, "required_status_checks") ? p.required_status_checks : [];
    if (!Array.isArray(checks) || !checks.every((c) => isObj(c) && typeof c.context === "string")) throw new Stop(`${what}: a required check has no name -> ${LOOK}`);
    const n = has(p, "required_approving_review_count") ? p.required_approving_review_count : 0;
    if (!isInt(n)) throw new Stop(`${what}: the required approvals aren't a number -> ${LOOK}`);
  }
}

function checkRepo(info, what) {
  if (!isObj(info) || typeof info.default_branch !== "string") throw new Stop(`${what}: GitHub's answer had no default branch -> check that gh works: gh auth status`);
}

// Our parameters over GitHub's, never loosening: a stricter value already there stays, and is named in kept.
function tighten(t, base, ours, kept) {
  const out = { ...base };
  for (const [k, v] of Object.entries(ours)) {
    if (STRICT_TRUE.has(k) && get(base, k) === true && v === false) {
      kept.push(`${t}.${k}: true (harness.toml would make it false)`);
      out[k] = true;
    } else if (k === "required_approving_review_count" && isInt(get(base, k)) && base[k] > v) {
      kept.push(`${t}.${k}: ${base[k]} (harness.toml says ${v})`);
      out[k] = base[k];
    } else if (k === "required_status_checks") {
      const have = [...(has(base, k) ? base[k] : [])];
      const namesHave = new Set(have.map((c) => c.context));
      const ourNames = new Set(v.map((w) => w.context));
      const extra = have.map((c) => c.context).filter((c) => !ourNames.has(c));
      if (extra.length) kept.push(`${t}.${k}: also ${extra.join(", ")} (not in harness.toml)`);
      out[k] = [...have, ...v.filter((c) => !namesHave.has(c.context))];
    } else out[k] = v;
  }
  return out;
}

// The existing ruleset, tightened to the wanted one: other rules kept, our rules' parameters over theirs (never
// loosening), the default branch added to the branches it covers, no exclusions, no bypass, enforcement active.
function merge(existing, want) {
  const kept = [];
  const byType = new Map(want.rules.map((r) => [r.type, r]));
  const rules = [];
  for (const r of rulesOf(existing)) {
    const w = byType.get(r.type);
    if (w === undefined) rules.push(r);
    else if (has(w, "parameters")) rules.push({ ...r, parameters: tighten(r.type, paramsOf(r), w.parameters, kept) });
    else rules.push(r);
  }
  const have = new Set(rulesOf(existing).map((r) => r.type));
  for (const r of want.rules) if (!have.has(r.type)) rules.push(r);
  const include = [...names(existing, "include")];
  if (!include.includes("~DEFAULT_BRANCH") && !include.includes("~ALL")) include.push("~DEFAULT_BRANCH");
  const merged = {};
  for (const k of WRITABLE) if (has(existing, k)) merged[k] = existing[k];
  Object.assign(merged, { name: NAME, target: "branch", enforcement: "active",
    conditions: { ref_name: { include, exclude: [] } }, bypass_actors: [], rules });
  return [merged, kept];
}

const canon = (v) => canonical(v === undefined ? null : v);
const show = (v) => (v === undefined || v === null ? "(not set)" : canonical(v));

// [the parts that change, one line each with the old and new value]
function changes(existing, merged) {
  const parts = [], details = [];
  for (const [k, label] of FIELDS) {
    if (canon(get(existing, k)) !== canon(merged[k])) {
      parts.push(label);
      details.push(`        ${label}: ${show(get(existing, k))} -> ${show(merged[k])}`);
    }
  }
  const old = new Map(rulesOf(existing).map((r) => [r.type, r]));
  for (const r of merged.rules) {
    const t = r.type;
    if (!old.has(t)) {
      parts.push(`+ ${t}`);
      details.push(`        + ${t}` + (has(r, "parameters") ? `: ${canonical(r.parameters)}` : ""));
    } else if (canon(old.get(t)) !== canon(r)) {
      parts.push(`${t} settings`);
      const before = paramsOf(old.get(t)), after = paramsOf(r);
      for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
        if (canon(get(before, k)) !== canon(get(after, k))) details.push(`        ${t}.${k}: ${show(get(before, k))} -> ${show(get(after, k))}`);
      }
    }
  }
  return [parts, details];
}

// What GitHub's stored ruleset lacks of what was sent (it may add parameters of its own), or null.
function readbackDiffers(got, sent) {
  for (const [k, label] of FIELDS) if (canon(get(got, k)) !== canon(sent[k])) return label;
  const stored = new Map(rulesOf(got).map((r) => [r.type, r]));
  for (const r of sent.rules) {
    const g = stored.get(r.type);
    if (g === undefined) return `${r.type} is missing`;
    for (const [k, v] of Object.entries(paramsOf(r))) {
      if (!has(paramsOf(g), k)) return `${r.type}.${k} is missing`;
      if (canon(paramsOf(g)[k]) !== canon(v)) return `${r.type}.${k} differs`;
    }
  }
  return null;
}

function summary(cfg) {
  const n = cfg.github.approvals;
  const checks = cfg.github.required_checks.join(", ") || "none";
  return `no deletion, no force push, a pull request with ${n} approval${n !== 1 ? "s" : ""}`
    + `${cfg.project.owners.length ? ", code-owner review" : ""}, required checks: ${checks}, no bypass`;
}

function ghCall(cfg, root, args, what, body) {
  const words = [...splitWords(cfg.github.gh), ...args];
  const r = spawnSync(words[0], words.slice(1), { cwd: root, timeout: 60000, maxBuffer: 64 * 1024 * 1024,
    input: body !== undefined ? Buffer.from(JSON.stringify(body), "utf-8") : undefined });
  if (r.error?.code === "ENOENT") throw new Stop(`can't start the GitHub CLI (${cfg.github.gh}) -> install it from https://cli.github.com, or set [github] gh`);
  if (r.error?.code === "ETIMEDOUT") throw new Stop(`${what}: the GitHub CLI didn't answer within 60 s -> check your connection, then run again`);
  if (r.error) throw new Stop(`can't start the GitHub CLI (${cfg.github.gh}): ${r.error.code ?? "error"} -> check [github] gh`);
  const out = r.stdout.toString("utf-8");
  if (r.status !== 0) {
    const err = r.stderr.toString("utf-8").split(/\r\n|\r|\n/).map((l) => l.trim()).find((l) => l) ?? `exit ${r.status}`;
    let fix = "check that gh works: gh auth status";
    if (err.includes("HTTP 401") || err.includes("auth login")) fix = "run gh auth login";
    else if (err.includes("HTTP 403") || err.includes("HTTP 404")) fix = "it needs admin rights on the repo, and the repo must exist";
    else if (err.includes("HTTP 422")) fix = "GitHub refused the change: look at the repo's settings (some need a paid plan)";
    throw new Stop(`${what}: ${err} -> ${fix}`);
  }
  return out;
}

function ghJson(cfg, root, args, what, body) {
  return parseJson(ghCall(cfg, root, args, what, body), what);
}

function parseJson(out, what) {
  let value;
  try { value = JSON.parse(out); } catch { throw new Stop(`${what}: GitHub's answer wasn't JSON -> check that gh works: gh auth status`); }
  try { return norm(value); } catch { throw new Stop(`${what}: GitHub's answer has a number that isn't a whole number below 2^53 -> report it; nothing more was changed`); }
}

// [key, label, status or null when GitHub doesn't show it] for each security setting.
function securityPlan(info) {
  const sa = get(info, "security_and_analysis");
  return SECURITY.map(([key, label]) => {
    const v = isObj(sa) ? get(sa, key) : undefined;
    return [key, label, isObj(v) && typeof v.status === "string" ? v.status : null];
  });
}

const DEPENDENCY_REVIEW = "dependency-review";

/** dependency-review needs the repo's dependency graph: without it the check fails on every pull request ("not
 * supported on this repository", found on the practice repo in stage 2b). So when it's required, the graph must
 * answer (its SBOM) before any rule is set. The doctor stays offline, so this check lives here (stage 1h). */
function dependencyGraph(cfg, root, repo) {
  try {
    ghCall(cfg, root, ["api", `repos/${repo}/dependency-graph/sbom`], "reading the dependency graph");
  } catch (s) {
    if (!(s instanceof Stop)) throw s;
    throw new Stop(`${DEPENDENCY_REVIEW} is a required check, but GitHub can't read this repo's dependency graph (${s.message}), so that `
      + "check would fail on every pull request -> turn on the dependency graph in the repo's settings "
      + "(Advanced Security), then run again; or take dependency-review out of [github] required_checks");
  }
  return `same    dependency graph: on (${DEPENDENCY_REVIEW} can run)`;
}

export function cmdBranchRules(root, cfg, argv) {
  let apply = false, repo = null;
  const rest = [...argv];
  while (rest.length) {
    const a = rest.shift();
    if (a === "--apply") apply = true;
    else if (a === "--repo" && rest.length) repo = rest.shift();
    else return [false, ["FAIL: usage: setup_branch_rules [--apply] [--repo OWNER/NAME]"]];
  }
  const lines = [];
  try {
    if (repo === null) repo = ghCall(cfg, root, ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], "finding the repo").trim();
    if (!REPO.test(repo)) throw new Stop(`"${repo}" isn't a GitHub repo name (OWNER/NAME) -> pass --repo OWNER/NAME`);
    const info = ghJson(cfg, root, ["api", `repos/${repo}`], "reading the repo");
    checkRepo(info, "reading the repo");
    const branch = info.default_branch;
    lines.push(`branch rules: ${repo} (GitHub's default branch: ${branch})`);
    if (branch !== cfg.project.default_branch) throw new Stop(`GitHub's default branch is ${branch}, but harness.toml says ${cfg.project.default_branch}: `
      + "the hooks would protect one branch and GitHub another -> make them agree, then run again");
    if (cfg.github.required_checks.includes(DEPENDENCY_REVIEW)) lines.push(dependencyGraph(cfg, root, repo));
    const listed = ghJson(cfg, root, ["api", `repos/${repo}/rulesets?per_page=100&includes_parents=false`], "listing the rulesets");
    if (!Array.isArray(listed) || !listed.every(isObj)) throw new Stop("listing the rulesets: GitHub's answer wasn't a list of rulesets -> check that gh works: gh auth status");
    const ours = listed.filter((r) => get(r, "name") === NAME);
    if (ours.length > 1) throw new Stop(`${ours.length} rulesets are named "${NAME}" -> delete all but one in the repo's settings, then run again`);
    const others = listed.filter((r) => typeof get(r, "name") === "string" && r.name !== NAME).map((r) => r.name);
    if (others.length) lines.push(`note    also on this repo: ${others.join(", ")} (GitHub applies every ruleset; where two disagree, the stricter rule wins)`);
    const want = wanted(cfg);
    let rid = null, body, diff, kept = [];
    if (ours.length) {
      rid = get(ours[0], "id");
      if (!isId(rid)) throw new Stop("listing the rulesets: a ruleset's id isn't a whole number from 1 to 2^53 - 1 -> check that gh works: gh auth status");
      const existing = ghJson(cfg, root, ["api", `repos/${repo}/rulesets/${rid}`], "reading the ruleset");
      checkRuleset(existing, "reading the ruleset");
      if (get(existing, "target") !== "branch") throw new Stop(`the ruleset named "${NAME}" isn't for branches (its target is ${show(get(existing, "target"))}), `
        + "and changing it would drop what it protects -> rename it in the repo's settings, then run again");
      [body, kept] = merge(existing, want);
      let details;
      [diff, details] = changes(existing, body);
      lines.push(diff.length ? `update  ruleset ${rid}: ${diff.join(", ")}` : `same    ruleset ${rid}: ${summary(cfg)}`);
      lines.push(...details);
    } else {
      body = want; diff = ["new"];
      lines.push(`create  ruleset "${NAME}": ${summary(cfg)}`);
    }
    for (const k of kept) lines.push(`kept    ${k} -> it's stricter, so it stays; to lower it, change it in the repo's settings`);
    const security = securityPlan(info);
    const enable = security.filter(([, , s]) => s !== null && s !== "enabled").map(([k, label]) => [k, label]);
    for (const [, label, status] of security) {
      if (status === null) lines.push(`warn    ${label}: ${NOT_SHOWN}`);
      else if (status === "enabled") lines.push(`same    ${label}: enabled`);
      else lines.push(`enable  ${label} (now ${status})`);
    }
    const changing = diff.length > 0 || enable.length > 0;
    if (!apply) {
      lines.push(`For a state note: the changes and current values are above; every pull request into ${branch} `
        + "reads these rules; --apply reads them back to check.");
      lines.push(changing ? "Dry run: nothing changed. Run again with --apply to apply it (an agent needs a state note first)."
        : "Dry run: nothing to change; GitHub already has these rules.");
      return [true, lines];
    }
    if (!changing) { lines.push(`OK: ${repo} already has these rules (ruleset ${rid}); nothing changed.`); return [true, lines]; }
    const done = [];
    if (diff.length) {
      if (rid === null) {
        const out = ghCall(cfg, root, ["api", "-X", "POST", `repos/${repo}/rulesets`, "--input", "-"], "creating the ruleset", body);
        let made = null;
        try { made = parseJson(out, "creating the ruleset"); } catch (e) { if (!(e instanceof Stop)) throw e; }
        rid = get(made, "id");
        if (!isId(rid)) throw new Stop(`GitHub took the new ruleset but its answer had no usable id -> look for "${NAME}" in the repo's settings, then run again`);
        done.push(`created ruleset ${rid}`);
      } else {
        ghCall(cfg, root, ["api", "-X", "PUT", `repos/${repo}/rulesets/${rid}`, "--input", "-"], "updating the ruleset", body);
        done.push(`updated ruleset ${rid}`); // its answer isn't needed: the read-back below checks it
      }
    }
    let after;
    try {
      if (enable.length) {
        const labels = enable.map(([, l]) => l).join(" and ");
        ghCall(cfg, root, ["api", "-X", "PATCH", `repos/${repo}`, "--input", "-"], `enabling ${labels}`,
          { security_and_analysis: Object.fromEntries(enable.map(([k]) => [k, { status: "enabled" }])) });
        done.push(`enabled ${labels}`);
      }
      const got = ghJson(cfg, root, ["api", `repos/${repo}/rulesets/${rid}`], "reading the ruleset back");
      checkRuleset(got, "reading the ruleset back");
      const differs = readbackDiffers(got, body);
      if (differs) throw new Stop(`the ruleset read back isn't the one sent (${differs}) -> look at ruleset ${rid} in the repo's settings`);
      const infoAfter = ghJson(cfg, root, ["api", `repos/${repo}`], "reading the repo back");
      checkRepo(infoAfter, "reading the repo back");
      if (infoAfter.default_branch !== branch) throw new Stop(`GitHub's default branch is now ${infoAfter.default_branch}, not ${branch} -> make it and harness.toml agree, then run again`);
      after = securityPlan(infoAfter);
      // every setting GitHub showed before must now read back enabled, the ones that needed no change too
      const off = security.filter(([, , s0], i) => s0 !== null && after[i][2] !== "enabled").map(([, label]) => label);
      if (off.length) throw new Stop(`${off.join(" and ")} didn't read back as enabled -> enable it in the repo's settings`);
    } catch (e) {
      if (e instanceof Stop) throw new Stop(done.length ? `${done.join("; ")}, but ${e.message}` : e.message);
      throw new Stop(`${done.join("; ")}, but checking it hit an error -> look at ruleset ${rid} in the repo's settings`);
    }
    const states = Object.fromEntries(after.map(([k, , s]) => [k, s]));
    const recorded = append(root, "branch-rules", "setup_branch_rules", {
      repo, ruleset: rid, action: done[0].startsWith("created") ? "create" : (done[0].startsWith("updated") ? "update" : "security"),
      secret_scanning: states.secret_scanning || "not shown", push_protection: states.secret_scanning_push_protection || "not shown" });
    if (!recorded) { lines.push(`FAIL: ${done.join("; ")} and verified, but the ledger couldn't record it -> run the ledger's verify`); return [false, lines]; }
    lines.push(`OK: branch rules applied to ${repo} and verified (ruleset ${rid}); recorded in the ledger.`);
    return [true, lines];
  } catch (e) {
    if (e instanceof Stop) { lines.push(`FAIL: ${e.message}`); return [false, lines]; }
    throw e;
  }
}
