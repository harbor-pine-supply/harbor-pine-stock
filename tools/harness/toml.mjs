// A reader for the TOML subset harness.toml uses (spec/SPEC.md section 6). Node has no TOML reader built in,
// and the kit installs nothing. Anything outside the subset, or invalid, throws, so a hook blocks instead of guessing.
// tests/config_parity.py checks that this returns exactly what Python's tomllib returns for every .toml in the kit.
// Tables are null-prototype objects, so a key like __proto__ or constructor is just a key.

const KEY = "[A-Za-z0-9_-]+";

export function parseToml(text) {
  const root = Object.create(null);
  const explicit = new WeakSet();   // table objects declared with [name] (by object, so each [[array]] element has its own)
  const tableArrays = new WeakSet(); // arrays created by [[name]]
  let table = root;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  const fail = (msg) => { throw new Error(`harness.toml line ${i + 1}: ${msg}`); };
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  const enter = (path, isArray) => {
    let t = root;
    path.forEach((key, n) => {
      const last = n === path.length - 1;
      if (last && isArray) {
        if (!own(t, key)) { t[key] = []; tableArrays.add(t[key]); }
        if (!Array.isArray(t[key]) || !tableArrays.has(t[key])) fail(`${key} is already a value, not an array of tables`);
        const next = Object.create(null); t[key].push(next); t = next;
        return;
      }
      if (!own(t, key)) t[key] = Object.create(null);
      const v = t[key];
      if (Array.isArray(v)) {
        if (!tableArrays.has(v)) fail(`${key} is a value, not a table`);
        if (last) fail(`[${path.join(".")}] is already an array of tables`);
        t = v[v.length - 1];
      } else if (v !== null && typeof v === "object") t = v;
      else fail(`${key} is a value, not a table`);
    });
    if (!isArray) {
      if (explicit.has(t)) fail(`[${path.join(".")}] is declared twice`);
      explicit.add(t);
    }
    return t;
  };

  let src = "", pos = 0;
  const more = () => { if (++i >= lines.length) fail("unexpected end of file"); src += "\n" + lines[i]; };
  const ws = () => {
    for (;;) {
      while (pos < src.length && (src[pos] === " " || src[pos] === "\t" || src[pos] === "\n")) pos++;
      if (src[pos] === "#") { while (pos < src.length && src[pos] !== "\n") pos++; continue; }
      return;
    }
  };
  const control = (c) => { const n = c.charCodeAt(0); return (n < 32 && c !== "\t") || n === 127; };
  const value = () => {
    ws();
    const c = src[pos];
    if (c === '"') {
      if (src.startsWith('"""', pos)) fail("multi-line strings aren't supported");
      let out = ""; pos++;
      while (pos < src.length && src[pos] !== '"') {
        if (src[pos] === "\\") {
          const e = src[pos + 1];
          const map = { "\\": "\\", '"': '"', n: "\n", t: "\t", r: "\r" };
          if (e in map) { out += map[e]; pos += 2; continue; }
          if (e === "u" && /^[0-9a-fA-F]{4}$/.test(src.slice(pos + 2, pos + 6))) {
            const code = parseInt(src.slice(pos + 2, pos + 6), 16);
            if (code >= 0xd800 && code <= 0xdfff) fail("\\u escapes can't be surrogates");
            out += String.fromCharCode(code); pos += 6; continue;
          }
          fail(`unsupported escape \\${e}`);
        }
        if (control(src[pos])) fail("control characters aren't allowed in strings");
        out += src[pos++];
      }
      if (src[pos] !== '"') fail("unterminated string");
      pos++; return out;
    }
    if (c === "'") {
      if (src.startsWith("'''", pos)) fail("multi-line strings aren't supported");
      const end = src.indexOf("'", pos + 1);
      if (end < 0) fail("unterminated string");
      const out = src.slice(pos + 1, end);
      if ([...out].some(control)) fail("control characters aren't allowed in strings");
      pos = end + 1; return out;
    }
    if (c === "[") {
      pos++; const arr = [];
      for (;;) {
        ws();
        while (pos >= src.length) { more(); ws(); }
        if (src[pos] === "]") { pos++; return arr; }
        arr.push(value());
        ws();
        while (pos >= src.length) { more(); ws(); }
        if (src[pos] === ",") { pos++; continue; }
        if (src[pos] === "]") { pos++; return arr; }
        fail("expected , or ] in array");
      }
    }
    const m = /^(true|false|[+-]?(0|[1-9](_?\d)*))(?=[ \t\n,\]#]|$)/.exec(src.slice(pos));
    if (!m) fail(`unsupported value near "${src.slice(pos, pos + 20)}"`);
    pos += m[0].length;
    if (m[0] === "true") return true;
    if (m[0] === "false") return false;
    const digits = m[0].replace(/_/g, "");
    const big = BigInt(digits);
    if (big > 2n ** 53n || big < -(2n ** 53n)) fail("integers beyond 2^53 aren't supported"); // compared exactly, before any rounding
    return Number(big);
  };

  const headerArray = new RegExp(`^\\[\\[[ \\t]*(${KEY}(?:[ \\t]*\\.[ \\t]*${KEY})*)[ \\t]*\\]\\][ \\t]*(#.*)?$`);
  const headerTable = new RegExp(`^\\[[ \\t]*(${KEY}(?:[ \\t]*\\.[ \\t]*${KEY})*)[ \\t]*\\][ \\t]*(#.*)?$`);
  const keyValue = new RegExp(`^(${KEY})[ \\t]*=[ \\t]*(.*)$`);
  for (; i < lines.length; i++) {
    const line = lines[i].replace(/^[ \t]+|[ \t]+$/g, "");
    if (!line || line.startsWith("#")) continue;
    let m;
    if ((m = headerArray.exec(line))) { table = enter(m[1].split(".").map((s) => s.trim()), true); continue; }
    if ((m = headerTable.exec(line))) { table = enter(m[1].split(".").map((s) => s.trim()), false); continue; }
    if ((m = keyValue.exec(line))) {
      const key = m[1];
      if (own(table, key)) fail(`duplicate key ${key}`);
      src = m[2]; pos = 0;
      table[key] = value();
      ws();
      if (pos < src.length) fail("unexpected text after the value");
      continue;
    }
    fail("not supported by the kit's TOML reader (use simple keys, [tables], [[arrays]], strings, integers, booleans and arrays)");
  }
  return root;
}
