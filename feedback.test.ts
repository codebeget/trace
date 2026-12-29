import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { endTurn, stats, trace } from "./index.ts";
import { confidence, finish } from "./metrics.ts";
import { digest, directory } from "./store.ts";

const base = mkdtempSync(join(tmpdir(), "trace-feedback-"));
process.env.TRACE_CACHE_DIR = base;
after(() => rmSync(base, {recursive: true, force: true}));

function fixture() {
  const repo = realpathSync(mkdtempSync(join(base, "repo-"))), dir = directory(repo);
  execFileSync("git", ["init", "-q", repo]);
  const put = (file: string, text: string) => writeFileSync(join(repo, file), text);
  put("foo.ts", "import './a'; import './b'; export function foo(){}");
  for (const name of ["a","b","x"]) put(name + ".ts", "export const " + name + " = 1");
  const turn = (id: string) => ({session:"test",id});
  const ask = (id: string) => trace(repo, {prompt:"foo"}, {source:"agent",turn:turn(id)});
  const scores = () => ["a.ts","b.ts"].map(confidence(dir, "foo.ts"));
  const stop = (id: string) => {
    endTurn(repo, turn(id));
    const {changed,hits,observationGaps} = stats(repo)[0]!;
    return [changed,hits,observationGaps,...scores()];
  };
  return {repo,dir,put,ask,scores,stop};
}

test("a path observed at only one endpoint earns no votes, even on a repeated stop", () => {
  const {repo,put,ask,stop} = fixture();
  assert.deepEqual(ask("hidden").hints, ["foo.ts","a.ts","b.ts"]);
  put(".gitignore","a.ts\n");
  assert.deepEqual(stop("hidden"), [0,0,1,1,1]);
  put("b.ts","export const b = 2");
  assert.deepEqual(stop("hidden"), [0,0,1,1,1]);
  ask("visible");
  put(".gitignore","");
  assert.deepEqual(stop("visible"), [0,0,1,1,1]);
  ask("rename");
  renameSync(join(repo,"a.ts"), join(repo,"new.ts"));
  assert.deepEqual(stop("rename"), [0,0,2,1,1]);
});

test("an incomplete scan rewards only observed linked edits and never penalizes another link", () => {
  const {put,ask,stop} = fixture();
  ask("unrelated");
  put(".gitignore","b.ts\n");
  put("x.ts","export const x = 2");
  assert.deepEqual(stop("unrelated"), [1,0,1,1,1]);
  put(".gitignore","");
  ask("mixed");
  put(".gitignore","a.ts\n");
  put("b.ts","export const b = 2");
  assert.deepEqual(stop("mixed"), [1,1,1,1,2]);
  put(".gitignore","");
  assert.deepEqual(ask("complete").hints, ["foo.ts","b.ts","a.ts"]);
  put("b.ts","export const b = 3");
  assert.deepEqual(stop("complete"), [1,1,0,0,3]);
});

test("historical votes remain inspectable and legacy pending turns close without teaching the new ranker", () => {
  const {dir,put,ask,scores,stop} = fixture();
  const old = digest("foo.ts\0a.ts").slice(0,24), feedback = JSON.stringify({[old]:true});
  const id = ask("old").metrics.id!;
  const db = new DatabaseSync(join(dir, "runs.sqlite"));
  try {
    db.prepare("UPDATE turns SET pending=NULL, feedback=? WHERE run=?").run(feedback,id);
    assert.deepEqual(scores(), [1,1]);
    const pending = ask("open").metrics.id!;
    const {before,paths} = JSON.parse(String(db.prepare("SELECT pending FROM turns WHERE run=?").get(pending)!.pending));
    const links = [[digest("a.ts").slice(0,24),old]];
    db.prepare("UPDATE turns SET pending=? WHERE run=?").run(JSON.stringify({before,paths,links}), pending);
    put("a.ts","export const a = 2");
    assert.deepEqual(stop("open"), [1,1,0,1,1]);
    assert.equal(db.prepare("SELECT feedback FROM turns WHERE run=?").get(id)!.feedback, feedback);
    assert.equal(db.prepare("SELECT pending FROM turns WHERE run=?").get(pending)!.pending, null);
  } finally { db.close(); }
});

test("only a current, unambiguous stop scans and a racing session cancels attribution", () => {
  const {repo,dir,ask,scores} = fixture();
  const finishId = (session: string, id: string) => digest(session) + digest(id);
  const unexpected = (): never => assert.fail("unexpected file scan");
  const first = finishId("test","one");
  finish(dir, first, unexpected);
  ask("one");
  let reads = 0;
  finish(dir, first, () => {
    reads++;
    trace(repo, {prompt:"foo"}, {source:"agent",turn:{session:"parallel",id:"two"}});
    return [];
  });
  finish(dir, first, unexpected);
  finish(dir, finishId("parallel","two"), unexpected);
  assert.equal(reads, 1);
  assert.deepEqual(stats(repo).map(r => r.changed), [undefined,undefined]);
  assert.deepEqual(scores(), [1,1]);
  ask("three");
  const last = finishId("test","three");
  finish(dir, last, () => { reads++; return []; });
  finish(dir, last, unexpected);
  assert.equal(reads, 2);
  assert.equal(stats(repo)[0]?.observationGaps, 4);
});
