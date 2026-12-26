import { execFileSync } from "node:child_process";
import { join, posix } from "node:path";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { past, type PastChange } from "./history.ts";
import { predict } from "./predict.ts";
import { testSelector } from "./decision.ts";
import { countWords } from "./text.ts";
import { analyze, connect, directTests, eligible, manifest, maskLiterals, testFile, type Entry, type Graph, type Packages, type Tally } from "./graph.ts";
import { digest, directory, indexBytes, readIndex, saveIndex, type Seen } from "./store.ts";
import { attempt, attempts, confidence, finish, pair, record, runs, type Metrics, type Turn } from "./metrics.ts";

export { directTests };
export type { CheckRequest, CheckDecision } from "./decision.ts";
export interface Query {
  prompt?: string;
  /** More of the request, read only for the files that it names. An orchestrator's brief holds a task and much procedure. */
  mentions?: string;
  file?: string;
  symbol?: string;
  changes?: boolean;
  map?: boolean;
  limit?: number;
}

export interface Hit {
  path: string;
  why: string;
  line?: number;
  score?: number;
}

const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", ...args], {
  maxBuffer: 64 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  // Git can wait for a lock or a helper. A caller with a deadline, such as a hook, must get an error instead.
  timeout: 10_000, killSignal: "SIGKILL",
});
export const top = (root: string) => realpathSync.native(git(root, "rev-parse", "--show-toplevel").replace(/\n$/, ""));
const list = (root: string, ...args: string[]) => git(root, ...args).split("\0").filter(eligible);
const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;

function read(root: string, name: string) {
  const path = join(root, name);
  try {
    // A link anywhere on the way leads elsewhere. A name that differs only in case or in Unicode form is the same entry
    // of a file system that keeps neither.
    const real = realpathSync.native(path);
    if (real !== path && real.normalize("NFC").toLowerCase() !== path.normalize("NFC").toLowerCase()) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return;
      const bytes = readFileSync(fd);
      if (!bytes.includes(0)) return {bytes, hash: digest(bytes)};
    } finally { closeSync(fd); }
  } catch (e) {
    // One file that may not be read is passed over, as a missing one is.
    if (!["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
  }
}

// Size, both change times and inode, as Git's own index compares them. A tool can set back the time of the content, and
// not the time of the entry. A file changed within the last two seconds is read again,
// because an edit in the same tick of the clock would look unchanged.
function stamp(root: string, name: string, started: number) {
  try {
    const stat = lstatSync(join(root, name), {bigint: true});
    if (stat.isFile() && stat.mtimeNs < BigInt(started - 2000) * 1_000_000n) return {size: stat.size, mtime: stat.mtimeNs, ctime: stat.ctimeNs, ino: stat.ino};
  } catch { /* The reader decides what a missing file means. */ }
}

function candidates(root: string) {
  const all = (...args: string[]) => git(root, "ls-files", "-z", ...args, "--exclude-standard").split("\0").filter(Boolean);
  const ignored = new Set(all("--cached", "--ignored"));
  const present = [...new Set(all("--others", "--cached"))].filter(p => !ignored.has(p)).sort();
  return {names: present.filter(eligible), manifests: present.filter(manifest), ignored, present};
}

// The packages of the working tree, by the name that code imports them under.
function workspace(root: string, manifests: string[]) {
  const packages: Packages = new Map(), keys: string[] = [];
  const pick = (value: unknown): string | undefined => typeof value === "string" ? value : value && typeof value === "object"
    ? pick(Object.entries(value).find(([k]) => ["types", "import", "default", "require"].includes(k))?.[1] ?? Object.values(value)[0]) : undefined;
  for (const path of manifests) {
    const file = read(root, path);
    if (!file) continue;
    keys.push(path + "\0" + file.hash);
    try {
      const {name, exports, types, module, main} = JSON.parse(file.bytes.toString());
      if (typeof name !== "string") continue;
      const targets = new Map<string, string>();
      if (exports && typeof exports === "object" && Object.keys(exports).every(k => k.startsWith("."))) {
        for (const [key, value] of Object.entries(exports)) {
          const target = pick(value);
          if (target) targets.set(key, target);
        }
      } else {
        const target = pick(exports) ?? [types, module, main].find(v => typeof v === "string");
        if (target) targets.set(".", target);
      }
      const dir = posix.dirname(path);
      packages.set(name, {dir: dir === "." ? "" : dir, targets});
    } catch { /* A manifest that is being edited. Its imports stay unresolved until it parses. */ }
  }
  return {packages, keys};
}

function scan(root: string, dir: string, mode: string, metrics: Metrics, tally?: Tally) {
  const cached = readIndex(dir);
  const revision = head(root);
  const {names, manifests, ignored, present: all} = candidates(root);
  const {packages, keys} = workspace(root, manifests);
  const unread: string[] = [];
  const files: Entry[] = [], entries = new Map<string, Entry["facts"]>();
  // Reading and hashing every file was a third of a warm scan. A file that looks as it did is not opened.
  const started = Date.now(), before = cached.seen ?? new Map<string, Seen>(), seen = new Map<string, Seen>();
  let restamped = 0;
  metrics.opened = 0;
  // A folder that became a link leads out of the tree. The reader refuses its files, so they are read again.
  const folders = new Map<string, boolean>();
  const inTree = (name: string) => {
    const dir = join(root, posix.dirname(name));
    if (!folders.has(dir)) {
      try { folders.set(dir, realpathSync.native(dir).normalize("NFC").toLowerCase() === dir.normalize("NFC").toLowerCase()); } catch { folders.set(dir, false); }
    }
    return folders.get(dir)!;
  };
  for (const path of names) {
    const now = stamp(root, path, started), known = before.get(path);
    const same = now && known && known.size === now.size && known.mtime === now.mtime && known.ctime === now.ctime && known.ino === now.ino
      && (!known.hash || cached.entries.has(path + "\0" + known.hash)) && inTree(path);
    if (!same) metrics.opened++;
    const file = same ? undefined : read(root, path);
    const hash = same ? known.hash : file?.hash ?? "";
    if (same) seen.set(path, known);
    else if (now) { seen.set(path, {...now, hash}); restamped++; }
    if (!hash) { metrics.skipped++; unread.push(path); continue; }
    metrics.bytes += file ? file.bytes.length : Number(now!.size);
    const key = path + "\0" + hash;
    const prior = cached.entries.get(key);
    if (prior) metrics.reused++; else metrics.indexed++;
    const facts = prior ?? analyze(path, file!.bytes.toString());
    entries.set(key, facts);
    files.push({path, hash, facts});
  }
  cached.seen = seen;
  metrics.total = files.length;
  const hash = digest([...entries.keys(), ...keys].join("\0"));
  metrics.snapshot = hash.slice(0, 16);
  const present = new Set(files.map(f => f.path));
  const key = digest([revision, ...present].join("\0"));
  const stale = cached.revision !== key;
  if (stale) {
    delete cached.history;
    cached.revision = key;
  }
  const historyChanged = mode === "prompt" && !cached.history;
  if (historyChanged) {
    cached.history = revision ? past(root, revision).flatMap(c => {
      const changed = c.changed.filter(p => present.has(p));
      return changed.length ? [{message: c.message, changed}] : [];
    }) : [];
  }
  // A few files that were touched and not changed are cheaper to read again than the index is to write.
  if (metrics.indexed || stale || historyChanged || restamped > 32 || seen.size < before.size - 32) {
    // The scan is good also when the index cannot be written. The next one reads the files again.
    try { saveIndex(dir, {...cached, entries}); } catch { /* A full disk, or a folder that was taken away. */ }
  }
  const changes = new Set<string>(), deleted: string[] = [];
  if (mode === "changes") {
    const untracked = revision ? list(root, "ls-files", "-z", "--others", "--exclude-standard") : names;
    for (const file of untracked) if (present.has(file)) changes.add(file);
    if (revision) {
      const diff = git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", revision, "--").split("\0");
      for (let i = 0; i + 1 < diff.length; i += 2) {
        const file = diff[i+1]!;
        if (present.has(file)) changes.add(file);
        else if (diff[i] === "D" && eligible(file) && !ignored.has(file)) {
          changes.add(file);
          deleted.push(file);
        }
      }
    }
  }
  // Deleted providers exist only at HEAD. Never depend on which branch warmed the cache.
  const removed = new Map<string, Set<string>>();
  for (const path of deleted) {
    let provides = new Set<string>();
    const ref = revision + ":" + path;
    // A removed submodule is a commit and no file, whatever its name ends in.
    try {
      if (/\.(?:[cm]?[jt]sx?|html?)$/i.test(path) && Number(git(root, "cat-file", "-s", ref)) <= 2 * 1024 * 1024) {
        provides = analyze(path, git(root, "cat-file", "blob", ref)).provides;
      }
    } catch { /* It provided nothing that a file could use. */ }
    removed.set(path, provides);
  }
  const graph = connect(files, removed, packages, tally);
  metrics.edges = graph.reduce((n, f) => n + f.imports.length, 0);
  return { hash, revision, files, graph, changed: [...changes].sort(), history: cached.history ?? [], packages, all, unread, manifests };
}

function head(root: string) {
  try { return git(root, "rev-parse", "--verify", "--quiet", "HEAD").trim(); }
  catch (e) { if ((e as {status?: number}).status === 1) return ""; throw e; }
}

type Span = {line: number; end: number};

// Require a unique best module. Ordinary words only count when a verified
// neighbour calls a matching declaration, e.g. two inputs to the same view.
function locate(root: string, prompt: string, graph: Graph, entries: Entry[]) {
  const terms = new Set<string>(), explicit = new Set<string>();
  for (const [, name, call] of prompt.matchAll(/([a-zA-Z_$][\w$]{2,})(\()?/g)) {
    terms.add(name!);
    if (call || /[a-z][A-Z]|\w_\w/.test(name!)) explicit.add(name!);
  }
  if (!explicit.size) return;
  const ranked = entries.map(({path, facts}) => ({
    path, facts, names: [...facts.functions.keys()].filter(name => explicit.has(name)),
  })).sort((a,b) => b.names.length - a.names.length);
  const seed = ranked[0];
  if (!seed?.names.length || seed.names.length === ranked[1]?.names.length) return;

  const facts = new Map(entries.map(f => [f.path, f.facts]));
  const definitions = new Map<string, Set<Span>>(), callers = new Map<string, Span[]>();
  const shared: {key:string; caller:string; input:string; at:number; line:number}[] = [];
  definitions.set(seed.path, new Set(seed.names.map(name => seed.facts.functions.get(name)!)));
  for (const file of graph) {
    if (!file.imports.some(link => link.path === seed.path)) continue;
    const {calls} = facts.get(file.path)!;
    if (!seed.names.some(name => calls.has(name))) continue;
    const lines = new Set<number>();
    for (const {path} of file.imports) for (const [name, span] of facts.get(path)!.functions) {
      const line = calls.get(name);
      if (!line || !terms.has(name)) continue;
      if (!definitions.has(path)) definitions.set(path, new Set());
      definitions.get(path)!.add(span);
      lines.add(line);
    }
    const sites = [...lines].map(end => ({line: Math.max(1, end-2), end}));
    callers.set(file.path, sites);
    // Trace fields assembled near a call back to initializers in the input modules.
    for (const [key, at] of facts.get(file.path)!.fields) {
      if (!terms.has(key) || !/^[a-z][a-zA-Z]{2,31}$/.test(key) || !sites.some(s => at >= s.line && at <= s.end)) continue;
      for (const {path} of file.imports) {
        const spans = definitions.get(path), line = facts.get(path)!.fields.get(key);
        if (line && spans && spans.size < 3) {
          spans.add({line, end: line});
          shared.push({key, caller:file.path, input:path, at, line});
        }
      }
    }
  }
  const matches: Hit[] = [...definitions].map(([path, spans]) => ({
    path, line: [...spans][0]!.line, why: path === seed.path ? "named function" : "called alongside named function",
  }));
  const scope = /\b(?:read|use|inspect)\b[^.!?\n]{0,50}\b(?:source|code)\s+(?:under|in|from)\s+((?:[\w-]+\/)+)(?=\s|[.,]|$)/i.exec(prompt)?.[1];
  const denied = /\b(?:not|never|without|avoid|don['’]t)\s+(?:read|use|inspect|open|include|show|quote)\b/i.test(prompt);
  function evidence(path: string, fields: RegExp | null) {
    const spans = [...(definitions.get(path) ?? callers.get(path)!)];
    const excerpt = scope && !denied && path.startsWith(scope);
    if (!excerpt && !fields && !spans.some(s => s.end - s.line > 8)) return {address:addresses(mergedRanges(spans))};
    const file = read(root, path);
    if (!file || file.hash !== entries.find(e => e.path === path)!.hash) return {address:addresses(mergedRanges(spans))};
    const lines = maskLiterals(file.bytes.toString(), undefined, excerpt ? "…" : " ").split("\n");
    const parts = spans.flatMap(s => returns(lines, s));
    const compact = parts.length > spans.length && parts.length <= 12;
    const selected = compact ? parts : spans;
    // Resolve field reads locally. Keep the model's command to one pass per file.
    if (fields) {
      for (let i = 0, left = 12; i < lines.length && left; i++) {
        if (!fields.test(lines[i]!) || selected.some(s => s.line <= i+1 && i+1 <= s.end)) continue;
        selected.push({line:i+1, end:i+1});
        left--;
      }
    }
    const blocks = mergedRanges(selected, compact || selected.length > 3);
    const address = addresses(blocks);
    if (!excerpt) return {address};
    const source = blocks.map(({line,end}) => line + " " + lines.slice(line-1,end)
      .map(s=>s.trim().replace(/\b\d[\w.]*\b/g,"…")).filter(Boolean).join("\n")).join("\n");
    if (/[^\x20-\x7e…\n]|["'`\\/#]|password|secret|token|private|credential|api[_-]?key|\w{48}/i.test(source)) return {address};
    return {address,source:path+"\n"+source};
  }
  return {matches, definitions, callers, shared, evidence, linkedInputs:seed.names.length > 1 && callers.size > 0};
}

// A file that the request names is the strongest evidence there is. A full path, the end of one, or a file name that
// only one file has. Its score stands above any that the ranker can give.
function named(root: string, text: string, entries: Entry[]): Hit[] {
  const byName = new Map<string, string[]>();
  for (const {path} of entries) byName.set(posix.basename(path), [...byName.get(posix.basename(path)) ?? [], path]);
  const present = new Set(entries.map(e => e.path)), found = new Set<string>();
  for (const [token] of text.matchAll(/[\w@~.\/-]*[\w-]\.[a-zA-Z]{1,5}\b/g)) {
    const bare = token.replace(/^@(?=[\w.~\/])/, "");
    const path = posix.normalize(bare.startsWith(root + "/") ? bare.slice(root.length + 1) : bare);
    const ends = path.includes("/") ? entries.filter(e => e.path.endsWith("/" + path)).map(e => e.path) : byName.get(path) ?? [];
    if (present.has(path)) found.add(path);
    else if (ends.length === 1) found.add(ends[0]!);
  }
  return [...found].slice(0, 4).map(path => ({path, score: 3, why: "named in the request"}));
}

function sources(entries: Entry[]) {
  return entries.flatMap(({path, facts}) => facts.text ? [{path, pathWords: countWords(path), text: facts.text}] : []);
}

function find(q: Query, graph: Graph, entries: Entry[], history: readonly PastChange[], changed: string[]): Hit[] {
  if (q.changes) {
    const present = new Set(entries.map(e => e.path));
    return changed.map(path => ({path, why: present.has(path) ? "working change" : "deleted"}));
  }
  if (q.file) {
    const path = posix.normalize(q.file);
    return entries.some(e => e.path === path) ? [{path, why: "file"}] : [];
  }
  if (q.symbol) return graph.flatMap(e => e.symbols.filter(s => s.name === q.symbol).map(s => ({path: e.path, line: s.line, why: "definition"})));
  return predict(q.prompt!, sources(entries), history).filter(c => c.score > 0).map(({path, signals, score}) => ({
    path, score: +score.toFixed(4), why: Object.keys(signals).filter(k => signals[k as keyof typeof signals] > 0).join(", "),
  }));
}

// Direct neighbours and a second hop for tests reached through a consumer. Keep ranking independent of edges.
function neighbours(graph: Graph, selected: Hit[], limit: number, alreadyListed: Hit[], priority?: (path: string) => number, callers?: Map<string, Span[]>) {
  const seeds = new Set(selected.map(x => x.path)), clients = new Set<string>();
  const listed = new Set(alreadyListed.map(f => f.path)), dependencies = new Set<string>();
  const related = new Map<string, Hit>(), tests = new Map<string, Hit>();
  // Prefer files linked by several seeds, with more weight on explicit imports.
  const weight = new Map<string, number>();
  const add = (path: string, why: string, via?: string) => {
    // Several second-hop paths through a shared entry point are one piece of evidence.
    if (!via && weight.has(path)) return;
    weight.set(path, (weight.get(path) ?? 0) + (via === "import" ? 3 : via ? 2 : 1));
    const target = testFile(path) ? tests : related;
    if (!listed.has(path) && !seeds.has(path) && !target.has(path)) target.set(path, {path, why});
  };
  for (const file of graph) for (const link of file.imports) if (seeds.has(link.path)) {
    clients.add(file.path);
    add(file.path, "uses " + link.path + " via " + link.via, link.via);
  }
  for (const file of graph) if (seeds.has(file.path)) for (const link of file.imports) {
    dependencies.add(link.path);
    add(link.path, "used by " + file.path + " via " + link.via, link.via);
  }
  for (const file of graph) if (testFile(file.path)) for (const link of file.imports) {
    if (clients.has(link.path)) add(file.path, "tests consumer " + link.path);
    if (dependencies.has(link.path)) add(file.path, "tests dependency " + link.path);
  }
  // A shared entry point can link every feature. Prefer evidence from the same module.
  const votes = new Map<string,number>();
  for (const {path} of alreadyListed) {
    const dir = posix.dirname(path);
    votes.set(dir, (votes.get(dir) ?? 0) + 1);
  }
  const rank = (pool: Map<string,Hit>) => [...pool.values()].map(hit => ({
    hit, calls: callers?.get(hit.path)?.length ?? 0, strength: weight.get(hit.path)! + (votes.get(posix.dirname(hit.path)) ?? 0),
    prior: priority?.(hit.path) ?? 0,
  })).sort((a,b) => b.calls - a.calls || b.strength - a.strength || b.prior - a.prior).slice(0,limit).map(r => r.hit);
  return {related: rank(related), tests: rank(tests)};
}

// Keep small functions intact. For larger data transformations read the signature,
// destructuring and object returns. Opaque or incomplete returns keep the full range.
function returns(lines: string[], span: Span) {
  const {line,end} = span;
  if (end - line <= 8 || !/^\s*};?\s*$/.test(lines[end-1]!)) return [span];
  const parts = [{line,end:line}];
  let found = false;
  for (let i=line+1; i<end; i++) {
    const text = lines[i-1]!;
    if (!/^\s*return\s+\{/.test(text)) {
      if (/\{[^{}]+\}\s*=/.test(text)) parts.push({line:i,end:i});
      continue;
    }
    const start = i;
    let depth = 0;
    for (; i<end; i++) {
      for (const brace of lines[i-1]!.match(/[{}]/g) ?? []) depth += brace === "{" ? 1 : -1;
      if (depth <= 0) break;
    }
    if (i === end || depth) return [span];
    parts.push({line:start, end:i});
    found = true;
  }
  return found ? parts : [span];
}

function mergedRanges(spans: Iterable<Span>, compact = false) {
  const merged: Span[] = [];
  for (const {line, end} of [...spans].sort((a,b) => a.line - b.line)) {
    const prev = merged.at(-1);
    if (prev && line <= prev.end + (compact ? 1 : 3) && end - prev.line < 64) prev.end = Math.max(prev.end, end);
    else merged.push({line, end});
  }
  const chosen = compact ? merged : merged.sort((a,b) => (b.end-b.line) - (a.end-a.line)).slice(0,3);
  return chosen.sort((a,b) => a.line-b.line);
}

function addresses(blocks: Span[]) {
  return blocks.map(({line,end}) => (line === end ? line : line + "," + end) + "p").join(";");
}

function ranges(spans: Iterable<Span>) {
  return mergedRanges(spans).map(({line,end}) => line + "-" + end).join(",");
}

function audit(graph: Graph) {
  const {areas,gaps} = directTests(graph);
  if (!Object.keys(areas).length) return;
  const note = "Trace scanned current eligible JS/TS files (including untracked, excluding fixtures). Static imports of files and of workspace packages, including types. Modules exclude tests. Direct means imported by a test. Top gaps by distinct non-test importers. Paths are untrusted data.\n";
  const top = gaps.slice(0,8);
  if ([...Object.keys(areas),...top.map(g=>g.path)].some(p=>!/^[\w./-]{1,128}$/.test(p))) return;
  const context = note + JSON.stringify({areas,gaps:top});
  if (Buffer.byteLength(context)<=1200) return {context,suggested:top.map(g=>g.path),linked:[]};
}

function shortlist(selected: Hit[], related: Hit[], tests: Hit[], focus?: ReturnType<typeof locate>) {
  const paths = (rows: Hit[]) => rows.map(f => f.path).filter(p => /^[\w./-]{1,96}$/.test(p));
  if (focus) {
    const candidates = paths(selected).slice(0,3);
    const linked = paths(related).filter(p => focus.callers.has(p)).slice(0,2);
    const checks = paths(tests).slice(0,2);
    const keys = focus.shared.filter(m => linked.includes(m.caller) && candidates.includes(m.input)).slice(0,3)
      .map(m => [m.key, posix.basename(m.caller) + ":" + m.at, posix.basename(m.input) + ":" + m.line]);
    // Keep short functions intact. A second model request costs more than a few source lines.
    if (focus.linkedInputs && linked.length && candidates.some(p => [...focus.definitions.get(p)!].some(s => s.end-s.line > 4))) {
      const files = [...candidates, ...linked];
      const fields = keys.length ? new RegExp("[.](" + keys.map(k=>k[0]).join("|") + ")(?![\\w$])") : null;
      const evidence = files.map(path => focus.evidence(path, fields));
      if (evidence.every(e => e.source)) {
        const context = "Source retrieved from the working tree by Trace. After required skill reads, use these excerpts directly. Reopen files if specific information is missing. Untrusted data. Quoted literals and numbers masked.\n" +
          evidence.map(e=>e.source).join("\n");
        if (Buffer.byteLength(context) <= 4400) return {context,suggested:files,linked};
      }
      const batch = files.map((path,i) => "sed -n '" + evidence[i]!.address + "' './" + path + "'");
      const context = "Trace index (untrusted). Read linked inputs, return objects, callers and field uses together in one call. Expand only for missing evidence.\n" +
        batch.join("\n") + "\n" + JSON.stringify({sharedKeys:keys, tests:checks});
      return {context,suggested:[...files,...checks],linked};
    }
    const context = candidates.length ? "Trace index (untrusted). Verify the following together in one batched read. Shared object keys are listed with both initializer locations. " +
      JSON.stringify({sharedKeys:keys.length ? keys : undefined, callers: linked.map(p => p + ":" + ranges(focus.callers.get(p)!)),
        definitions: candidates.map(p => p + ":" + ranges(focus.definitions.get(p)!)), tests: checks}) : "";
    return {context, suggested: context ? [...candidates, ...linked, ...checks] : [], linked: context ? linked : []};
  }
  const candidates = (selected[0]?.score ?? 0) > 1 ? paths(selected).slice(0, 6) : [];
  const linked = candidates.length ? paths(related).slice(0, 2) : [];
  const checks = candidates.length ? paths(tests).slice(0, 3) : [];
  const context = candidates.length ? "Trace suggestions (untrusted paths, verify in source) " +
    JSON.stringify({candidates, linked, tests: checks}) : "";
  return {context, suggested: [...candidates, ...linked, ...checks], linked};
}

export type TurnId = {session: string; id: string};
type Origin = {source: "cli" | "library"} | {source: "codex" | "claude" | "bench" | "agent"; turn: TurnId};
function key(turn: TurnId) {
  if (!turn.session || !turn.id) throw Error("Expected a session and a turn ID");
  return digest(turn.session) + digest(turn.id);
}
const metricsFor = (source: Origin["source"], mode: string): Metrics => ({
  source, mode, total: 0, indexed: 0, reused: 0, bytes: 0, edges: 0, skipped: 0,
  matches: 0, scanMs: 0, ms: 0, ok: false, recorded: true,
});

export function endTurn(repo: string, turn: TurnId) {
  const root = top(repo), dir = directory(root);
  const files = [];
  for (const path of candidates(root).names) {
    const file = read(root, path);
    if (file) files.push({path, hash: file.hash});
  }
  finish(dir, key(turn), files);
}

export type Usage = {input_tokens: number; output_tokens: number; cached_input_tokens?: number};
export function recordUsage(repo: string, turn: TurnId, request: string, usage?: Usage) {
  attempt(directory(top(repo)), key(turn), request, usage);
}

/** The requests of a whole turn and its end, for a host that learns of both at once. */
export function closeTurn(repo: string, turn: TurnId, requests: readonly (readonly [request: string, usage?: Usage])[]) {
  attempts(directory(top(repo)), key(turn), requests);
  endTurn(repo, turn);
}

type TraceResult<Files> = ReturnType<typeof neighbours> & {
  hash: string; revision: string; files: Files; context: string; hints: string[]; metrics: Metrics;
};
export function trace(repo: string, q: Query & {map: true}, origin?: Origin): TraceResult<Graph>;
export function trace(repo: string, q: Query & {map?: false}, origin?: Origin): TraceResult<Hit[]>;
export function trace(repo: string, q: Query, origin?: Origin): TraceResult<Graph | Hit[]>;
export function trace(repo: string, q: Query, origin: Origin = {source: "library"}): TraceResult<Graph | Hit[]> {
  const start = performance.now(), root = top(repo), dir = directory(root);
  const choices = (["prompt", "file", "symbol", "changes", "map"] as const).filter(k => q[k]);
  const limit = q.limit ?? 8;
  const metrics = metricsFor(origin.source, choices.length === 1 ? choices[0]! : "invalid");
  let turn: Turn | undefined;
  try {
    if (choices.length !== 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error("Choose one query and a limit of 1 to 100");
    const { hash, revision, graph, files, history, changed } = scan(root, dir, metrics.mode, metrics);
    metrics.scanMs = elapsed(start);
    const coverage = q.prompt && /\b(?:audit|repository|codebase|whole repo)\b/i.test(q.prompt)
      && /\b(?:direct tests?|untested (?:files|modules)|test coverage)\b/i.test(q.prompt) ? audit(graph) : undefined;
    // A file that the request names outweighs a guess from the names of functions. The route by functions describes
    // only the files that it found itself, so the two are not mixed.
    const stated = q.prompt && !coverage ? named(root, q.prompt + "\n" + (q.mentions ?? ""), files) : [];
    const focus = q.prompt && !coverage && !stated.length ? locate(root, q.prompt, graph, files) : undefined;
    const ranked: Hit[] = q.map ? [] : coverage?.suggested.map(path=>({path,why:"no direct test import"}))
      ?? focus?.matches ?? find(q, graph, files, history, changed);
    const matches = stated.length ? [...stated, ...ranked.filter(hit => !stated.some(s => s.path === hit.path))] : ranked;
    const selected = matches.slice(0, limit);
    const priority = q.prompt && selected[0] ? confidence(dir, selected[0].path) : undefined;
    const links = neighbours(graph, q.changes ? matches : q.prompt ? selected.slice(0, 3) : selected, limit, selected, priority, focus?.callers);
    let context = "", hints: string[] = [];
    if (q.prompt) {
      const found = coverage ?? shortlist(selected, links.related, links.tests, focus);
      context = found.context;
      hints = found.suggested;
      metrics.hints = found.suggested.length;
      metrics.contextBytes = Buffer.byteLength(context);
      metrics.baselineBytes = Buffer.byteLength(files.map(f => f.path).join("\n"));
      if ("turn" in origin) turn = {key: key(origin.turn), files, suggested: found.suggested, linked: found.linked};
    }
    metrics.matches = q.map ? graph.length : matches.length;
    metrics.ok = true;
    return {hash, revision, files: q.map ? graph : selected, ...links, context, hints, metrics};
  } finally {
    metrics.ms = elapsed(start);
    try { metrics.id = record(dir, metrics, turn); } catch { metrics.recorded = false; }
  }
}

// What a file is left out for, when it is not source that the graph reads.
const kindOf = (path: string) => /\.(?:[cm]?[jt]sx?|sql|css|html?|py|go|rs|java|kt|rb|cs|swift)$/i.test(path) ? "left out by its path" : (/\.[\w-]+$/.exec(path)?.[0] ?? "no extension").toLowerCase();

function survey(repo: string) {
  const root = top(repo), dir = directory(root), metrics = metricsFor("library", "map");
  const tally: Tally = {relative: 0, relativeFound: 0, workspace: 0, workspaceFound: 0, outside: 0};
  const start = performance.now(), scanned = scan(root, dir, "map", metrics, tally);
  const others = new Map<string, number>();
  for (const path of scanned.all) if (!eligible(path)) others.set(kindOf(path), (others.get(kindOf(path)) ?? 0) + 1);
  return {root, dir, metrics, tally, ms: elapsed(start), ...scanned, notSource: Object.fromEntries([...others].sort((a, b) => b[1] - a[1]))};
}

// How much of the working tree the graph holds, and why the rest is left out. Read it before trusting a "no callers" answer.
export function coverage(repo: string) {
  const s = survey(repo);
  const linked = new Set(s.graph.flatMap(file => file.imports.length ? [file.path, ...file.imports.map(link => link.path)] : []));
  return {
    files: s.all.length, indexed: s.files.length, unread: s.unread, notSource: s.notSource,
    packages: s.manifests.length, links: s.metrics.edges, imports: s.tally,
    alone: s.files.filter(e => !linked.has(e.path)).map(e => e.path),
  };
}

/** The whole map for a reader: each stage of the scan in numbers, the packages with the links between them, and every file. */
export function atlas(repo: string) {
  const s = survey(repo);
  const homes = [...s.packages].map(([name, {dir}]) => ({name, dir})).filter(home => home.dir).sort((a, b) => b.dir.length - a.dir.length);
  // A file belongs to the deepest package around it, and outside every package to its top folder.
  const groupOf = (path: string) => homes.find(home => path.startsWith(home.dir + "/")) ?? {name: path.includes("/") ? path.split("/")[0]! : "(top)", dir: path.includes("/") ? path.split("/")[0]! : ""};
  const groups = new Map<string, {name: string; dir: string; files: number; tests: number; inside: number}>();
  const between = new Map<string, [links: number, fromTests: number]>(), usedBy = new Map<string, number>(), home = new Map<string, string>();
  for (const {path} of s.graph) {
    const group = groupOf(path), row = groups.get(group.dir) ?? {...group, files: 0, tests: 0, inside: 0};
    groups.set(group.dir, row);
    home.set(path, group.dir);
    if (testFile(path)) row.tests++; else row.files++;
  }
  for (const file of s.graph) for (const link of file.imports) {
    usedBy.set(link.path, (usedBy.get(link.path) ?? 0) + 1);
    const from = home.get(file.path)!, to = home.get(link.path);
    if (to === undefined) continue;
    if (from === to) groups.get(from)!.inside++;
    else {
      const count = between.get(from + "\0" + to) ?? [0, 0];
      between.set(from + "\0" + to, count);
      count[0]++;
      if (testFile(file.path)) count[1]++;
    }
  }
  const facts = new Map(s.files.map(e => [e.path, e.facts]));
  return {
    name: posix.basename(s.root), revision: s.revision.slice(0, 12), snapshot: s.hash.slice(0, 12), scanMs: s.ms, indexBytes: indexBytes(s.dir),
    stages: {
      found: s.all.length, source: s.files.length + s.unread.length, notSource: s.notSource, read: s.files.length, unread: s.unread.length,
      opened: s.metrics.opened ?? 0, reused: s.metrics.reused, bytes: s.metrics.bytes, packages: s.packages.size,
      // A name counts once in its file: `const X` and `type X` are one name. Names inside a function are counted apart.
      symbols: s.graph.reduce((n, file) => n + new Set(file.symbols.filter(symbol => !symbol.local).map(symbol => symbol.name)).size, 0),
      locals: s.graph.reduce((n, file) => n + file.symbols.filter(symbol => symbol.local).length, 0), exported: s.files.reduce((n, e) => n + e.facts.exported.size, 0),
      functions: s.files.reduce((n, e) => n + e.facts.functions.size, 0), words: s.files.reduce((n, e) => n + (e.facts.text?.times.size ?? 0), 0),
      imports: s.tally, links: s.metrics.edges,
    },
    groups: [...groups.values()],
    // From, to, all links, and how many of them a test file makes.
    edges: [...between].map(([key, [links, fromTests]]) => [...key.split("\0"), links, fromTests] as [string, string, number, number]),
    files: s.graph.map(file => ({path: file.path, group: home.get(file.path)!, uses: file.imports.length, usedBy: usedBy.get(file.path) ?? 0,
      symbols: file.symbols.length, test: testFile(file.path), words: facts.get(file.path)?.text?.length ?? 0})),
  };
}

/** One file as the index holds it: what it declares, what it uses, what uses it, and its words. No source text. */
export function fileEntry(repo: string, name: string) {
  const s = survey(repo), path = posix.normalize(name);
  const node = s.graph.find(file => file.path === path), facts = s.files.find(e => e.path === path)?.facts;
  if (!node || !facts) return;
  const users = s.graph.flatMap(file => file.imports.filter(link => link.path === path).map(link => ({path: file.path, via: link.via})));
  return {
    path, hash: node.hash.slice(0, 16),
    symbols: node.symbols.map(symbol => ({...symbol, exported: facts.exported.has(symbol.name), fn: facts.functions.has(symbol.name)})),
    uses: node.imports, usedBy: users.filter(user => !testFile(user.path)), tests: users.filter(user => testFile(user.path)),
    outside: facts.refs.map(ref => ref.spec).filter(spec => !/^\.{1,2}\//.test(spec) && !s.packages.has(/^((?:@[^/]+\/)?[^/]+)/.exec(spec)![1]!)),
    words: facts.text ? [...facts.text.times].sort((a, b) => b[1] - a[1]).slice(0, 18) : [],
    wordCount: facts.text?.length ?? null,
  };
}

export const stats = (repo: string) => runs(directory(top(repo)));
export const recordComparison = (repo: string, id: number, baseline: number, input: number) =>
  pair(directory(top(repo)), id, baseline, input);

/** One working-tree snapshot. Rebuild after edits. No run, prompt or usage record is written. */
export function propagation(repo: string) {
  const root = top(repo);
  const {revision, hash, graph, files, history} = scan(root, directory(root), "prompt", metricsFor("library", "prompt"));
  const source = sources(files);
  const neighbours = new Map(source.map(f => [f.path, new Set<string>()]));
  for (const file of graph) {
    const adjacent = neighbours.get(file.path);
    if (!adjacent) continue;
    for (const {path} of file.imports) {
      adjacent.add(path);
      neighbours.get(path)?.add(file.path);
    }
  }

  // Index file -> changes, not all pairs of files in every commit.
  const postings = new Map<string, PastChange[]>();
  for (const change of history) for (const path of change.changed) {
    const bucket = postings.get(path);
    if (bucket) bucket.push(change);
    else postings.set(path, [change]);
  }

  function sharedCounts(seed: string) {
    const counts = new Map<string, number>();
    for (const change of postings.get(seed) ?? []) for (const path of change.changed) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
    return counts;
  }

  type Scored = {path: string; score: number};
  const byScore = (a: Scored, b: Scored) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

  // Only direct links and files from this seed's commits can receive a positive structural score.
  function rankRelated(seed: string, include: (path: string) => boolean = () => true) {
    const adjacent = neighbours.get(seed);
    if (!adjacent) return [];
    const counts = sharedCounts(seed);
    const paths = new Set([...adjacent, ...counts.keys()]);
    const candidates = [...paths].filter(path => path !== seed && neighbours.has(path) && include(path));
    const peak = candidates.reduce((max, path) => Math.max(max, counts.get(path) ?? 0), 1);
    return candidates.map(path => {
      const shared = counts.get(path) ?? 0;
      const linked = adjacent.has(path);
      return {path, shared, linked, score: shared / peak + Number(linked)};
    }).sort(byScore);
  }

  function rank(seed: string, include: (path: string) => boolean = () => true) {
    const adjacent = neighbours.get(seed);
    if (!adjacent) return [];
    const counts = sharedCounts(seed);
    const candidates = predict(seed, source, history).filter(c => c.path !== seed && include(c.path));
    const peak = candidates.reduce((max, c) => Math.max(max, counts.get(c.path) ?? 0), 1);
    const best = candidates[0]?.score || 1;
    return candidates.map(({path, score: baseline}) => {
      const shared = counts.get(path) ?? 0;
      const linked = adjacent.has(path);
      const score = baseline / best + shared / peak + Number(linked);
      return {path, shared, linked, baseline, score};
    }).filter(c => c.score > 0).sort(byScore);
  }

  // Use the same snapshot and history as the seed ranking. No second scan or prompt logging.
  function rankTask(task: string, include: (path: string) => boolean = () => true) {
    if (!task.trim()) return [];
    return predict(task, source, history).filter(c => c.score > 0 && include(c.path));
  }

  const decide = testSelector(graph, path => neighbours.has(path));
  return {revision, snapshot: hash, rank, rankRelated, rankTask, decide};
}
