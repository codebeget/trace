import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { digest } from "./store.ts";
import type { Entry } from "./graph.ts";

export type Metrics = {
  id?: number; source: "cli" | "library" | "codex" | "claude" | "bench" | "agent"; snapshot?: string; mode: string;
  total: number; indexed: number; reused: number; bytes: number; edges: number;
  skipped: number; matches: number; scanMs: number; ms: number; ok: boolean; recorded: boolean; opened?: number;
  hints?: number; contextBytes?: number; baselineBytes?: number; hits?: number; changed?: number;
  /** Paths observed at just one endpoint. Only comparable edits contribute to changed and hits. */
  observationGaps?: number;
  requests?: number; measured?: number; input?: number; cached?: number; output?: number;
  first?: {input:number; cached:number};
  pairedBaseline?: number; pairedInput?: number;
};
type Run = Metrics & {id: number; at: number};
export type Turn = {key: string; files: Entry[]; suggested: string[]; linked: string[]};

function database<T>(dir: string, write: boolean, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, "runs.sqlite"), {timeout: 1500});
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS benchmarks(at INTEGER NOT NULL, snapshot TEXT NOT NULL,
        detail TEXT NOT NULL, PRIMARY KEY(at,snapshot));
      CREATE TABLE IF NOT EXISTS turns(key TEXT PRIMARY KEY, run INTEGER REFERENCES runs(id) ON DELETE CASCADE,
        pending TEXT, feedback TEXT);
      CREATE TABLE IF NOT EXISTS attempts(turn TEXT REFERENCES turns(key) ON DELETE CASCADE, attempt TEXT,
        PRIMARY KEY(turn,attempt))`);
    if (write) db.exec("BEGIN IMMEDIATE");
    const result = fn(db);
    if (write) db.exec("COMMIT");
    return result;
  } finally { db.close(); }
}

export const runs = (dir: string): Run[] => database(dir, false, db =>
  db.prepare("SELECT id, detail FROM runs ORDER BY id DESC").all().map(r => ({...JSON.parse(String(r.detail)), id: Number(r.id)})));

const fingerprint = (name: string) => digest(name).slice(0, 24);
const linkKey = (seed: string, path: string) => fingerprint(seed + "\0" + path);
// Version both endpoints. An older process can still finish a turn opened by a newer one.
const feedbackVersion = 2;
const verifiedKey = (key: string) => feedbackVersion + ":" + key;
type FileStamp = Pick<Entry,"path" | "hash">;
const snapshot = (files: FileStamp[]) => Object.fromEntries(files.map(f => [fingerprint(f.path), f.hash.slice(0,24)]));

// Only break ties among graph neighbours. A new branch starts neutral and saturates after two hits.
export function confidence(dir: string, seed: string) {
  const counters = new Map<string, number>();
  try {
    database(dir, false, db => {
      for (const row of db.prepare("SELECT feedback FROM turns WHERE feedback IS NOT NULL ORDER BY run").iterate()) {
        for (const [key, hit] of Object.entries(JSON.parse(String(row.feedback)))) {
          counters.set(key, Math.max(0, Math.min(3, (counters.get(key) ?? 1) + (hit ? 1 : -1))));
        }
      }
    });
  } catch { /* The graph still works without telemetry. */ }
  return (path: string) => counters.size ? counters.get(verifiedKey(linkKey(seed, path))) ?? 1 : 1;
}

export function record(dir: string, metrics: Metrics, turn?: Turn) {
  const pending = turn && JSON.stringify({version: feedbackVersion, before: snapshot(turn.files), paths: turn.suggested.map(fingerprint),
    links: turn.linked.map(path => [fingerprint(path), linkKey(turn.suggested[0]!, path)])});
  return database(dir, true, db => {
    if (turn) {
      const existing = db.prepare("SELECT run FROM turns WHERE key=?").get(turn.key);
      if (existing) return Number(existing.run);
    }
    const id = Number(db.prepare("INSERT INTO runs(detail) VALUES (?)").run(JSON.stringify({at: Date.now(), ...metrics})).lastInsertRowid);
    if (turn) {
      // Parallel writers make ownership ambiguous. Discard stale snapshots and suppress learning on overlap.
      db.prepare("UPDATE turns SET pending=NULL WHERE pending IS NOT NULL AND (substr(key,1,64)=? OR run IN (SELECT id FROM runs WHERE json_extract(detail,'$.at') < unixepoch('now','-1 day') * 1000))")
        .run(turn.key.slice(0,64));
      const busy = db.prepare("UPDATE turns SET pending='overlap' WHERE pending IS NOT NULL").run().changes;
      db.prepare("INSERT INTO turns(key,run,pending) VALUES (?,?,?)").run(turn.key, id, busy ? "overlap" : pending!);
    }
    db.exec("DELETE FROM runs WHERE id <= (SELECT max(id) FROM runs) - 512");
    return id;
  });
}

function update(dir: string, key: string, edit: (run: Metrics, db: DatabaseSync, pending: string | null) => void, expectedRun?: number) {
  database(dir, true, db => {
    const row = db.prepare("SELECT run,detail,pending FROM turns JOIN runs ON run=id WHERE key=?").get(key);
    if (!row || (expectedRun !== undefined && row.run !== expectedRun)) return;
    const run = JSON.parse(String(row.detail));
    edit(run, db, row.pending as string | null);
    db.prepare("UPDATE runs SET detail=? WHERE id=?").run(JSON.stringify(run), row.run!);
  });
}

export function finish(dir: string, key: string, files: FileStamp[] | (() => FileStamp[])) {
  // A repeated stop, an unknown turn and overlapping turns need no file reads.
  // Scan outside the writer lock, then recheck the run and current pending state.
  const start = database(dir, false, db => db.prepare(
    "SELECT run, pending <> 'overlap' AS observe FROM turns WHERE key=? AND pending IS NOT NULL"
  ).get(key));
  if (!start) return;
  const after = start.observe ? snapshot(typeof files === "function" ? files() : files) : undefined;
  update(dir, key, (run, db, pending) => {
    if (!pending) return;
    let feedback = null;
    if (pending !== "overlap") {
      if (!after) return;
      const {version, before, paths, links}: {
        version?: number; before: Record<string,string>; paths: string[]; links: [string,string][];
      } = JSON.parse(pending);
      const changed = new Set<string>();
      let gaps = 0;
      for (const path of Object.keys(before)) {
        if (after[path] === undefined) gaps++;
        else if (before[path] !== after[path]) changed.add(path);
      }
      for (const path of Object.keys(after)) if (before[path] === undefined) gaps++;
      run.observationGaps = gaps;
      run.changed = changed.size;
      run.hits = paths.filter(k => changed.has(k)).length;
      if (version === feedbackVersion && changed.size && links.length) {
        // A negative vote on a visible neighbour can promote a missing one indirectly.
        const votes: Record<string,boolean> = {};
        for (const [path,k] of links) {
          const hit = changed.has(path);
          if (hit || (!gaps && before[path] !== undefined)) votes[verifiedKey(k)] = hit;
        }
        if (Object.keys(votes).length) feedback = JSON.stringify(votes);
      }
    }
    db.prepare("UPDATE turns SET pending=NULL,feedback=? WHERE key=?").run(feedback, key);
  }, Number(start.run));
}

const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

type Timing = {clientMs: number; hookMs: number; toolMs: number; overlapMs: number; queryMs: number; readBytes: number}
  & ({firstTokenMs: number; streamingMs: number} | {firstTokenMs?: never; streamingMs?: never});
// `cost` is what the harness itself reports for the run, in US dollars. `score` is how good the answer was, from 0 to 1,
// where a grader can say more than passed or failed.
type TaskRun = {ms: number; input: number; cached: number; output: number; tools?: number; passed: boolean; timing?: Timing;
  requests?: number; first?: Metrics["first"]; cost?: number; score?: number};
export type Comparison = {
  at: number; task: string; model: string; snapshot: string; without: TaskRun; with: TaskRun;
  treatment?: string; controls?: {name: string; run: TaskRun}[];
  rateCard?: "gpt-6.3-astra-standard";
};

export function recordBenchmark(dir: string, comparison: Comparison) {
  const {at, task, model, snapshot} = comparison;
  if (!count(at) || at > 8.64e15 || ![task, model, snapshot].every(s => typeof s === "string" && s.trim() && s.length <= 512))
    throw Error("Expected timestamp, task, model and snapshot");
  const validate = ({ms,input,cached,output,tools,passed,timing,first,requests,cost,score}: TaskRun) => {
    if (!Number.isFinite(ms) || ms < 0 || ![input,cached,output].every(count) || cached > input ||
        (tools !== undefined && !count(tools)) || typeof passed !== "boolean" || (requests !== undefined && !count(requests)) ||
        (cost !== undefined && !(Number.isFinite(cost) && cost >= 0)) || (score !== undefined && !(score >= 0 && score <= 1))) throw Error("Invalid task measurements");
    if (first && (!count(requests) || !requests || !count(first.input) || !count(first.cached) ||
        first.cached > first.input || first.cached > cached || first.input-first.cached > input-cached ||
        (requests === 1 && (first.input !== input || first.cached !== cached)))) throw Error("Invalid first request");
    const run = {ms,input,cached,output,tools,passed,cost,score,
      ...(first ? {requests,first:{input:first.input,cached:first.cached}} : requests !== undefined ? {requests} : {})};
    if (!timing) return run;
    const {clientMs,hookMs,toolMs,overlapMs,queryMs,readBytes,firstTokenMs,streamingMs} = timing;
    const measured = firstTokenMs !== undefined || streamingMs !== undefined;
    if (![clientMs,hookMs,toolMs,overlapMs,queryMs,readBytes].every(count) || overlapMs > Math.min(hookMs,toolMs)
        || queryMs > hookMs || (measured && (!count(firstTokenMs) || !count(streamingMs)))
        || clientMs + hookMs + (toolMs - overlapMs) + (firstTokenMs ?? 0) + (streamingMs ?? 0) > ms)
      throw Error("Invalid task timing");
    return {...run,timing:{clientMs,hookMs,toolMs,overlapMs,queryMs,readBytes,firstTokenMs,streamingMs}};
  };
  const {rateCard,treatment} = comparison;
  if (rateCard !== undefined && rateCard !== "gpt-6.3-astra-standard") throw Error("Unknown rate card");
  const controls = comparison.controls?.map(({name,run}) => ({name,run:validate(run)}));
  for (const label of [treatment ?? "With Trace", ...(controls ?? []).map(c=>c.name)]) {
    if (typeof label !== "string" || !label.trim() || label.length > 64) throw Error("Invalid variant label");
  }
  const detail = JSON.stringify({at,task,model,snapshot,without:validate(comparison.without),with:validate(comparison.with),treatment,controls,rateCard});
  database(dir, true, db => {
    db.prepare("INSERT OR IGNORE INTO benchmarks VALUES (?,?,?)").run(at, snapshot, detail);
    db.exec("DELETE FROM benchmarks WHERE rowid IN (SELECT rowid FROM benchmarks ORDER BY at DESC, snapshot LIMIT -1 OFFSET 512)");
  });
}

export const comparisons = (dir: string): Comparison[] => database(dir, false, db =>
  db.prepare("SELECT detail FROM benchmarks ORDER BY at DESC, snapshot").all().map(r => JSON.parse(String(r.detail))));

// Every request of a turn in one transaction: a long turn has hundreds, and a hook has seconds.
export function attempts(dir: string, key: string, list: readonly (readonly [id: string, usage?: Record<string, unknown>])[]) {
  if (list.length) update(dir, key, (run, db) => {
    const insert = db.prepare("INSERT OR IGNORE INTO attempts VALUES (?,?)");
    for (const [id, usage] of list) {
      if (id && !insert.run(key, digest(id)).changes) continue;
      run.requests = (run.requests ?? 0) + 1;
      const {input_tokens: input, output_tokens: output, cached_input_tokens: cached} = usage ?? {};
      if (!count(input) || !count(output)) continue;
      run.measured = (run.measured ?? 0) + 1;
      run.input = (run.input ?? 0) + input;
      run.output = (run.output ?? 0) + output;
      if (count(cached) && cached <= input) {
        if (run.requests === 1) run.first = {input,cached};
        run.cached = (run.cached ?? 0) + cached;
      }
    }
  });
}
export const attempt = (dir: string, key: string, id: string, usage?: Record<string, unknown>) =>
  attempts(dir, key, [usage === undefined ? [id] : [id, usage]]);

// Only a caller with a matched control can measure whole-task input savings.
export function pair(dir: string, id: number, baseline: number, input: number) {
  if (![id, baseline, input].every(count) || !id) throw Error("Expected a run ID and nonnegative integer token counts");
  database(dir, true, db => {
    const row = db.prepare("SELECT detail FROM runs WHERE id=?").get(id);
    if (!row) throw Error("Run not found");
    const run: Metrics = JSON.parse(String(row.detail));
    if (!run.ok || run.mode !== "prompt") throw Error("Choose a successful prompt run");
    if (run.pairedBaseline != null && (run.pairedBaseline !== baseline || run.pairedInput !== input)) throw Error("Run already paired");
    db.prepare("UPDATE runs SET detail=? WHERE id=?").run(JSON.stringify({...run, pairedBaseline: baseline, pairedInput: input}), id);
  });
}
