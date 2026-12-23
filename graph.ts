import { posix as path } from "node:path";
import { countWords } from "./text.ts";

const source = /\.(?:[cm]?[jt]sx?|sql|css|html?|py|go|rs|java|kt|rb|cs|swift)$/i;
const skip = /(?:^|\/)(?:\.[^/]+|node_modules|coverage|__fixtures__|fixtures|build|dist|vendor|generated|backend\/data)(?:\/|$)|\.(?:min|generated|bundle)\.|(?:^|[./_-])(?:env|secrets?|credentials?|private[-_]?key|keystore|passwords?)(?:[./_-]|$)/i;
export const eligible = (name: string) => source.test(name) && !skip.test(name);
export const testFile = (name: string) => /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.|_test\.\w+$|(?:^|\/)test_[^/]+\.py$/i.test(name);
export type Facts = ReturnType<typeof analyze>;
export type Entry = { path: string; hash: string; facts: Facts };

// A bounded excerpt through the closing line of an indented JS/TS declaration.
function excerpt(lines: string[], line: number) {
  const start = lines[line-1]!, indent = start.search(/\S/);
  let end = line;
  if (!/[};]\s*$/.test(start)) while (end < lines.length && end < line + 47) {
    const next = lines[end]!, depth = next.search(/\S/);
    if (depth >= 0 && depth <= indent) {
      if (/^\s*[})]/.test(next)) end++;
      break;
    }
    end++;
  }
  return {line, end};
}

export function maskLiterals(text: string, imports?: Set<string>, marker = " ") {
  // Skip quoted examples and comments, retaining line numbers for symbol lookup.
  const tokens = /(?:\bfrom\s*|\bimport\s*|\b(?:require|import|createRequire\(import\.meta\.url\))\s*\(\s*|@import\s+)["'](\.{1,2}\/[^"'\r\n]+)["']|\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;
  return text.replace(tokens, (m, spec) => {
    if (spec) imports?.add(spec);
    return m.replace(/[^\n]+/g, m.startsWith("/") ? " " : marker);
  });
}

// Store unresolved names. A new file, deletion or rename can change an unchanged import.
export function analyze(name: string, text: string) {
  const symbols: { name: string; line: number }[] = [];
  const functions = new Map<string, {line: number; end: number}>(), calls = new Map<string, number>(), fields = new Map<string, number>();
  const imports = new Set<string>(), provides = new Set<string>(), uses = new Set<string>();
  if (/\.(?:[cm]?[jt]sx?|html?|css)$/i.test(name)) {
    if (/\.html?$/i.test(name)) {
      for (const [, spec] of text.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"'?#\s]+\.(?:[cm]?js|css))/gi)) imports.add(spec!);
    }
    const code = maskLiterals(text, imports);
    const lines = code.split("\n"), script = !testFile(name) && /\.[cm]?[jt]sx?$/i.test(name);
    let line = 0;
    for (const s of lines) {
      line++;
      for (const [, key, set] of s.matchAll(/\b(?:window|globalThis|root)\.([a-zA-Z_$][\w$]*)(\s*(?:\|\|=|\?\?=|=(?!=|>)))?/g)) {
        if (set && !testFile(name)) {
          provides.add(key!);
          symbols.push({name: key!, line});
        } else if (!set) uses.add(key!);
      }
      const d = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s*\*?|class|interface|enum|type|const|let|var)\s+([\w$]+)/.exec(s);
      if (d) symbols.push({ name: d[1]!, line });
      if (!script) continue;
      // First object initializer sourced from another object, without its value.
      for (const [, key] of s.matchAll(/(?:^|[,{])\s*([a-zA-Z_$][\w$]{2,})\s*:\s*[\w$]+\??\./g)) {
        if (!fields.has(key!)) fields.set(key!, line);
      }
      if (d && (/\bfunction\b/.test(d[0]) || /^\s*=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*=>)/.test(s.slice(d[0].length)))) {
        functions.set(d[1]!, excerpt(lines, line));
      }
      // Keep only the first call per name, never arguments or source snippets.
      for (const [, key] of s.matchAll(/(?<![\w$])([a-zA-Z_$][\w$]{2,})\s*(?:\?\.)?\(/g)) {
        if (key !== d?.[1] && !calls.has(key!)) calls.set(key!, line);
      }
    }
  }
  if (/\.py$/i.test(name)) {
    const code = text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, m => m.replace(/[^\n]+/g, " "));
    for (const [i, line] of code.split("\n").entries()) {
      const d = /^\s*(?:async\s+)?(?:class|def)\s+(\w+)/.exec(line);
      if (d) symbols.push({ name: d[1]!, line: i + 1 });
      const from = /^\s*from\s+(\.+)([\w.]*)\s+import\s+([^#]+)/.exec(line);
      if (!from) continue;
      const base = "../".repeat(from[1]!.length - 1);
      if (from[2]) imports.add(base + from[2].replaceAll(".", "/"));
      else for (const part of from[3]!.split(",")) {
        const item = /^[\s(]*(\w+)/.exec(part);
        if (item) imports.add(base + item[1]);
      }
    }
  }
  return { symbols, imports, provides, uses, functions, calls, fields, text: testFile(name) ? null : countWords(text) };
}

export function connect(entries: Entry[], removed: Map<string, Set<string>>) {
  const paths = new Map(entries.map(e => [e.path, e.facts.provides]));
  for (const [file, keys] of removed) paths.set(file, keys);
  const providers = new Map<string, Set<string>>();
  for (const [file, keys] of paths) for (const key of keys) {
    if (!providers.has(key)) providers.set(key, new Set());
    providers.get(key)!.add(file);
  }
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"];
  return entries.map(({ path: file, hash, facts }) => {
    const deps = new Map<string, string>();
    for (const spec of facts.imports) {
      const ref = spec.startsWith("/") ? "." + spec : spec;
      const base = path.join(path.dirname(file), ref);
      const bases = [base, base + "/index"];
      if (/\.[cm]?js$/.test(base)) bases.push(base.replace(/js$/, "ts"));
      const candidates = /\.py$/i.test(file) ? [base + ".py", base + "/__init__.py"] : bases.flatMap(b => extensions.map(ext => b + ext));
      const target = candidates.find(p => paths.has(p));
      if (target) deps.set(target, "import");
    }
    for (const key of facts.uses) for (const provider of providers.get(key) ?? []) {
      if (file !== provider && !deps.has(provider)) deps.set(provider, key);
    }
    return { path: file, hash, symbols: facts.symbols, imports: [...deps].map(([path, via]) => ({path, via})) };
  });
}

export type Graph = ReturnType<typeof connect>;

// A direct test import is a structural signal. Runtime coverage requires execution.
export function directTests(graph: Graph) {
  const modules = graph.filter(f => /\.[cm]?[jt]sx?$/i.test(f.path));
  const counts = new Map<string,{modules:number; tests:number; direct:number}>();
  const tested = new Set<string>(), users = new Map<string,number>();
  for (const file of modules) {
    const test = testFile(file.path);
    for (const {path,via} of file.imports) {
      if (via !== "import" || path === file.path) continue;
      if (test) tested.add(path);
      else users.set(path,(users.get(path) ?? 0) + 1);
    }
  }
  const gaps: {path:string; importers:number}[] = [];
  for (const {path} of modules) {
    const area = path.includes("/") ? path.split("/")[0]! : ".";
    const row = counts.get(area) ?? {modules:0,tests:0,direct:0};
    counts.set(area,row);
    if (testFile(path)) row.tests++;
    else {
      row.modules++;
      if (tested.has(path)) row.direct++;
      else gaps.push({path,importers:users.get(path) ?? 0});
    }
  }
  gaps.sort((a,b)=> b.importers-a.importers || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {areas:Object.fromEntries(counts), gaps};
}
