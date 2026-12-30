// Every run of every agent, as sizes and times: what each model request read and wrote, and what each tool call was for.
//
// The transcripts that Claude Code and Codex keep are the source. No hook of Claude Code reports token use, and it deletes
// old transcripts. One database holds all projects of this computer. It keeps sizes, times and kinds of call. It never
// keeps a prompt, an answer, a command or the output of a tool. The paths that a run opened, the names that it searched
// for and its skills are kept as digests: see `safe.ts`.
//
//   files     how far each transcript was read, so the next reading starts there
//   runs      one conversation, or one helper that a conversation started
//   requests  one request to the model. A transcript has several lines for it, and a copied session has it again:
//             its own id makes it one row
//   calls     one tool call, with its phase, how long it took and how many characters came back
//   trails    the paths that a call named, the names that it searched for and the skill that it ran, in order
//   marks     for each request its working tree, what it wrote to the cache for an hour, and if a wait lost the cache
//   commits   the commits that a call made, with the tasks that their messages name
// The last two came later and stand apart, so an older version of Trace can still write to the same store.
import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { directory } from "./store.ts";
import * as safe from "./safe.ts";
import { toolTime, type ToolTiming, type TimeWindow } from "./toolTime.ts";
import { COMMITS, gitTrees, places, price, scripts, tasks } from "./work.ts";

// A transcript grows to hundreds of megabytes, more than one string can hold. It is read in pieces, a line at a time.
// With `whole` a last line that is still being written is left for the next reading.
export function* lines(path: string, from = 0, whole = false) {
  const fd = openSync(path, "r"), piece = Buffer.allocUnsafe(1 << 20);
  let rest: Buffer = Buffer.alloc(0), at = from;
  try {
    for (let read = readSync(fd, piece, 0, piece.length, at); read > 0; read = readSync(fd, piece, 0, piece.length, at)) {
      at += read;
      const text = rest.length ? Buffer.concat([rest, piece.subarray(0, read)]) : piece.subarray(0, read);
      let start = 0;
      for (let end = text.indexOf(10, start); end >= 0; end = text.indexOf(10, start)) {
        yield text.subarray(start, end);
        start = end + 1;
      }
      rest = Buffer.from(text.subarray(start));
    }
    if (rest.length && !whole) yield rest;
  } finally { closeSync(fd); }
}

const PROCEDURE = /worker\.md|SKILL\.md|CLAUDE\.md|AGENTS\.md|\/skills\/|\/playbooks\/|\/memory\//;
const SHELL: readonly (readonly [phase: string, test: RegExp])[] = [
  ["check in a browser", /investor-story|main-flow|browser-check|playwright|check\.sh browser|screenshot/],
  ["check", /check\.sh|wide\.sh|land\.sh|\b(?:vitest|jest|pytest|tsc|oxlint|eslint)\b|node --test|(?:pnpm|npm|yarn)\b[^\n;|&]*\b(?:typecheck|lint|test)/],
  ["edit", /python3? - <<|\bcat >|>> |sed -i|apply_patch|git apply|\btee /],
  ["land", /git\b[^\n;|&]*\b(?:push|commit|rebase|fetch|checkout|merge|pull|add|stash|cherry-pick|reset)\b/],
  ["instructions", PROCEDURE],
  ["search", /\b(?:grep|rg|find|ls)\b/],
  ["read", /\b(?:cat|sed -n|head|tail|wc)\b|git\b[^\n;|&]*\b(?:show|diff|log|status|blame)\b/],
  ["wait", /\b(?:sleep|wait|pgrep|ps|kill|lsof)\b/],
];
const TOOLS: Record<string, string> = {Read: "read", Grep: "search", Glob: "search", Edit: "edit", Write: "edit", NotebookEdit: "edit",
  Agent: "start a helper", Task: "start a helper", Skill: "instructions", WebFetch: "web", WebSearch: "web"};
const PHASES = new Set([...SHELL.map(([phase]) => phase), ...Object.values(TOOLS), "other command", "check in a browser", "other tool"]);
type Input = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" ? value : "";

export function phaseOf(tool: string, input: Input) {
  // Two of these expressions take the square of the length, and a command can hold a whole file.
  if (tool === "Bash") return SHELL.find(([, test]) => test.test(text(input.command).slice(0, 20_000)))?.[0] ?? "other command";
  if (tool === "Read" && PROCEDURE.test(text(input.file_path))) return "instructions";
  return TOOLS[tool] ?? (/browser|chrome|computer/i.test(tool) ? "check in a browser" : "other tool");
}

const FILE = /(?:[\w@.~-]*\/)*[\w@.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|sql|css|html|json|ya?ml|toml|sh|md|csv|txt)\b/g;
type Kind = "name" | "path" | "skill";
const KEEP: Record<Kind, (change: (word: string) => string, value: string) => string> = {name: (change, value) => change(value), path: safe.path, skill: safe.skill};
const keep = (change: (word: string) => string, kind: string, value: string) => Object.hasOwn(KEEP, kind) ? KEEP[kind as Kind](change, value) : "";
function trailOf(seal: (word: string) => string, tool: string, input: Input, cwd: string) {
  const near = (path: string) => cwd && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path.replace(homedir(), "~");
  const command = text(input.command), found: [Kind, string][] = [];
  if (tool === "Skill" && /^[\w:-]{1,80}$/.test(text(input.skill))) found.push(["skill", safe.skill(seal, text(input.skill))]);
  const patterns = tool === "Grep" ? [text(input.pattern)] : tool === "Bash"
    ? [...command.matchAll(/\b(?:grep|rg)\b(?:\s+-[\w=-]+)*\s+("[^"\n]{1,300}"|'[^'\n]{1,300}'|[^\s"'|;&]{1,200})/g)].map(([, pattern]) => pattern!.replace(/^["']|["']$/g, "")) : [];
  for (const pattern of patterns) if (pattern) found.push(...safe.searched(seal, pattern).map(name => ["name", name] as [Kind, string]));
  // A script that is written in the command names files of its own. Only its first line is read.
  for (const path of [text(input.file_path), ...(tool === "Bash" ? command.split("<<")[0]!.slice(0, 4000).match(FILE) ?? [] : [])]) if (path) found.push(["path", safe.path(seal, near(path))]);
  return [...new Map(found.map(f => [f.join(), f])).values()].slice(0, 48);
}

function open() {
  const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"), {timeout: 8000});
  // The rows of a store that began with this version hold no plain word. One that began earlier can.
  if (!db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get()) db.exec("PRAGMA user_version=1");
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, run TEXT NOT NULL, read INTEGER NOT NULL, prompt TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, project TEXT NOT NULL,
      effort TEXT, version TEXT, started INTEGER NOT NULL, ended INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, run TEXT NOT NULL, prompt TEXT, at INTEGER NOT NULL, model TEXT,
      fresh INTEGER NOT NULL, written INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, run TEXT NOT NULL, request TEXT NOT NULL, tool TEXT NOT NULL,
      phase TEXT NOT NULL, at INTEGER NOT NULL, ms INTEGER, chars INTEGER, failed INTEGER) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS trails(call TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(call,n)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS marks(id TEXT PRIMARY KEY, tree TEXT, hour INTEGER, lost INTEGER) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS commits(id TEXT PRIMARY KEY, run TEXT NOT NULL, call TEXT NOT NULL, at INTEGER NOT NULL, tree TEXT NOT NULL, tasks TEXT NOT NULL) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS commits_run ON commits(run,at);
    CREATE INDEX IF NOT EXISTS requests_run ON requests(run,at);
    CREATE INDEX IF NOT EXISTS calls_run ON calls(run,at);
    CREATE INDEX IF NOT EXISTS calls_request ON calls(request,at,id,phase);
    CREATE INDEX IF NOT EXISTS trails_value ON trails(value)`);
  return db;
}

export function transcripts(folder: string): string[] {
  return readdirSync(folder, {recursive: true, withFileTypes: true})
    .filter(f => f.isFile() && f.name.endsWith(".jsonl") && f.name !== "journal.jsonl").map(f => join(f.parentPath, f.name));
}

const size = (content: unknown): number => typeof content === "string" ? content.length
  : Array.isArray(content) ? content.reduce((sum, part) => sum + text(part?.text).length, 0) : 0;
const parsed = (line: Buffer) => { try { return JSON.parse(line.toString()); } catch { /* A damaged line. */ } };
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : 0;

// A request whose input came from the cache pays little. When the next one comes more than five minutes later, still holds
// that context and reads less than half of it from the cache, the wait cost the cache. A context that shrank was cut.
const LOST = `INSERT INTO marks(id,lost) SELECT id, coalesce(at-before>300000 AND model=other AND input>=held*0.6 AND cached<held*0.5, 0) FROM (
  SELECT id, at, model, cached, fresh+written+cached input, lag(at) OVER w before, lag(model) OVER w other, lag(fresh+written+cached) OVER w held
  FROM requests WHERE run=? WINDOW w AS (ORDER BY at,id)) WHERE true ON CONFLICT(id) DO UPDATE SET lost=excluded.lost`;

/** The id under which a row stands: as the harness wrote it, or its digest. An older version kept every id as it came, and
 * such a row keeps its id, or reading its transcript again would count it twice. */
function ids(db: DatabaseSync, seal: (word: string) => string) {
  const kept = db.prepare("SELECT 1 FROM runs WHERE id=?1 UNION ALL SELECT 1 FROM requests WHERE id=?1 UNION ALL SELECT 1 FROM calls WHERE id=?1");
  return (text: string) => { const id = safe.form(seal, "id", text); return id !== text && kept.get(text) ? text : id; };
}

const CODEX = /^rollout-.+-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/;
type Use = {id: string; tool: string; input: Input; at: number};
type Answer = {key: string; at: number; prompt: string | null; model: string; effort: string; version: string; cwd: string;
  fresh: number; written: number; hour: number; cached: number; output: number; uses: Use[]};

// Reads what each transcript gained since the last time. One transaction for each file, so an interrupted reading of
// a file leaves nothing of it. The formats are internal to their harness: a line that does not fit is passed over.
export function collect(paths: readonly string[]) {
  const seal = safe.seal(directory("sessions")), db = open(), harness = ids(db, seal), trees = gitTrees();
  // A transcript is found by its path when a page wants its title. A name that the harness did not give is sealed.
  const place = (path: string) => { const name = basename(path, ".jsonl").replace(/^agent-/, ""); return harness(name) === name ? path : seal(path); };
  let requests = 0;
  try {
    // A run with a request that has no mark was read by an older version. It is read again, and its ids keep it from counting twice.
    const unmarked = db.prepare("SELECT 1 FROM requests q WHERE q.run=? AND NOT EXISTS (SELECT 1 FROM marks WHERE id=q.id)"), marked = db.prepare("SELECT 1 FROM requests JOIN marks USING(id) WHERE run=?");
    const known = db.prepare("SELECT prompt, read FROM files WHERE path=?");
    const file = db.prepare("INSERT INTO files VALUES (?,?,?,?) ON CONFLICT(path) DO UPDATE SET read=excluded.read, prompt=excluded.prompt");
    const run = db.prepare(`INSERT INTO runs VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET started=min(started,excluded.started),
      ended=max(ended,excluded.ended), effort=coalesce(excluded.effort,effort), version=coalesce(excluded.version,version), project=iif(?,excluded.project,project)`);
    const request = db.prepare(`INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET output=max(output,excluded.output)`);
    const mark = db.prepare("INSERT INTO marks(id,tree,hour) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET tree=excluded.tree, hour=excluded.hour");
    const call = db.prepare("INSERT OR IGNORE INTO calls(id,run,request,tool,phase,at) VALUES (?,?,?,?,?,?)");
    const result = db.prepare("UPDATE calls SET ms=max(0,?-at), chars=?, failed=? WHERE id=? AND ms IS NULL");
    const step = db.prepare("INSERT OR IGNORE INTO trails VALUES (?,?,?,?)");
    // A copied session has the call again. The commit stays with the run that has the call.
    const commit = db.prepare("INSERT OR IGNORE INTO commits SELECT ?,run,id,at,?,? FROM calls WHERE id=?"), lost = db.prepare(LOST);
    for (const path of paths) {
      const helper = /^agent-(.+)\.jsonl$/.exec(basename(path)), codex = CODEX.exec(basename(path)), id = harness(helper?.[1] ?? codex?.[1] ?? basename(path, ".jsonl"));
      try {
        const {size: length} = statSync(path);
        let {read, prompt} = (known.get(place(path)) ?? {read: 0, prompt: null}) as {read: number; prompt: string | null};
        const missing = !!unmarked.get(id);
        if (length === read && !missing) continue;
        const older = missing || !marked.get(id);
        // A transcript only grows. A shorter one is another file, and the ids of its rows keep it from counting twice.
        // A Codex run needs what stood before: the folder of the turn, and the scripts that it kept.
        if (length < read || older || codex) read = 0;
        db.exec("BEGIN IMMEDIATE");
        let session = "", project = "", kind = helper ? "helper" : "conversation", effort: string | null = null, version: string | null = null, started = Infinity, ended = 0;
        const worked = new Map<string, string>(), visited = new Set<string>(), unfold = codex && scripts();
        // Calls that can commit and have no result yet, and where the first line of each is: the next reading starts there.
        const open = new Map<string, {from: number; at: number; groups: string[][]}>();
        const answer = (a: Answer, from: number) => {
          effort = safe.form(seal, "effort", a.effort) || effort; version = safe.form(seal, "version", a.version) || version;
          requests += Number(request.run(a.key, id, a.prompt, a.at, safe.form(seal, "model", a.model), a.fresh, a.written, a.cached, a.output).changes);
          const shell = trees.root(a.cwd);
          for (const {id: name, tool, input, at} of a.uses) {
            const called = harness(name), script = unfold && tool === "Bash" ? unfold(text(input.command)) : {text: text(input.command), whole: true};
            const {moved, named} = places(script.text, a.cwd), roots = moved.map(trees.root);
            // The shell of Codex starts each command in the folder of the conversation, so there `git -C` tells more.
            const tree = tool === "Bash" ? [...roots, ...codex ? named.map(trees.root) : []].find(Boolean) : TOOLS[tool] === "edit" ? trees.root(dirname(text(input.file_path))) : "";
            if ((tree || !script.whole || (codex && moved.length)) && !worked.get(a.key)) worked.set(a.key, tree ?? "");
            const stated = [...roots, ...named.map(trees.root)];
            for (const root of [...stated, shell]) if (root) visited.add(root);
            if (tool === "Bash" && COMMITS.test(script.text)) open.set(name, {from, at, groups: [stated, [shell], [...visited]]});
            if (!call.run(called, id, a.key, safe.form(seal, "tool", tool), phaseOf(tool, input), at).changes) continue;
            trailOf(seal, tool, input, a.cwd || project).forEach(([kind, value], n) => step.run(called, n, kind, value));
          }
          const tree = worked.get(a.key) ?? shell;
          mark.run(a.key, tree && safe.folder(seal, tree), a.hour);
        };
        const returned = (name: string, at: number, content: unknown, failed: number | null) => {
          result.run(at, size(content), failed, harness(name));
          const made = open.get(name);
          if (!made) return;
          open.delete(name);
          for (const {id, tree} of trees.committed(made.groups, made.at, at)) commit.run(id, safe.folder(seal, tree), tasks(tree, id), harness(name));
        };
        const seen = (at: number) => { started = Math.min(started, at); ended = Math.max(ended, at); };
        const claude = (line: Buffer, from: number) => {
          if (line.subarray(0, 600).includes('"type":"api-request') || !line.includes('"message"')) return;
          const row = parsed(line), {message} = row ?? {}, at = Date.parse(row?.timestamp);
          if (!message || !Number.isFinite(at) || (row.type !== "user" && row.type !== "assistant")) return;
          session ||= harness(text(row.sessionId)); project ||= text(row.cwd);
          seen(at);
          const parts: {type?: string; id?: string; name?: string; input?: Input; tool_use_id?: string; content?: unknown; is_error?: boolean}[] =
            Array.isArray(message.content) ? message.content.filter(Boolean) : [];
          if (row.type === "user") {
            const before = prompt;
            if (typeof row.promptId === "string") prompt = harness(row.promptId);
            for (const p of parts) if (p.type === "tool_result" && p.tool_use_id) returned(p.tool_use_id, at, p.content, p.is_error ? 1 : 0);
            if (prompt !== before) open.clear();
            return;
          }
          const key = harness(text(row.requestId) || text(message.id)), usage = message.usage;
          // A line that the harness wrote itself, such as a notice of an error, asked no model.
          if (!key || !usage || message.model === "<synthetic>") return;
          answer({key, at, prompt, model: text(message.model), effort: text(row.effort), version: text(row.version), cwd: text(row.cwd),
            fresh: count(usage.input_tokens), written: count(usage.cache_creation_input_tokens), hour: count(usage.cache_creation?.ephemeral_1h_input_tokens),
            cached: count(usage.cache_read_input_tokens), output: count(usage.output_tokens),
            uses: parts.flatMap(p => p.type === "tool_use" && p.id && p.name ? [{id: p.id, tool: p.name, input: p.input ?? {}, at}] : [])}, from);
        };
        // Codex writes the calls of an answer first, then what the answer used, then what the calls returned.
        let uses: Use[] = [], turn = {cwd: "", effort: "", version: ""};
        const codexLine = (line: Buffer) => {
          if (!/"type":\s*"(?:session_meta|turn_context|token_usage_record|(?:custom_tool|function)_call(?:_output)?)"/.test(line.toString("latin1", 0, 400))) return;
          const row = parsed(line), p = row?.payload, at = Date.parse(row?.timestamp);
          if (!p || !Number.isFinite(at)) return;
          if (row.type === "session_meta") {
            // A copied thread holds the first line of the other one too.
            if (p.id !== codex![1]) return;
            session = harness(text(p.session_id)); project = text(p.cwd);
            if (/subagent|review/.test(text(p.thread_source))) kind = "helper";
            turn = {cwd: project, effort: "", version: text(p.cli_version).replace(/-.*/, "")};
          } else if (row.type === "turn_context") {
            turn = {...turn, cwd: text(p.cwd) || turn.cwd, effort: text(p.effort)}; uses = []; open.clear();
          } else if (row.type === "token_usage_record") {
            if (p.thread_id !== codex![1] || !p.response_id || !p.usage) return;
            const cached = count(p.usage.cached_input_tokens), written = count(p.usage.cache_write_input_tokens);
            seen(at); prompt = harness(text(p.turn_id));
            answer({key: harness(p.response_id), at: Math.min(at, ...uses.map(u => u.at)), prompt, model: text(p.model), ...turn,
              fresh: Math.max(0, count(p.usage.input_tokens) - cached - written), written, hour: 0, cached, output: count(p.usage.output_tokens), uses}, 0);
            uses = [];
          } else if (/_output$/.test(p.type)) { if (p.call_id) returned(p.call_id, at, p.output, null); }
          else if (p.call_id && p.name) uses.push({id: p.call_id, tool: p.name === "exec" ? "Bash" : p.name === "spawn_agent" ? "Agent" : p.name, input: {command: text(p.input)}, at});
        };
        for (const line of lines(path, read, true)) {
          const from = read;
          read += line.length + 1;
          if (line.length <= 32 << 20) (codex ? codexLine : claude)(line, from);
        }
        if (ended) run.run(id, session || id, kind, safe.folder(seal, project), effort, version, started, ended, Number(older));
        lost.run(id);
        file.run(place(path), id, codex ? read : Math.min(read, ...[...open.values()].map(o => o.from)), prompt);
        db.exec("COMMIT");
      } catch (e) {
        if (db.isTransaction) db.exec("ROLLBACK");
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
  } finally { db.close(); }
  return requests;
}

// Adds the runs that Trace recorded on another computer, from a copy of its database. Every row has an id, so a later copy
// adds only what is new. How far a transcript was read stays there: its files are not here.
export function merge(path: string) {
  const db = open();
  try {
    // Opened by its URL so that a wrong path is an error and not a new, empty database.
    db.prepare("ATTACH ? AS other").run(pathToFileURL(resolve(path)).href + "?mode=ro");
    const {quick_check: state} = db.prepare("PRAGMA other.quick_check").get() as {quick_check: string};
    if (state !== "ok") throw Error("This copy is damaged: " + state);
    const count = (table: string) => (db.prepare(`SELECT count(*) n FROM ${table}`).get() as {n: number}).n;
    // A database that is in use keeps its newest rows in a second file. A plain copy without that file can look empty.
    if (!count("other.runs")) throw Error("This copy holds no run. Copy the database with .backup");
    const known = count("main.runs");
    // A version that kept plain words can have written this copy. Its folders are sealed too when they are not here.
    const {user_version: sealed} = db.prepare("PRAGMA other.user_version").get() as {user_version: number}, seal = safe.again(safe.seal(directory("sessions"))), id = ids(db, seal);
    db.function("safe_id", value => value === null ? null : id(String(value)));
    for (const kind of ["tool", "model", "effort", "version"] as const)
      db.function("safe_" + kind, {deterministic: true}, value => value === null ? null : safe.form(seal, kind, String(value)));
    db.function("safe_folder", {deterministic: true}, (value, taken) => taken || value === null ? value : safe.folder(seal, String(value)));
    db.function("safe_phase", {deterministic: true}, value => PHASES.has(String(value)) ? value : "other tool");
    db.function("safe_kept", {deterministic: true}, (kind, value) => keep(seal, String(kind), String(value)));
    db.function("safe_commit", {deterministic: true}, value => safe.form(seal, "commit", String(value)));
    db.function("safe_tasks", {deterministic: true}, value => String(value).split(" ").map(task => safe.form(seal, "task", task)).join(" "));
    // A copy of an older version has no such tables.
    const marked = db.prepare("SELECT 1 FROM other.sqlite_master WHERE name='commits'").get();
    // An older version can write to a newer store too, and gives its requests no mark.
    const taken = marked && sealed ? `EXISTS (SELECT 1 FROM other.requests q WHERE q.run=runs.id)
      AND NOT EXISTS (SELECT 1 FROM other.requests q WHERE q.run=runs.id AND NOT EXISTS (SELECT 1 FROM other.marks m WHERE m.id=q.id))` : "0";
    const unread = !safe.bring(directory("sessions"), resolve(path)) && safe.sealed(db, "other");
    db.exec(`BEGIN IMMEDIATE;
      INSERT INTO runs(id,session,kind,project,effort,version,started,ended) SELECT safe_id(id),safe_id(session),CASE kind WHEN 'helper' THEN kind ELSE 'conversation' END,safe_folder(project,${taken}),safe_effort(effort),safe_version(version),started,ended FROM other.runs WHERE true ON CONFLICT(id) DO UPDATE SET started=min(started,excluded.started), ended=max(ended,excluded.ended);
      INSERT INTO requests(id,run,prompt,at,model,fresh,written,cached,output) SELECT safe_id(id),safe_id(run),safe_id(prompt),at,safe_model(model),fresh,written,cached,output FROM other.requests WHERE true ON CONFLICT(id) DO UPDATE SET output=max(output,excluded.output);
      INSERT INTO calls(id,run,request,tool,phase,at,ms,chars,failed) SELECT safe_id(id),safe_id(run),safe_id(request),safe_tool(tool),safe_phase(phase),at,ms,chars,failed FROM other.calls WHERE true ON CONFLICT(id) DO UPDATE SET ms=coalesce(ms,excluded.ms), chars=coalesce(chars,excluded.chars), failed=coalesce(failed,excluded.failed);
      INSERT OR IGNORE INTO trails(call,n,kind,value) SELECT safe_id(call),n,kind,safe_kept(kind,value) FROM other.trails WHERE safe_kept(kind,value)<>'';
      ${marked ? `INSERT OR IGNORE INTO marks(id,tree,hour,lost) SELECT safe_id(id),safe_folder(tree,${sealed}),hour,lost FROM other.marks;
      INSERT OR IGNORE INTO commits(id,run,call,at,tree,tasks) SELECT safe_commit(id),safe_id(run),safe_id(call),at,safe_folder(tree,${sealed}),safe_tasks(tasks) FROM other.commits;` : ""}
      COMMIT`);
    return {runs: count("other.runs"), added: count("main.runs") - known, unread};
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  } finally { db.close(); }
}

type Total = {requests: number; calls: number; input: number; cached: number; written: number; output: number};
export type SessionRun = Total & {id: string; session: string; kind: string; project: string; effort: string | null; model: string | null;
  started: number; ended: number; first: number | null; last: number | null};
// One day of runs that did real work. `checked` ran the step before their first edit that asks for the earliest check.
export type Day = {day: string; runs: number; requests: number; input: number; first: number; last: number; edited: number; checked: number};
export type Phase = {phase: string; calls: number; ms: number; timed: number; chars: number; measured: number; failed: number; outcomes: number; requests: number; input: number};

type RunFilter = {since?: number; kind?: string; under?: string};
function runFilter({since = 0, kind = "", under = ""}: RunFilter) {
  const where = "r.ended>=? AND (?='' OR r.kind=?) AND substr(r.project||'/',1,length(?))=?", folder = under && under.replace(/\/*$/, "/");
  const asked = [since, kind, kind, folder, folder] as const;
  return {where, asked};
}

// Opt-in companion to sessions(). Use a caller-owned database so the original export can stay read-only.
// Older caches preserve reported durations only. The row limit for the displayed runs never applies here.
export function sessionToolTime(db: DatabaseSync, window: TimeWindow, filter: RunFilter = {}) {
  const {where, asked} = runFilter(filter);
  const detail = db.prepare("SELECT 1 FROM pragma_table_info('tool_detail') WHERE name='finished'").get();
  const query = db.prepare(`SELECT c.at,c.ms,${detail ? "d.finished" : "NULL"} AS finished FROM calls c
    JOIN runs r ON r.id=c.run ${detail ? "LEFT JOIN tool_detail d ON d.id=c.id" : ""} WHERE ${where}`);
  return toolTime(query.iterate(...asked) as Iterable<ToolTiming>, window);
}

// `since` is a time in milliseconds. Each request pays for its first linked call. A run with incomplete links cannot prove which unpaired requests were answers.
// `under` is a folder: a copy from another computer is told apart by where its projects are.
export function sessions({since = 0, limit = 500, kind = "", under = ""} = {}) {
  const db = open();
  try {
    db.exec("BEGIN");
    const {where, asked} = runFilter({since, kind, under});
    const active = `${where} AND (q.id IS NOT NULL OR EXISTS (SELECT 1 FROM calls WHERE run=r.id))`;
    const runs = db.prepare(`SELECT r.id,r.session,r.kind,r.project,r.effort,r.started,r.ended,
        count(q.id) requests, coalesce(sum(q.fresh+q.written+q.cached),0) input, coalesce(sum(q.cached),0) cached,
        coalesce(sum(q.written),0) written, coalesce(sum(q.output),0) output, max(q.model) model,
        (SELECT count(*) FROM calls c WHERE c.run=r.id) calls,
        (SELECT fresh+written+cached FROM requests WHERE run=r.id ORDER BY at,id LIMIT 1) first,
        (SELECT fresh+written+cached FROM requests WHERE run=r.id ORDER BY at DESC,id DESC LIMIT 1) last
      FROM runs r LEFT JOIN requests q ON q.run=r.id WHERE ${active}
      GROUP BY r.id ORDER BY r.started DESC, r.id LIMIT ?`).all(...asked, limit) as unknown as SessionRun[];
    const total = db.prepare(`SELECT count(DISTINCT r.id) runs, count(q.id) requests, coalesce(sum(fresh+written+cached),0) input,
        coalesce(sum(cached),0) cached, coalesce(sum(written),0) written, coalesce(sum(output),0) output
      FROM runs r LEFT JOIN requests q ON r.id=q.run WHERE ${active}`).get(...asked) as unknown as Omit<Total, "calls"> & {runs: number};
    const phases = db.prepare(`WITH seen AS (SELECT c.* FROM calls c JOIN runs r ON r.id=c.run WHERE ${where}),
        unlinked AS (SELECT DISTINCT c.run FROM seen c WHERE c.request='' OR NOT EXISTS
          (SELECT 1 FROM requests q WHERE q.id=c.request AND q.run=c.run)),
        charged AS (SELECT q.fresh+q.written+q.cached input, coalesce(
          (SELECT phase FROM calls c INDEXED BY calls_request WHERE c.request=q.id AND c.run=q.run AND q.id<>'' ORDER BY at,id LIMIT 1),
          CASE WHEN q.run IN unlinked THEN 'unattributed' ELSE 'answer' END) phase
          FROM requests q JOIN runs r ON r.id=q.run WHERE ${where}),
        usage AS (SELECT phase, count(*) requests, sum(input) input FROM charged GROUP BY phase),
        work AS (SELECT phase, count(*) calls, sum(ms) ms, count(ms) timed, sum(chars) chars, count(chars) measured,
          sum(failed) failed, count(failed) outcomes FROM seen GROUP BY phase)
      SELECT coalesce(a.phase,s.phase) phase, coalesce(s.calls,0) calls, coalesce(s.ms,0) ms, coalesce(s.timed,0) timed,
        coalesce(s.chars,0) chars, coalesce(s.measured,0) measured, coalesce(s.failed,0) failed, coalesce(s.outcomes,0) outcomes,
        coalesce(a.requests,0) requests, coalesce(a.input,0) input
      FROM usage a FULL OUTER JOIN work s ON s.phase=a.phase
      ORDER BY input DESC, calls DESC, phase`).all(...asked, ...asked) as unknown as Phase[];
    const middle = (values: number[]) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;
    // A skill stands under its own name or under that of its plugin, in an older row as it was written. A row of another
    // computer has it under the key of that computer.
    const steps = JSON.stringify(safe.everywhere(directory("sessions"), "shift-left"));
    const worked = db.prepare(`SELECT date(r.started/1000,'unixepoch','localtime') day, count(*) requests, sum(fresh+written+cached) input,
        (SELECT min(at) FROM calls WHERE run=r.id AND phase='edit') edit,
        (SELECT min(c.at) FROM calls c JOIN trails t ON t.call=c.id WHERE c.run=r.id AND t.kind='skill' AND (t.value LIKE '%shift-left' OR EXISTS (SELECT 1 FROM json_each(?) k WHERE t.value LIKE '%' || k.value))) step,
        (SELECT fresh+written+cached FROM requests WHERE run=r.id ORDER BY at LIMIT 1) first,
        (SELECT fresh+written+cached FROM requests WHERE run=r.id ORDER BY at DESC LIMIT 1) last
      FROM runs r JOIN requests q ON q.run=r.id WHERE ${where} GROUP BY r.id HAVING count(*)>=15`)
      .all(steps, ...asked) as {day: string; requests: number; input: number; edit: number | null; step: number | null; first: number; last: number}[];
    const days: Day[] = [...Map.groupBy(worked, w => w.day)].sort(([a], [b]) => a < b ? 1 : -1).map(([day, list]) => ({day, runs: list.length,
      requests: middle(list.map(w => w.requests)), input: middle(list.map(w => w.input)), first: middle(list.map(w => w.first)), last: middle(list.map(w => w.last)),
      edited: list.filter(w => w.edit !== null).length, checked: list.filter(w => w.edit !== null && w.step !== null && w.step <= w.edit).length}));
    const homes = [...new Set((db.prepare("SELECT DISTINCT project FROM runs").all() as {project: string}[])
      .map(r => r.project.split("/").slice(0, 3).join("/")).filter(home => home.startsWith("/")))].sort();
    db.exec("COMMIT");
    return {runs, total: {...total, calls: phases.reduce((n, p) => n + p.calls, 0)}, phases, days, homes};
  } finally { db.close(); }
}

export type Commit = {id: string; tree: string; tasks: string};
/** What one call committed, and the work that led to it. `lost` counts requests that wrote their context again after a
 * wait. `unpriced` counts requests of a model without a known price, which are not in `cost`. */
export type Step = {commits: Commit[]; run: string; at: number; requests: number; searches: number; cost: number; lost: number; unpriced: number};

/** The commits of the runs, and what no commit followed. Each request counts once: for the next commit of its prompt, or
 * the last one when it is the closing answer; else for the next commit of its run; and for a helper that has none, for
 * the next commit of its conversation. This says where the work went, not if it was needed. */
export function finished({since = 0, kind = "", under = ""}: RunFilter = {}) {
  const db = open();
  try {
    const {where, asked} = runFilter({kind, under});
    const steps = new Map<string, Step>(), rest = {requests: 0, searches: 0, cost: 0, lost: 0, unpriced: 0}, ends = new Map<string, string[] | null>();
    for (const c of db.prepare(`SELECT c.* FROM commits c JOIN runs r ON r.id=c.run WHERE c.at>=? AND ${where} ORDER BY c.at,c.id`).all(since, ...asked) as (Commit & {run: string; call: string; at: number})[]) {
      const step = steps.get(c.call) ?? {commits: [], run: c.run, at: c.at, requests: 0, searches: 0, cost: 0, lost: 0, unpriced: 0};
      step.commits.push({id: c.id, tree: c.tree, tasks: c.tasks}); steps.set(c.call, step);
    }
    const made = Map.groupBy(db.prepare(`SELECT c.id, c.run, c.call, c.at, q.prompt FROM commits c LEFT JOIN calls k ON k.id=c.call LEFT JOIN requests q ON q.id=k.request ORDER BY c.at,c.id`)
      .all() as {id: string; run: string; call: string; at: number; prompt: string | null}[], c => c.run);
    const rows = db.prepare(`SELECT q.run, r.session, q.prompt, q.at, q.model, q.fresh, q.written, q.cached, q.output, m.lost, coalesce(m.hour, iif(r.kind='helper',0,q.written)) hour, m.id IS NOT NULL marked, (r.ended>=? AND ${where}) chosen,
        (SELECT count(*) FROM calls c WHERE c.request=q.id AND c.phase='search') searches
      FROM requests q JOIN runs r ON r.id=q.run LEFT JOIN marks m ON m.id=q.id WHERE chosen OR r.session IN (SELECT run FROM commits WHERE at>=?)`)
      .iterate(since, ...asked, since) as Iterable<{run: string; session: string; prompt: string | null; at: number; model: string; fresh: number; written: number; cached: number; output: number; hour: number; lost: number | null; marked: number; chosen: number; searches: number}>;
    for (const q of rows) {
      const own = made.get(q.run) ?? [], same = own.filter(c => c.prompt !== null && c.prompt === q.prompt), next = (list: typeof own) => list.find(c => c.at >= q.at);
      const end = next(same) ?? same.at(-1) ?? next(own) ?? next(made.get(q.session) ?? []), step = steps.get(end?.call ?? "");
      if (!q.marked) ends.set(q.run, null); else if (!ends.has(q.run)) ends.set(q.run, own.map(c => c.id));
      // Work before the time that was asked for, that ended in a commit outside the choice, or of a run outside it, is not work without a commit.
      if (!step && (end || q.at < since || !q.chosen)) continue;
      const sum = step ?? rest, cost = price(q);
      sum.requests++; sum.searches += q.searches; sum.lost += q.lost ?? 0;
      if (cost === undefined) sum.unpriced++; else sum.cost += cost;
    }
    return {steps: [...steps.values()].reverse(), rest, ends};
  } finally { db.close(); }
}

export type Load = {cause: string; tokens: number; share: number};

const CHARS_PER_TOKEN = 2.4; // Measured on source code and command output of Claude Code runs. Prose has about four.

/** What the input of the runs was made of. A model reads its whole context again at each request, so an answer of a tool
 * is paid for once for every later request of its run. The phases above count the requests that a kind of work makes;
 * this counts what the work leaves behind. An estimate: tokens come from characters, and the sum is not made to fit. */
export function loads({since = 0, kind = "", under = ""} = {}): Load[] {
  const db = open();
  try {
    const folder = under && under.replace(/\/*$/, "/"), where = "r.ended>=? AND (?='' OR r.kind=?) AND substr(r.project||'/',1,length(?))=?", asked = [since, kind, kind, folder, folder] as const;
    const sum = new Map<string, number>(), add = (cause: string, tokens: number) => sum.set(cause, (sum.get(cause) ?? 0) + tokens);
    const requests = db.prepare(`SELECT q.id, q.run, q.fresh+q.written+q.cached input, q.output FROM requests q JOIN runs r ON r.id=q.run WHERE ${where} ORDER BY q.run, q.at`)
      .all(...asked) as {id: string; run: string; input: number; output: number}[];
    // How many later requests of the same run still hold what this one brought. A context that shrinks by 40% was cut.
    const left = new Map<string, number>();
    let total = 0, after = 0;
    for (let n = requests.length - 1; n >= 0; n--) {
      const {id, run, input, output} = requests[n]!, next = requests[n + 1], first = requests[n - 1]?.run !== run;
      after = next?.run !== run || next.input < input * 0.6 ? 0 : after + 1;
      left.set(run + " " + id, after); total += input;
      add("what the agent wrote", output * after);
      if (first || input < requests[n - 1]!.input * 0.6) add(first ? "the first request: rules, tools and task" : "what a cut left", input * (after + 1));
    }
    for (const {run, request, phase, chars} of db.prepare(`SELECT c.run, c.request, c.phase, sum(c.chars) chars FROM calls c JOIN runs r ON r.id=c.run WHERE ${where} AND c.chars>0 GROUP BY 1,2,3`)
      .all(...asked) as {run: string; request: string; phase: string; chars: number}[]) {
      const later = left.get(run + " " + request);
      add(later === undefined ? "tool output without a linked request, counted once" : "output of " + phase, chars / CHARS_PER_TOKEN * (later ?? 1));
    }
    return [...sum].map(([cause, tokens]) => ({cause, tokens: Math.round(tokens), share: total ? tokens / total : 0})).sort((a, b) => b.tokens - a.tokens);
  } finally { db.close(); }
}

// What a run opened and searched for, in order. `open` turns the digests into words, where a repository has them.
export function trail(id: string, words = (value: string) => value) {
  const seal = safe.again(safe.seal(directory("sessions"))), db = open();
  try {
    return (db.prepare("SELECT c.at,c.phase,c.tool,c.chars,c.ms,t.kind,t.value FROM calls c JOIN trails t ON t.call=c.id WHERE c.run=? ORDER BY c.at,c.id,t.n")
      .all(id) as {at: number; phase: string; tool: string; chars: number; ms: number; kind: string; value: string}[])
      .map(row => ({...row, tool: safe.form(seal, "tool", row.tool), value: words(keep(seal, row.kind, row.value))})).filter(row => row.value);
  } finally { db.close(); }
}

// The title that a helper got from its starter stands beside its transcript. It is read there and kept nowhere else.
export function titles(runs: readonly string[], shownAs: (title: string) => string) {
  const db = open(), found = new Map<string, string>();
  try {
    const paths = db.prepare("SELECT path FROM files WHERE run=?");
    for (const run of runs) for (const {path} of paths.all(run) as {path: string}[]) {
      try { found.set(run, shownAs(text(JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8")).description))); } catch { /* A conversation, or gone. */ }
    }
  } finally { db.close(); }
  return found;
}
