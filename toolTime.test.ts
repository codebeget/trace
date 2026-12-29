import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { sessionToolTime } from "./sessions.ts";
import { toolTime, type ToolTiming } from "./toolTime.ts";

const window = {since: 4, until: 24};
const interval = (at: number, finished: number) => ({at, finished, ms: finished-at});

test("occupied tool time counts each millisecond once and ends before a simultaneous start", () => {
  const disjoint = [interval(14, 24), interval(4, 14)];
  const result = toolTime(disjoint, window);
  assert.deepEqual([result.elapsedMs, result.occupiedMs, result.peak], [20, 20, 1]);
  const calls = [...disjoint, interval(8, 10), interval(8, 10), interval(2, 6), interval(23, 25)];
  const mixed = toolTime(calls, window);
  assert.deepEqual([mixed.elapsedMs, mixed.occupiedMs, mixed.peak, mixed.clipped], [27, 20, 3, 2]);
  let seed = 73;
  const next = () => (seed = (seed * 48271) % 2147483647) % 32;
  for (let sample = 0; sample < 250; sample++) {
    const rows = Array.from({length: next()}, () => interval(next(), next()));
    const counts = Array.from({length: 20}, (_,i) => rows.filter(r => r.at <= 4+i && 4+i < r.finished).length);
    const timing = toolTime(rows, window);
    assert.equal(timing.elapsedMs, counts.reduce((sum,n) => sum+n, 0));
    if (!rows.length || rows.some(r => r.finished >= r.at)) {
      assert.equal(timing.occupiedMs, counts.filter(n => n>0).length);
      assert.equal(timing.peak, Math.max(...counts));
    }
    assert.deepEqual(timing, toolTime(rows.toReversed(), window));
  }
});

test("missing boundaries cannot be recovered from reported durations", () => {
  const censored: ToolTiming[] = [{at: null, finished: 12, ms: 2}, {at: 5, finished: null, ms: 15}];
  assert.equal(toolTime(censored, window).occupiedMs, null);
  const timing = toolTime([...censored, {at: 8, finished: 12, ms: 99}, interval(7,7), interval(1,4),
    interval(24,27), interval(12,11), interval(1.5,5), {at: NaN, finished: 5, ms: null}], window);
  assert.deepEqual(timing, {calls: 9, reported: 6, reportedMs: 122, elapsedMs: 4, occupiedMs: 4, peak: 1,
    missing: 2, zero: 1, outside: 2, invalid: 3, positive: 1, clipped: 0});
  assert.throws(() => toolTime([], {since: 1, until: 1}), RangeError);
  const max = Number.MAX_SAFE_INTEGER;
  assert.throws(() => toolTime([interval(0,max),interval(0,max)], {since: 0,until:max}), RangeError);
  function* endless() { while (true) yield interval(0,0); }
  assert.throws(() => toolTime(endless(), window), RangeError);
});

test("session timing covers the full filtered cohort without inferring finishes on legacy databases", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY, ended INTEGER, kind TEXT, project TEXT);
      CREATE TABLE calls(id TEXT PRIMARY KEY, run TEXT, at INTEGER, ms INTEGER);
      INSERT INTO runs VALUES ('a',20,'main','/a'),('b',21,'helper','/a/b'),('c',24,'helper','/ab');
      INSERT INTO calls VALUES('1','a',5,9),('2','b',6,10),('3','c',4,20);`);
    const cohort = {under: "/a"};
    const legacy = sessionToolTime(db, window, cohort);
    assert.deepEqual([legacy.reportedMs,legacy.occupiedMs,legacy.peak,legacy.missing], [19,null,null,2]);
    db.exec("CREATE TABLE tool_detail(id TEXT PRIMARY KEY)");
    assert.deepEqual(sessionToolTime(db, window, cohort), legacy);
    db.exec(`ALTER TABLE tool_detail ADD COLUMN finished INTEGER;
      INSERT INTO tool_detail VALUES('1',15),('2',16),('3',24);
      PRAGMA query_only=ON;`);
    const timing = sessionToolTime(db, window, cohort);
    assert.deepEqual([timing.calls,timing.reportedMs,timing.elapsedMs,timing.occupiedMs,timing.peak], [2,19,20,11,2]);
    assert.equal(sessionToolTime(db, window, {kind:"helper", since:21, ...cohort}).calls, 1);
    assert.equal(sessionToolTime(db, window, {since:22, ...cohort}).calls, 0);
  } finally { db.close(); }
});
