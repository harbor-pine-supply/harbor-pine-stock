// The JS/TS code guards (SPEC section 19): no-silent-failure and no-config-fallback, for JavaScript and TypeScript.
// They read the project's tracked files with the project's own TypeScript parser (syntax only: no type checking, no
// tsconfig), so text in strings and comments is never mistaken for code. Node runtime only; the Python guards are
// rules_code_guards.py (section 18).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { lower, matches, norm } from "./common.mjs";

const SHOW = 3; // problems named on the first line; every one is listed below it
const SILENT_OK = /silent-ok\s*:(.*)/;
// Where the parser may come from, in order: the project's own typescript 5 or 6, then Microsoft's package that keeps
// the TypeScript 6 API next to TypeScript 7 (whose "typescript" package no longer exports createSourceFile).
const PARSERS = ["typescript", "@typescript/typescript6"];
export const PARSER_FIX = "npm i -D @typescript/typescript6";

// ---- the parser ----

// { ts, name, version } from the project's own node_modules (never a parent folder, a global install or NODE_PATH),
// or { problem } saying what was found instead.
export function loadParser(root) {
  const seen = [];
  for (const name of PARSERS) {
    const dir = join(root, "node_modules", ...name.split("/"));
    if (!existsSync(join(dir, "package.json"))) continue;
    let ts, version, usable;
    try { // loading and reading its exports: anything that throws is that candidate's failure, and the next is tried
      // The entry point must stay inside the package's own folder, so a "main" can't reach a file elsewhere.
      const req = createRequire(join(root, "package.json"));
      const home = realpathSync(dir), entry = realpathSync(req.resolve(dir));
      const rel = relative(home, entry);
      if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) { seen.push(`${name}'s entry point is outside its package`); continue; }
      ts = req(entry);
      version = typeof ts?.version === "string" ? ts.version : "?";
      usable = typeof ts?.createSourceFile === "function" && Number(version.split(".")[0]) >= 5;
    } catch (e) {
      seen.push(`${name} couldn't load (${e?.code ?? e?.name ?? "error"})`);
      continue;
    }
    if (!usable) {
      seen.push(`${name} ${version} has no createSourceFile`);
      continue;
    }
    return { ts, name, version };
  }
  return { problem: seen.length ? seen.join("; ") : "no typescript or @typescript/typescript6 in node_modules" };
}

function kindOf(ts, rel) {
  const f = lower(rel);
  if (f.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (f.endsWith(".ts") || f.endsWith(".mts") || f.endsWith(".cts")) return ts.ScriptKind.TS;
  if (f.endsWith(".jsx")) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

// Line numbers as an editor and git count them: after each LF, CRLF or lone CR. Not TypeScript's own count, which
// also breaks lines at U+2028 and U+2029 (JavaScript line terminators), so it can disagree with what a person sees.
const LINE_STARTS = new WeakMap();
function lineOf(sf, pos) {
  let starts = LINE_STARTS.get(sf);
  if (!starts) {
    starts = [0];
    const t = sf.text;
    for (let i = 0; i < t.length; i++) {
      if (t[i] === "\n" || (t[i] === "\r" && t[i + 1] !== "\n")) starts.push(i + 1);
    }
    LINE_STARTS.set(sf, starts);
  }
  let lo = 0, hi = starts.length - 1; // the last start at or before pos
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1; }
  return lo + 1;
}

// { sf, comments: [{ line, pos, text }] } for a file's text; throws a SyntaxError naming the first parse error.
export function parse(ts, rel, text) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kindOf(ts, rel));
  const diags = sf.parseDiagnostics;
  if (!Array.isArray(diags)) throw new Error("the parser doesn't report syntax errors"); // so nothing counts as checked
  if (diags.length) {
    const e = new SyntaxError(ts.flattenDiagnosticMessageText(diags[0].messageText, " "));
    e.line = lineOf(sf, diags[0].start ?? 0);
    throw e;
  }
  const comments = [], seen = new Set();
  const add = (r) => {
    if (seen.has(r.pos)) return;
    seen.add(r.pos);
    comments.push({ line: lineOf(sf, r.pos), pos: r.pos, text: text.slice(r.pos, r.end) });
  };
  const visit = (node) => { // every token's leading and trailing comments: every comment in the file
    for (const r of ts.getLeadingCommentRanges(text, node.pos) ?? []) add(r);
    for (const r of ts.getTrailingCommentRanges(text, node.end) ?? []) add(r);
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  return { sf, comments };
}

const short = (s, limit = 60) => { s = s.split(/\s+/).filter(Boolean).join(" "); return s.length <= limit ? s : s.slice(0, limit - 1) + "…"; };
// The expression under parentheses and TypeScript-only wrappers, which change nothing at run time:
// (x), x!, x as T, <T>x, x satisfies T.
const unparen = (ts, n) => {
  while (n && (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)
    || ts.isSatisfiesExpression?.(n))) n = n.expression;
  return n;
};

// ---- no-silent-failure ----

// A value that says nothing happened: undefined, null, 0, false, "", ``, [], {}, void 0.
function isEmpty(ts, n) {
  n = unparen(ts, n);
  if (!n) return true;
  const K = ts.SyntaxKind;
  if (n.kind === K.NullKeyword || n.kind === K.FalseKeyword) return true;
  if (ts.isIdentifier(n)) return n.text === "undefined";
  if (ts.isNumericLiteral(n)) return Number(n.text) === 0;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text === "";
  if (ts.isArrayLiteralExpression(n)) return n.elements.length === 0;
  if (ts.isObjectLiteralExpression(n)) return n.properties.length === 0;
  if (ts.isVoidExpression(n)) return ts.isLiteralExpression(unparen(ts, n.expression)); // void 0
  return false;
}

// A body that does nothing a person would see: only empty statements, continue, break and an empty return.
function isSilentBlock(ts, statements) {
  return statements.every((s) => ts.isEmptyStatement(s) || ts.isContinueStatement(s) || ts.isBreakStatement(s)
    || (ts.isReturnStatement(s) && isEmpty(ts, s.expression)));
}

// A function or arrow passed as a promise's error handler that does nothing.
function isSilentHandler(ts, n) {
  n = unparen(ts, n);
  if (!n || !(ts.isArrowFunction(n) || ts.isFunctionExpression(n))) return false;
  if (ts.isBlock(n.body)) return isSilentBlock(ts, n.body.statements);
  return isEmpty(ts, n.body); // () => null
}

// [exempt, a silent-ok without a reason] for the comments on these lines or between these positions.
function silentOk(comments, lines, from = -1, to = -1) {
  for (const c of comments) {
    if (!(lines.includes(c.line) || (c.pos >= from && c.pos < to))) continue;
    const m = SILENT_OK.exec(c.text.replace(/\*\/$/, ""));
    if (m) return m[1].trim() ? [true, false] : [false, true];
  }
  return [false, false];
}

export function silentFailures(ts, sf, comments) {
  const found = [];
  const report = (line, what, lines, from, to, fix) => {
    const [exempt, noReason] = silentOk(comments, lines, from, to);
    if (noReason) found.push([line, `${what} has "silent-ok:" without a reason -> say why nothing needs to happen`]);
    else if (!exempt) found.push([line, `${what} ${fix}`]);
  };
  const visit = (node) => {
    if (ts.isCatchClause(node) && isSilentBlock(ts, node.block.statements)) {
      const line = lineOf(sf, node.getStart(sf));
      const head = node.variableDeclaration ? `catch (${short(node.variableDeclaration.getText(sf), 30)})` : "catch";
      const body = node.block.statements.length ? `{ ${short(node.block.statements.map((s) => s.getText(sf)).join(" "), 30)} }` : "{}";
      report(line, `${head} ${body}`, [line], node.block.getStart(sf), node.block.end,
        "catches every error and says nothing -> handle the error you expect, log or rethrow the rest, or add a \"// silent-ok: <why>\" comment on the catch line");
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const handler = method === "catch" ? node.arguments[0] : method === "then" ? node.arguments[1] : undefined;
      if (handler && isSilentHandler(ts, handler)) {
        const line = lineOf(sf, node.expression.name.getStart(sf));
        report(line, `.${method}(${short(handler.getText(sf), 30)})`, [line, lineOf(sf, handler.getStart(sf))], handler.getStart(sf), handler.end,
          "hides every rejection -> handle it, log it, or add a \"// silent-ok: <why>\" comment on that line");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found.sort((a, b) => a[0] - b[0]);
}

// ---- no-config-fallback ----

// The scope node a declaration of this name belongs to, for the process-shadowing check.
function declScope(ts, decl) {
  const isFn = (n) => ts.isFunctionLike(n);
  if (ts.isParameter(decl)) return decl.parent;
  if (ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl)) return decl.parent;
  if (ts.isImportClause(decl) || ts.isImportSpecifier(decl) || ts.isNamespaceImport(decl) || ts.isImportEqualsDeclaration(decl)) return decl.getSourceFile();
  let n = decl;
  while (n && !ts.isVariableDeclarationList(n) && !ts.isCatchClause(n)) n = n.parent;
  if (n && ts.isCatchClause(n)) return n;
  const isVar = n && !(n.flags & ts.NodeFlags.BlockScoped);
  let up = n?.parent;
  while (up && !(isVar ? isFn(up) || ts.isSourceFile(up) : ts.isBlock(up) || ts.isSourceFile(up) || ts.isModuleBlock(up)
    || ts.isCaseBlock(up) || ts.isForStatement(up) || ts.isForInStatement(up) || ts.isForOfStatement(up) || isFn(up))) up = up.parent;
  return up ?? decl.getSourceFile();
}

const hasDeclare = (ts, n) => {
  for (let x = n; x && !ts.isSourceFile(x); x = x.parent) {
    if (ts.canHaveModifiers?.(x) && ts.getModifiers?.(x)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return true;
  }
  return false;
};

// The scopes that declare a local named process (a parameter, a variable, a function, a class, an import, a catch
// variable). A `declare` declaration is a type, not a value, so it doesn't count.
function processScopes(ts, sf) {
  const scopes = new Set();
  const visit = (node) => {
    const name = node.name;
    if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
      || ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) || ts.isImportEqualsDeclaration(node)
      || ts.isBindingElement(node)) && name && ts.isIdentifier(name) && name.text === "process" && !hasDeclare(ts, node)) {
      scopes.add(declScope(ts, ts.isBindingElement(node) ? bindingDecl(ts, node) : node));
    } else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && name && ts.isIdentifier(name) && name.text === "process") {
      scopes.add(node); // a named function or class expression's name is seen only inside it
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return scopes;
}
function bindingDecl(ts, n) { while (n && !ts.isVariableDeclaration(n) && !ts.isParameter(n) && !ts.isCatchClause(n)) n = n.parent; return n; }

const isGlobalProcess = (ts, n, scopes) => {
  if (!ts.isIdentifier(n) || n.text !== "process") return false;
  for (let up = n.parent; up; up = up.parent) if (scopes.has(up)) return false;
  return true;
};
// process.env, written as process.env or process["env"].
function isEnv(ts, n, scopes) {
  n = unparen(ts, n);
  if (ts.isPropertyAccessExpression(n)) return n.name.text === "env" && isGlobalProcess(ts, unparen(ts, n.expression), scopes);
  if (ts.isElementAccessExpression(n)) {
    const a = unparen(ts, n.argumentExpression); // process["env" as const]
    return (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) && a.text === "env" && isGlobalProcess(ts, unparen(ts, n.expression), scopes);
  }
  return false;
}
// The setting's name when n reads process.env.X or process.env["X"], else null.
function envKey(ts, n, scopes) {
  n = unparen(ts, n);
  if (ts.isPropertyAccessExpression(n) && isEnv(ts, n.expression, scopes)) return n.name.text;
  if (ts.isElementAccessExpression(n) && isEnv(ts, n.expression, scopes)) {
    const a = unparen(ts, n.argumentExpression); // process.env["X" as const]
    if (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a)) return a.text;
  }
  return null;
}

const FALLBACK_OPS = (ts) => new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]);
const ASSIGN_OPS = (ts) => new Set([ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken]);

// A ?? or || chain's operands in order, through parentheses: (a ?? b) || c -> a, b, c.
function chainOperands(ts, n, ops) {
  n = unparen(ts, n);
  if (ts.isBinaryExpression(n) && ops.has(n.operatorToken.kind)) return [...chainOperands(ts, n.left, ops), ...chainOperands(ts, n.right, ops)];
  return [n];
}

export function configFallbacks(ts, sf, required) {
  const scopes = processScopes(ts, sf);
  const ops = FALLBACK_OPS(ts), assigns = ASSIGN_OPS(ts);
  const found = [];
  const fallback = (node, key) => [lineOf(sf, node.getStart(sf)), `${short(node.getText(sf), 60)} gives the required setting ${key} a default `
    + `-> read it without one, and stop at startup when it's missing: if (!process.env["${key}"]) throw new Error("${key} is not set")`];
  const isChainRoot = (node) => { // the outermost ?? / || of a chain, through parentheses
    let up = node.parent;
    while (up && ts.isParenthesizedExpression(up)) up = up.parent;
    return !(up && ts.isBinaryExpression(up) && ops.has(up.operatorToken.kind));
  };
  const visit = (node) => {
    if (ts.isBinaryExpression(node) && ops.has(node.operatorToken.kind) && isChainRoot(node)) {
      const operands = chainOperands(ts, node, ops);
      for (const v of operands.slice(0, -1)) { // every read with something after it to fall back to
        const key = envKey(ts, v, scopes);
        if (key !== null && required.has(key)) found.push(fallback(node, key));
      }
    } else if (ts.isBinaryExpression(node) && assigns.has(node.operatorToken.kind)) {
      const key = envKey(ts, node.left, scopes); // process.env.X ??= "d" writes the default into the setting
      if (key !== null && required.has(key)) found.push(fallback(node, key));
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name) && isEnv(ts, node.initializer, scopes)) {
      for (const el of node.name.elements) { // const { X = "d" } = process.env
        const prop = el.propertyName ?? el.name;
        const key = ts.isIdentifier(prop) || ts.isStringLiteral(prop) ? prop.text : null;
        if (key !== null && el.initializer && required.has(key)) found.push(fallback(el, key));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const keyed = new Map(found.map((f) => [f.join("\0"), f]));
  return [...keyed.values()].sort((a, b) => a[0] - b[0]);
}

// ---- running a guard ----

const JS = [".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];

// { files, undecodable } for the tracked JS/TS files js_paths selects (never under node_modules/); null when git
// can't list them. Names are decoded strictly, so a mangled name can't read as deleted and pass unchecked.
export function jsFiles(root, cfg) {
  let r;
  try { r = spawnSync("git", ["-C", root, "ls-files", "-z"], { timeout: 30000 }); } catch { return null; } // silent-ok: null tells the caller git couldn't run, and the caller fails
  if (r.status !== 0 || !r.stdout) return null;
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }); // ignoreBOM keeps a leading U+FEFF in the name
  const files = [], undecodable = [];
  let start = 0;
  const out = r.stdout;
  for (let i = 0; i <= out.length; i++) {
    if (i < out.length && out[i] !== 0) continue;
    const raw = out.subarray(start, i);
    start = i + 1;
    if (!raw.length) continue;
    let f;
    try { f = strict.decode(raw); } catch {
      const loose = new TextDecoder("utf-8").decode(raw);
      if (JS.some((e) => lower(loose).endsWith(e))) undecodable.push(loose);
      continue;
    }
    const l = lower(norm(f));
    if (("/" + l).includes("/node_modules/")) continue;
    if (JS.some((e) => l.endsWith(e)) && cfg.code_guards.js_paths.some((g) => matches(g, f))) files.push(f);
  }
  return { files, undecodable };
}

// [passed, lines]: the first line is PASS or FAIL with the first problems; each problem follows on its own line.
export function runGuard(root, cfg, which) {
  const label = which === "no-silent-failure" ? "silent failures" : "config fallbacks";
  const required = new Set(cfg.code_guards.required_env);
  if (which === "no-config-fallback" && !required.size) return [true, ["PASS: no required settings listed in [code_guards] required_env, so nothing to check"]];
  const listed = jsFiles(root, cfg);
  if (listed === null) return [false, ["FAIL: not a git repository, so the tracked JS/TS files can't be read"]];
  if (!listed.files.length && !listed.undecodable.length) return [true, [`PASS: no ${label} in 0 JS/TS file(s)`]];
  const parser = loadParser(root);
  if (!parser.ts) return [false, [`FAIL: the JS/TS code guards read code with the project's own TypeScript parser, and there isn't a usable one (${parser.problem}) -> ${PARSER_FIX}`]];
  const { ts } = parser;
  const problems = listed.undecodable.map((n) => `${n}: its name isn't UTF-8, so it wasn't checked -> rename it`);
  let checked = 0;
  for (const rel of listed.files) {
    let data;
    try { data = readFileSync(join(root, rel)); } catch (e) {
      if (e?.code === "ENOENT") continue; // deleted, not yet committed
      problems.push(`${norm(rel)}: couldn't be read (${e?.code ?? "error"}), so it wasn't checked`);
      continue;
    }
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(data); } catch {
      problems.push(`${norm(rel)}: isn't UTF-8, so it wasn't checked -> save it as UTF-8`);
      continue;
    }
    let parsed;
    try { parsed = parse(ts, rel, text); } catch (e) {
      problems.push(`${norm(rel)}:${e.line ?? 1}: couldn't be parsed (${short(e.message, 60)}), so it wasn't checked -> fix the syntax, or leave it out of [code_guards] js_paths`);
      continue;
    }
    checked++;
    const found = which === "no-silent-failure" ? silentFailures(ts, parsed.sf, parsed.comments) : configFallbacks(ts, parsed.sf, required);
    for (const [n, p] of found) problems.push(`${norm(rel)}:${n}: ${p}`);
  }
  const using = `parser: ${parser.name} ${parser.version}`;
  if (problems.length) {
    const first = problems.slice(0, SHOW).map((p) => p.split(" -> ")[0]).join("; ") + (problems.length > SHOW ? ` (and ${problems.length - SHOW} more)` : "");
    return [false, [`FAIL: ${problems.length} ${problems.length === 1 ? label.slice(0, -1) : label}: ${first}`, ...problems, `(${using})`]];
  }
  return [true, [`PASS: no ${label} in ${checked} JS/TS file(s) (${using})`]];
}
