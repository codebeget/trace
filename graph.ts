import { posix as path } from "node:path";
import { countWords } from "./text.ts";

const source = /\.(?:[cm]?[jt]sx?|sql|css|html?|py|go|rs|java|kt|rb|cs|swift)$/i;
const skip = /(?:^|\/)(?:\.[^/]+|node_modules|coverage|__fixtures__|fixtures|build|dist|vendor|generated|backend\/data)(?:\/|$)|\.(?:min|generated|bundle)\.|(?:^|[./_-])(?:env|secrets?|credentials?|private[-_]?key|keystore|passwords?)(?:[./_-]|$)/i;
// `awsCredentials.ts` is as much a credential file as `aws-credentials.ts`. `SecretInput.tsx` is a component.
const camelSecret = /[a-z\d](?:Env|Secrets?|Credentials?|PrivateKey|Keystore|Passwords?)\.[\w.]+$/;
export const hidden = (name: string) => skip.test(name) || camelSecret.test(name);
export const eligible = (name: string) => source.test(name) && !hidden(name);
export const manifest = (name: string) => /(?:^|\/)package\.json$/.test(name) && !skip.test(name);
// A workspace package: where it lives, and the file behind each path that it exports.
export type Packages = Map<string, {dir: string; targets: Map<string, string>}>;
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

export function maskLiterals(text: string, imports?: Set<string>, marker = " ", sites?: [at: number, spec: string, named: boolean][]) {
  // Skip quoted examples and comments, retaining line numbers for symbol lookup.
  const tokens = /(?:\bfrom\s*|\bimport\s*|\b(?:require|import|createRequire\(import\.meta\.url\))\s*\(\s*|@import\s+)["']([^"'\r\n]+)["']|\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<=(?:^|[=(,:;!&|?{}\[\n]|\breturn)[ \t]*)\/(?![*\/])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^\/\\\n\[])+\/[a-z]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\$]|\\.|\$(?!\{)|\$\{(?:[^{}`]|\{[^{}]*\}|`(?:[^`\\$]|\\.|\$(?!\{)|\$\{[^{}`]*\})*`)*\})*`/g;
  return text.replace(tokens, (m, spec, at) => {
    if (spec) {
      imports?.add(spec);
      sites?.push([at, spec, m.startsWith("from")]);
    }
    return m.replace(/[^\n]+/g, m.startsWith("//") || m.startsWith("/*") ? " " : marker);
  });
}

// Store unresolved names. A new file, deletion or rename can change an unchanged import.
export function analyze(name: string, text: string) {
  // `local` marks a name that is declared inside something else, such as a variable of a function.
  const symbols: { name: string; line: number; local?: true }[] = [];
  // A whole file that this one exports under a name: `export * as Outbox from "./Outbox.ts"`.
  const namespaces: [name: string, spec: string][] = [];
  const functions = new Map<string, {line: number; end: number}>(), calls = new Map<string, number>(), fields = new Map<string, number>();
  const imports = new Set<string>(), provides = new Set<string>(), uses = new Set<string>(), exported = new Set<string>();
  const refs = new Map<string, {names: Set<string>; values: Set<string>; all: boolean; typeOnly: boolean}>();
  if (/\.(?:[cm]?[jt]sx?|html?|css)$/i.test(name)) {
    if (/\.html?$/i.test(name)) {
      // An address with a scheme or a host is another site's file.
      for (const [, spec] of text.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)=["']([^"'?#\s]+\.(?:[cm]?[jt]sx?|css))/gi)) {
        if (!/^(?:[a-z][\w+.-]*:|\/\/)/i.test(spec!)) imports.add(spec!);
      }
    }
    const specs = new Set<string>(), sites: [number, string, boolean][] = [];
    const code = maskLiterals(text, specs, " ", sites);
    for (const spec of specs) if (/^\.{1,2}\//.test(spec)) imports.add(spec);
    // A package is imported by name. Keep the names taken from it, so that a link can lead to the file that declares each.
    for (const [at, spec, named] of sites) {
      const relative = /^\.{1,2}\//.test(spec);
      if (!relative && (!/^(?:@[\w.-]+\/)?[a-zA-Z][\w.-]*(?:\/[\w./-]+)?$/.test(spec) || spec.startsWith("node:"))) continue;
      const ref = refs.get(spec) ?? {names: new Set<string>(), values: new Set<string>(), all: false, typeOnly: true};
      refs.set(spec, ref);
      // `at` counts in the text as written. The masked copy is shorter after every literal, so it cannot be cut there.
      // An import list can run over a hundred lines. The clause ends at the last `;` or `}` of the statement before.
      const head = text.slice(Math.max(0, at - 16_000), at);
      const start = [...head.matchAll(/(?<![\w$.])(?:import|export)(?![\w$])/g)].at(-1);
      const raw = named && start ? head.slice(start.index + 6).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "") : "";
      const clause = raw.replace(/^\s*type\b/, "");
      const typeClause = clause !== raw && !!clause.trim();
      const whole = /^\s*\*\s*as\s+([\w$]+)\s*$/.exec(clause);
      if (whole && /\bexport\s*$/.test(head.slice(0, start!.index + 6)) && /^\.{1,2}\//.test(spec)) namespaces.push([whole[1]!, spec]);
      const braces = /\{([^}]*)\}/.exec(clause);
      if (!braces || /[;()=]/.test(clause) || clause.replace(braces[0], "").replace(",", "").trim()) {
        ref.all = true;
        if (!typeClause) ref.typeOnly = false;
      }
      if (braces && !/[;()=]/.test(clause)) for (const part of braces[1]!.split(",")) {
        const item = /^\s*(type\s+(?!as\b))?([\w$]+)/.exec(part);
        if (!item) continue;
        ref.names.add(item[2]!);
        if (!typeClause && !item[1]) {
          ref.values.add(item[2]!);
          ref.typeOnly = false;
        }
      }
    }
    const lines = code.split("\n"), script = !testFile(name) && /\.[cm]?[jt]sx?$/i.test(name);
    // `root` is the global object only in a module that takes it as a parameter, as the UMD wrapper does.
    const globals = /\bfunction\s*\(\s*root\b/.test(code)
      ? /\b(?:window|globalThis|root)\.([a-zA-Z_$][\w$]*)(\s*(?:\|\|=|\?\?=|=(?!=|>)))?/g
      : /\b(?:window|globalThis)\.([a-zA-Z_$][\w$]*)(\s*(?:\|\|=|\?\?=|=(?!=|>)))?/g;
    const field = /(?:^|[,{])\s*([a-zA-Z_$][\w$]{2,})\s*:\s*[\w$]+\??\./g;
    const call = /(?<![\w$])([a-zA-Z_$][\w$]{2,})\s*(?:\?\.)?\(/g;
    let match: RegExpExecArray | null;
    let line = 0;
    for (const s of lines) {
      line++;
      if (s.includes(".")) while ((match = globals.exec(s))) {
        const [, key, set] = match;
        if (set && !testFile(name) && !/\btypeof\s+(?:window|globalThis|root)\.[\w$]+\s*$/.test(s.slice(0, s.indexOf(key!, 0) + key!.length))) {
          provides.add(key!);
          symbols.push({name: key!, line});
        } else if (!set) uses.add(key!);
      }
      // `type Name,` inside the braces of an import names a type and declares nothing.
      const d = /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\s*\*?|class|interface|(?:const\s+)?enum|type(?=\s+[\w$]+\s*[=<])|const|let|var)\s+([\w$]+)/.exec(s);
      if (d) symbols.push({ name: d[1]!, line, ...(/^\s/.test(s) ? {local: true as const} : {}) });
      if (d && /^\s*export\b/.test(s)) exported.add(d[1]!);
      if (!script) continue;
      // First object initializer sourced from another object, without its value.
      if (s.includes(":")) while ((match = field.exec(s))) {
        const [, key] = match;
        if (!fields.has(key!)) fields.set(key!, line);
      }
      if (d && (/\bfunction\b/.test(d[0]) || /^\s*=\s*(?:async\s*)?(?:function\b|(?:\([^)]*\)|[\w$]+)\s*=>)/.test(s.slice(d[0].length)))) {
        functions.set(d[1]!, excerpt(lines, line));
      }
      // Keep only the first call per name, never arguments or source snippets.
      if (s.includes("(")) while ((match = call.exec(s))) {
        const [, key] = match;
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
  return { symbols, imports, provides, uses, functions, calls, fields, exported, namespaces,
    refs: [...refs].map(([spec, {names, values, all, typeOnly}]) => ({
      spec, names: [...names], all, typeOnly, types: [...names].filter(name => !values.has(name)),
    })), text: testFile(name) ? null : countWords(text) };
}

// How many imports were written and how many led to a file of the tree. An import of a published package leads outside.
export type Tally = {relative: number; relativeFound: number; workspace: number; workspaceFound: number; outside: number};

export function connect(entries: Entry[], removed: Map<string, Set<string>>, packages: Packages = new Map(), tally?: Tally) {
  const paths = new Map(entries.map(e => [e.path, e.facts.provides]));
  for (const [file, keys] of removed) paths.set(file, keys);
  const providers = new Map<string, Set<string>>();
  for (const [file, keys] of paths) for (const key of keys) {
    if (!providers.has(key)) providers.set(key, new Set());
    providers.get(key)!.add(file);
  }
  const extensions = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts", ".cjs", ".cts"];
  // The file that a path written in `file` means.
  const toFile = (file: string, spec: string) => {
    // A path from the root of a site: the site's folder is the nearest one above the page that holds the file.
    const above = (dir: string): string[] => dir === "." ? [""] : [dir, ...above(path.dirname(dir))];
    const starts = spec.startsWith("/") ? above(path.dirname(file)).map(dir => path.join(dir, spec.slice(1))) : [path.join(path.dirname(file), spec)];
    const bases = starts.flatMap(base => [base, base + "/index", ...(/\.[cm]?jsx?$/.test(base) ? [base.replace(/jsx?$/, "ts"), base.replace(/jsx?$/, "tsx")] : [])]);
    const candidates = /\.py$/i.test(file) ? [starts[0] + ".py", starts[0] + "/__init__.py"] : bases.flatMap(b => extensions.map(ext => b + ext));
    return candidates.find(p => paths.has(p));
  };
  const byPath = new Map(entries.map(e => [e.path, {passesOn: e.facts.refs.some(ref => /^\.{1,2}\//.test(ref.spec)) && e.facts.exported.size === 0 || e.facts.namespaces.length > 0}]));
  // The file of each name that a package exports. A nested package owns its own files.
  const owners = [...packages.values()].map(p => p.dir).sort((a, b) => b.length - a.length);
  const exportedIn = new Map<string, Map<string, string[]>>();
  if (packages.size) for (const {path: file, facts} of entries) {
    const dir = testFile(file) ? undefined : owners.find(d => !d || file.startsWith(d + "/"));
    if (dir === undefined) continue;
    const names = exportedIn.get(dir) ?? new Map<string, string[]>();
    exportedIn.set(dir, names);
    for (const name of facts.exported) names.set(name, [...names.get(name) ?? [], file]);
  }
  // A whole file that a package exports under one name is what an import of that name means.
  for (const {path: file, facts} of entries) for (const [name, spec] of facts.namespaces) {
    const dir = owners.find(d => !d || file.startsWith(d + "/")), target = toFile(file, spec);
    if (dir !== undefined && target) exportedIn.get(dir)?.set(name, [target]);
  }
  // Published packages point at built files. In a checkout the source stands beside them.
  const within = (dir: string, target: string) => {
    const base = path.join(dir, target), source = base.replace(/(^|\/)(?:dist|lib|build|out)\//, "$1src/");
    return [base, source].flatMap(b => [b, b.replace(/\.[cm]?js$/, ""), b.replace(/\.d\.[cm]?ts$/, ""), b + "/index"])
      .flatMap(b => extensions.map(ext => b + ext)).find(p => paths.has(p));
  };
  return entries.map(({ path: file, hash, facts }) => {
    const deps = new Map<string, string>();
    // Type edges matter for navigation. A test needs a possible value edge instead.
    const types = new Set<string>();
    function addImport(target: string, typeOnly: boolean) {
      if (!typeOnly) types.delete(target);
      else if (!deps.has(target)) types.add(target);
      deps.set(target, "import");
    }
    const typeSpecs = new Set(facts.refs.filter(ref => ref.typeOnly).map(ref => ref.spec));
    // Relative references may revisit a direct import. Reuse hits and misses only for this file.
    const resolved = facts.refs.length ? new Map<string, string | undefined>() : undefined;
    for (const spec of facts.imports) {
      const target = toFile(file, spec);
      resolved?.set(spec, target);
      if (tally) { tally.relative++; if (target) tally.relativeFound++; }
      if (target) addImport(target, typeSpecs.has(spec));
    }
    for (const {spec, names, all, typeOnly, types: typeNames} of facts.refs) {
      if (/^\.{1,2}\//.test(spec)) {
        // A file that only passes names on: the import also means the file that declares each of them.
        const barrel = resolved?.has(spec) ? resolved.get(spec) : toFile(file, spec);
        const home = barrel === undefined ? undefined : owners.find(d => !d || barrel.startsWith(d + "/"));
        const passes = barrel !== undefined && home !== undefined && byPath.get(barrel)?.passesOn;
        if (passes) for (const imported of names) {
          const files = exportedIn.get(home!)?.get(imported);
          if (files && files.length <= 2) for (const provider of files) if (provider !== file) addImport(provider, typeNames.includes(imported));
        }
        continue;
      }
      const [, name, rest = ""] = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(spec)!;
      const pkg = packages.get(name!);
      if (tally) tally[pkg ? "workspace" : "outside"]++;
      if (!pkg) continue;
      const before = deps.size;
      const sub = "." + rest;
      let target = pkg.targets.get(sub);
      // `./features/*` is more exact than `./*`.
      if (!target) for (const [key, value] of [...pkg.targets].sort((a, b) => b[0].indexOf("*") - a[0].indexOf("*"))) {
        const star = key.indexOf("*"), tail = key.length - star - 1;
        if (star < 0 || !sub.startsWith(key.slice(0, star)) || !sub.endsWith(key.slice(star + 1)) || sub.length < key.length - 1) continue;
        target = value.replace("*", sub.slice(star, sub.length - tail));
        break;
      }
      const known = exportedIn.get(pkg.dir);
      let entry = all || !names.length;
      for (const imported of names) {
        const files = known?.get(imported);
        if (!files || files.length > 2) entry = true;
        else for (const provider of files) if (provider !== file) addImport(provider, typeNames.includes(imported));
      }
      const main = entry ? within(pkg.dir, target ?? (rest ? "." + rest : "index")) : undefined;
      if (main && main !== file) addImport(main, typeOnly);
      // A second import of the same file adds no link and still counts as found.
      if (tally && (deps.size > before || main || names.some(n => known?.get(n)?.length))) tally.workspaceFound++;
    }
    for (const key of facts.uses) for (const provider of providers.get(key) ?? []) {
      if (file !== provider && !deps.has(provider)) deps.set(provider, key);
    }
    return { path: file, hash, symbols: facts.symbols, imports: [...deps].map(([path, via]) =>
      ({path, via, ...(types.has(path) ? {typeOnly: true as const} : {})})) };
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
