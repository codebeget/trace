// Every run of every agent, as sizes and times: what each model request read and wrote, and what each tool call was for.
//
// The transcripts that Claude Code keeps are the source. No hook reports token use, and Claude Code deletes old
// transcripts. One database holds all projects of this computer. It keeps sizes, times, kinds of call, paths and the
// names that were searched for. It never keeps a prompt, an answer, a command or the output of a tool.
//
//   files     how far each transcript was read, so the next reading starts there
//   runs      one conversation, or one helper that a conversation started
//   requests  one request to the model. A transcript has several lines for it, and a copied session has it again:
//             its own id makes it one row
//   calls     one tool call, with its phase, how long it took and how many characters came back
//   trails    the paths that a call named, the names that it searched for and the skill that it ran, in order
import { DatabaseSync } from "node:sqlite";
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { directory } from "./store.ts";
import { toolTime, type ToolTiming, type TimeWindow } from "./toolTime.ts";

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
type Input = Record<string, unknown>;
const text = (value: unknown) => typeof value === "string" ? value : "";

export function phaseOf(tool: string, input: Input) {
  if (tool === "Bash") return SHELL.find(([, test]) => test.test(text(input.command)))?.[0] ?? "other command";
  if (tool === "Read" && PROCEDURE.test(text(input.file_path))) return "instructions";
  return TOOLS[tool] ?? (/browser|chrome|computer/i.test(tool) ? "check in a browser" : "other tool");
}

// A name in source code. What looks like a key, with many digits, or is long, is not kept.
const NAME = /(?<![A-Za-z_\d])[A-Za-z_][A-Za-z_\d]{2,39}(?![A-Za-z_\d])/g, FILE = /(?:[\w@.~-]*\/)*[\w@.-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|rb|sql|css|html|json|ya?ml|toml|sh|md|csv|txt)\b/g;
// A web address, also one written as a search pattern, or `user:password@host` without a scheme. It goes up to a space, a
// quote or a bar: a key can stand in its path or query too.
const HOST = String.raw`(?:localhost|(?:\d+\.){3}\d+|(?:[\w-]+\.)+[a-z]{2,})(?![\w.-])`;
const ADDRESS = new RegExp(String.raw`(?:[^\s"'|:]{0,32}:(?:\\?\/){2}|[^\s"'|\/:]{1,64}:(?:[^\s"'|\/@]{1,256}@|[^\s"'|@]{1,256}@(?=${HOST})))[^\s"'|]*`, "gi");
// A quote or a bar inside the login of an address. What follows it can be the password, so nothing of that call is kept.
const CUT = /:(?:(?:\\?\/){2}[^\s"'|@]{0,256}["'|]\S{0,256}|[^\s"'|\/@]{1,256}["'][^\s|@]{0,256})@\w/;
// Keys that say what they are. The bare prefix is a name that code searches for, and so is a longer one in plain words.
const KEY = /(?<![A-Za-z\d])(?:(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|[sr]k[-_](?:live|test|ant|proj)[-_]|whsec_|A[KS]IA|AIza|eyJ)(?:[A-Za-z\d]{16}|(?=[\w-]{0,40}\d)[\w-]{16})|hf_[A-Za-z\d]{34}|npm_(?=[A-Za-z]{0,40}\d)[A-Za-z\d]{30})/;
const names = (pattern: string) => pattern.split(/[^\w]*[|\s()[\]{}.*+?^$\\"'`:;,=<>/]+/)
  .filter(part => !/-/.test(part)).flatMap(part => part.match(NAME) ?? []).filter(name => (name.match(/\d/g)?.length ?? 0) < 4);
function trailOf(tool: string, input: Input, cwd: string) {
  const near = (path: string) => cwd && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path.replace(homedir(), "~");
  const plain = (value: unknown) => CUT.test(text(value)) ? "" : text(value).replace(ADDRESS, "-");
  const command = plain(input.command), found: ["name" | "path" | "skill", string][] = [];
  if (tool === "Skill" && /^[\w:-]{1,80}$/.test(text(input.skill))) found.push(["skill", text(input.skill)]);
  if (tool === "Grep") found.push(...names(plain(input.pattern)).map(n => ["name", n] as ["name", string]));
  for (const [, pattern] of tool === "Bash" ? command.matchAll(/\b(?:grep|rg)\b(?:\s+-{1,2}[\w=-]+)*\s+("[^"\n]{1,300}"|'[^'\n]{1,300}'|[^\s"'|;&]{1,200})/g) : [])
    found.push(...names(pattern!.replace(/^["']|["']$/g, "")).map(n => ["name", n] as ["name", string]));
  // A script that is written in the command names files of its own. Only its first line is read.
  for (const path of [text(input.file_path), ...(tool === "Bash" ? command.split("<<")[0]!.slice(0, 4000).match(FILE) ?? [] : [])]) if (path) found.push(["path", near(path)]);
  return [...new Map(found.filter(([, value]) => !KEY.test(value)).map(f => [f.join(), f])).values()].slice(0, 24);
}

function open() {
  const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"), {timeout: 8000});
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
    CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, run TEXT NOT NULL, read INTEGER NOT NULL, prompt TEXT) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, session TEXT NOT NULL, kind TEXT NOT NULL, project TEXT NOT NULL,
      effort TEXT, version TEXT, started INTEGER NOT NULL, ended INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS requests(id TEXT PRIMARY KEY, run TEXT NOT NULL, prompt TEXT, at INTEGER NOT NULL, model TEXT,
      fresh INTEGER NOT NULL, written INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS calls(id TEXT PRIMARY KEY, run TEXT NOT NULL, request TEXT NOT NULL, tool TEXT NOT NULL,
      phase TEXT NOT NULL, at INTEGER NOT NULL, ms INTEGER, chars INTEGER, failed INTEGER) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS trails(call TEXT NOT NULL, n INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(call,n)) WITHOUT ROWID;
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
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : 0;

// Reads what each transcript gained since the last time. One transaction for each file, so an interrupted reading of
// a file leaves nothing of it. The format is internal to Claude Code: a line that does not fit is passed over.
export function collect(paths: readonly string[]) {
  const db = open();
  let requests = 0;
  try {
    const known = db.prepare("SELECT run,read,prompt FROM files WHERE path=?");
    const file = db.prepare("INSERT INTO files VALUES (?,?,?,?) ON CONFLICT(path) DO UPDATE SET read=excluded.read, prompt=excluded.prompt");
    const run = db.prepare(`INSERT INTO runs VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET started=min(started,excluded.started),
      ended=max(ended,excluded.ended), effort=coalesce(excluded.effort,effort), version=coalesce(excluded.version,version)`);
    const request = db.prepare(`INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET output=max(output,excluded.output)`);
    const call = db.prepare("INSERT OR IGNORE INTO calls(id,run,request,tool,phase,at) VALUES (?,?,?,?,?,?)");
    const result = db.prepare("UPDATE calls SET ms=max(0,?-at), chars=?, failed=? WHERE id=? AND ms IS NULL");
    const step = db.prepare("INSERT OR IGNORE INTO trails VALUES (?,?,?,?)");
    for (const path of paths) {
      const helper = /^agent-(.+)\.jsonl$/.exec(basename(path)), id = helper?.[1] ?? basename(path, ".jsonl");
      try {
        const {size: length} = statSync(path);
        let {read, prompt} = (known.get(path) ?? {read: 0, prompt: null}) as {read: number; prompt: string | null};
        if (length === read) continue;
        // A transcript only grows. A shorter one is another file, and the ids of its rows keep it from counting twice.
        if (length < read) read = 0;
        db.exec("BEGIN IMMEDIATE");
        let session = "", project = "", effort: string | null = null, version: string | null = null, started = Infinity, ended = 0;
        for (const line of lines(path, read, true)) {
          read += line.length + 1;
          const head = line.subarray(0, 600);
          if (line.length > 32 << 20 || head.includes('"type":"api-request') || !line.includes('"message"')) continue;
          let row;
          try { row = JSON.parse(line.toString()); } catch { continue; }
          const {message} = row ?? {}, at = Date.parse(row?.timestamp);
          if (!message || !Number.isFinite(at) || (row.type !== "user" && row.type !== "assistant")) continue;
          session ||= text(row.sessionId); project ||= text(row.cwd);
          started = Math.min(started, at); ended = Math.max(ended, at);
          const parts: {type?: string; id?: string; name?: string; input?: Input; tool_use_id?: string; content?: unknown; is_error?: boolean}[] =
            Array.isArray(message.content) ? message.content.filter(Boolean) : [];
          if (row.type === "user") {
            if (typeof row.promptId === "string") prompt = row.promptId;
            for (const p of parts) if (p.type === "tool_result" && p.tool_use_id) result.run(at, size(p.content), p.is_error ? 1 : 0, p.tool_use_id);
            continue;
          }
          const key = text(row.requestId) || text(message.id), usage = message.usage;
          // A line that the harness wrote itself, such as a notice of an error, asked no model.
          if (!key || !usage || message.model === "<synthetic>") continue;
          effort = text(row.effort) || effort; version = text(row.version) || version;
          requests += Number(request.run(key, id, prompt, at, text(message.model), count(usage.input_tokens), count(usage.cache_creation_input_tokens),
            count(usage.cache_read_input_tokens), count(usage.output_tokens)).changes);
          for (const p of parts) if (p.type === "tool_use" && p.id && p.name) {
            if (!call.run(p.id, id, key, p.name, phaseOf(p.name, p.input ?? {}), at).changes) continue;
            trailOf(p.name, p.input ?? {}, text(row.cwd) || project).forEach(([kind, value], n) => step.run(p.id!, n, kind, value));
          }
        }
        if (ended) run.run(id, session || id, helper ? "helper" : "conversation", project, effort, version, started, ended);
        file.run(path, id, read, prompt);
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
    db.exec(`BEGIN IMMEDIATE;
      INSERT INTO runs(id,session,kind,project,effort,version,started,ended) SELECT id,session,kind,project,effort,version,started,ended FROM other.runs WHERE true ON CONFLICT(id) DO UPDATE SET started=min(started,excluded.started), ended=max(ended,excluded.ended);
      INSERT INTO requests(id,run,prompt,at,model,fresh,written,cached,output) SELECT id,run,prompt,at,model,fresh,written,cached,output FROM other.requests WHERE true ON CONFLICT(id) DO UPDATE SET output=max(output,excluded.output);
      INSERT INTO calls(id,run,request,tool,phase,at,ms,chars,failed) SELECT id,run,request,tool,phase,at,ms,chars,failed FROM other.calls WHERE true ON CONFLICT(id) DO UPDATE SET ms=coalesce(ms,excluded.ms), chars=coalesce(chars,excluded.chars), failed=coalesce(failed,excluded.failed);
      INSERT OR IGNORE INTO trails(call,n,kind,value) SELECT call,n,kind,value FROM other.trails;
      COMMIT`);
    return {runs: count("other.runs"), added: count("main.runs") - known};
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
    const worked = db.prepare(`SELECT date(r.started/1000,'unixepoch','localtime') day, count(*) requests, sum(fresh+written+cached) input,
        (SELECT min(at) FROM calls WHERE run=r.id AND phase='edit') edit,
        (SELECT min(c.at) FROM calls c JOIN trails t ON t.call=c.id WHERE c.run=r.id AND t.kind='skill' AND t.value LIKE '%shift-left') step,
        (SELECT fresh+written+cached FROM requests WHERE run=r.id ORDER BY at LIMIT 1) first,
        (SELECT fresh+written+cached FROM requests WHERE run=r.id ORDER BY at DESC LIMIT 1) last
      FROM runs r JOIN requests q ON q.run=r.id WHERE ${where} GROUP BY r.id HAVING count(*)>=15`)
      .all(...asked) as {day: string; requests: number; input: number; edit: number | null; step: number | null; first: number; last: number}[];
    const days: Day[] = [...Map.groupBy(worked, w => w.day)].sort(([a], [b]) => a < b ? 1 : -1).map(([day, list]) => ({day, runs: list.length,
      requests: middle(list.map(w => w.requests)), input: middle(list.map(w => w.input)), first: middle(list.map(w => w.first)), last: middle(list.map(w => w.last)),
      edited: list.filter(w => w.edit !== null).length, checked: list.filter(w => w.edit !== null && w.step !== null && w.step <= w.edit).length}));
    const homes = [...new Set((db.prepare("SELECT DISTINCT project FROM runs").all() as {project: string}[])
      .map(r => r.project.split("/").slice(0, 3).join("/")).filter(home => home.startsWith("/")))].sort();
    db.exec("COMMIT");
    return {runs, total: {...total, calls: phases.reduce((n, p) => n + p.calls, 0)}, phases, days, homes};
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
      left.set(id, after); total += input;
      add("what the agent wrote", output * after);
      if (first || input < requests[n - 1]!.input * 0.6) add(first ? "the first request: rules, tools and task" : "what a cut left", input * (after + 1));
    }
    for (const {request, phase, chars} of db.prepare(`SELECT c.request, c.phase, sum(c.chars) chars FROM calls c JOIN runs r ON r.id=c.run WHERE ${where} AND c.chars>0 GROUP BY 1,2`)
      .all(...asked) as {request: string; phase: string; chars: number}[]) add("output of " + phase, chars / CHARS_PER_TOKEN * (left.get(request) ?? 0));
    return [...sum].map(([cause, tokens]) => ({cause, tokens: Math.round(tokens), share: total ? tokens / total : 0})).sort((a, b) => b.tokens - a.tokens);
  } finally { db.close(); }
}

// What a run opened and searched for, in order.
export function trail(id: string) {
  const db = open();
  try {
    return db.prepare("SELECT c.at,c.phase,c.tool,c.chars,c.ms,t.kind,t.value FROM calls c JOIN trails t ON t.call=c.id WHERE c.run=? ORDER BY c.at,c.id,t.n")
      .all(id) as {at: number; phase: string; tool: string; chars: number; ms: number; kind: string; value: string}[];
  } finally { db.close(); }
}

// The title that a helper got from its starter stands beside its transcript. It is read there and kept nowhere else.
export function titles(runs: readonly string[]) {
  const db = open(), found = new Map<string, string>();
  try {
    const paths = db.prepare("SELECT path FROM files WHERE run=?");
    for (const run of runs) for (const {path} of paths.all(run) as {path: string}[]) {
      try { found.set(run, text(JSON.parse(readFileSync(path.replace(/\.jsonl$/, ".meta.json"), "utf8")).description)); } catch { /* A conversation, or gone. */ }
    }
  } finally { db.close(); }
  return found;
}
