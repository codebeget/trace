import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { directory } from "./store.ts";

/** What was changed and what was read, for each file. `heat` counts a change half as much after each 60 later commits; `recent` counts those 60.
 *  `read` is an estimate: the output of a call that names several files is split evenly among them. */
export type Ground = {path: string; changes: number; recent: number; heat: number; runs: number; read: number};

const COMMITS = 2000, HALF = 60;

export function gitHeat(root: string, paths: readonly string[], revision: string) {
  const rows = new Map(paths.map(path => [path, {path, changes: 0, recent: 0, heat: 0, runs: 0, read: 0} as Ground]));
  if (!revision || !rows.size) return rows;
  const log = execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", "log", "--root", "--no-merges", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-show-signature",
    "--name-only", "-z", "--format=%x00", "-n", String(COMMITS), "--end-of-options", revision, "--"], {encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000});
  // Only Git's first path in each commit has a newline prefix. A filename can contain a newline too.
  log.split("\0\0").slice(1).forEach((commit, age) => {
    for (const path of new Set(commit.replace(/^\0?\n/, "").split("\0"))) {
      const row = rows.get(path);
      if (row) { row.changes++; if (age < HALF) row.recent++; row.heat += 0.5 ** (age / HALF); }
    }
  });
  return rows;
}

export function ground(root: string, paths: readonly string[], since: number, revision = "HEAD"): Ground[] {
  const rows = gitHeat(root, paths, revision);
  for (const [path, {runs, read}] of readings(new Set(paths), since)) Object.assign(rows.get(path)!, {runs, read});
  return [...rows.values()];
}

// Characters that agents got from each file. A run belongs to this repository when most of the paths it opened are here:
// copies of the repository lie in other folders, and other projects have a README too.
function readings(here: Set<string>, since: number) {
  const sums = new Map<string, {runs: number; read: number}>(), file = join(directory("sessions"), "sessions.sqlite");
  if (!existsSync(file)) return sums;
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const rows = db.prepare(`SELECT c.run, t.value, sum(c.chars*1.0/(SELECT count(*) FROM trails o WHERE o.call=c.id AND o.kind='path')) chars
      FROM calls c JOIN trails t ON t.call=c.id WHERE t.kind='path' AND c.phase IN ('read','search') AND c.at>=? AND c.chars>0 GROUP BY c.run,t.value`)
      .all(since) as {run: string; value: string; chars: number}[];
    for (const list of Map.groupBy(rows, row => row.run).values()) {
      const found = list.map(row => ({path: locate(row.value, here), deep: row.value.includes("/"), chars: row.chars}));
      const deep = found.filter(row => row.deep);
      if (!deep.length || deep.filter(row => row.path).length * 2 < deep.length) continue;
      const mine = new Map<string, number>();
      for (const {path, chars} of found) if (path) mine.set(path, (mine.get(path) ?? 0) + chars);
      for (const [path, chars] of mine) {
        const sum = sums.get(path) ?? {runs: 0, read: 0};
        sums.set(path, {runs: sum.runs + 1, read: sum.read + chars});
      }
    }
  } finally { db.close(); }
  return sums;
}

// The longest end of the path that is a file here: /anywhere/copy-3/src/a.ts is src/a.ts.
function locate(value: string, here: Set<string>) {
  for (let path = value.replace(/^\.?\//, ""); path; path = path.includes("/") ? path.slice(path.indexOf("/") + 1) : "") if (here.has(path)) return path;
}

/** The cells of the map in order, each with its file or empty. A file keeps its cell, so that a person can learn the map. */
export function settle(files: readonly {path: string; group: string}[], before: readonly (string | null)[]): (string | null)[] {
  const group = new Map(files.map(f => [f.path, f.group])), cells = before.map(path => path !== null && group.has(path) ? path : null);
  const sorted = [...files].sort((a, b) => a.group < b.group ? -1 : a.group > b.group ? 1 : a.path < b.path ? -1 : 1).map(f => f.path);
  // The first map, or one that is mostly holes after many files went.
  if (cells.filter(path => path !== null).length * 2 <= cells.length) return spread(sorted, group);
  const at = new Map(cells.flatMap((path, n) => path === null ? [] : [[path, n] as const]));
  for (const [n, path] of sorted.entries()) {
    if (at.has(path)) continue;
    // Beside the file before it in the list, or the one after it when that one is of the same package.
    const beside = [sorted[n - 1], sorted[n + 1]].find(p => p !== undefined && at.has(p) && group.get(p) === group.get(path));
    const from = beside === undefined ? -1 : at.get(beside)!;
    let free = -1;
    for (let step = 1; beside !== undefined && step <= 60 && free < 0; step++) free = [from + step, from - step].find(n => cells[n] === null) ?? -1;
    // A new package, or a package with no room left, goes on at the end of the map. Nothing else moves.
    if (free < 0) { free = cells.length; cells.push(path, null, null, null); }
    cells[free] = path; at.set(path, free);
  }
  return cells;
}

// A new map, with one free cell after each eight files and three at the end of each package for what comes later.
const spread = (sorted: readonly string[], group: ReadonlyMap<string, string>) => sorted.flatMap((path, n) =>
  group.get(path) !== group.get(sorted[n + 1] ?? "") ? [path, null, null, null] : n % 8 === 7 ? [path, null] : [path]);

export function cells(dir: string, files: readonly {path: string; group: string}[]) {
  const file = join(dir, "territory.json");
  let before: (string | null)[] = [];
  try { before = JSON.parse(readFileSync(file, "utf8")); } catch { /* The first map, or a damaged one. */ }
  const now = settle(files, before);
  if (now.length !== before.length || now.some((path, n) => path !== before[n])) writeFileSync(file, JSON.stringify(now), {mode: 0o600});
  return now;
}
