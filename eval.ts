// Replays finished tasks. Each task is judged at the commit before its work landed, so Trace knows nothing of the answer.
// Usage: node eval.ts <detached worktree> <tasks.jsonl> [--limit 16] [--json]
// A task is {"id", "text", "commit"}: the request as it was written before the work, and the commit that did it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { eligible, testFile } from "./graph.ts";
import { trace, type Hit } from "./index.ts";

const [worktree, list, ...flags] = process.argv.slice(2);
if (!worktree || !list) throw Error("node eval.ts <detached worktree> <tasks.jsonl>");
const limit = Number(flags[flags.indexOf("--limit") + 1] ?? 16) || 16;
const git = (...args: string[]) => execFileSync("git", ["-C", worktree, ...args], {encoding: "utf8", maxBuffer: 64 * 1024 * 1024});
if (git("status", "--porcelain").trim()) throw Error("The worktree has changes. Use one that only this command touches.");

type Task = {id: string; text: string; commit: string};
const tasks: Task[] = readFileSync(list, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const rows = [];
for (const {id, text, commit} of tasks) {
  // Only files that existed before: no tool can name a file that the work creates.
  const changed = git("diff", "--name-only", "--no-renames", "--diff-filter=M", commit + "~1", commit).split("\n")
    .filter(path => eligible(path) && !testFile(path));
  if (!changed.length) continue;
  git("checkout", "-q", "--detach", commit + "~1");
  const result = trace(worktree, {prompt: text, limit});
  const paths = (hits: readonly unknown[]) => (hits as Hit[]).map(hit => hit.path);
  const right = (names: string[]) => names.filter(name => changed.includes(name)).length;
  const files = paths(result.files), wider = [...files, ...paths(result.related)];
  rows.push({id, changed: changed.length, listed: files.length, right: right(files), widerListed: wider.length, widerRight: right(wider),
    hinted: result.hints.filter(path => !testFile(path)).length, hintRight: right(result.hints), bytes: Buffer.byteLength(result.context),
    score: (result.files[0] as Hit | undefined)?.score ?? null, ms: result.metrics.ms,
    ranked: (result.files as Hit[]).map(hit => [hit.score ?? null, changed.includes(hit.path) ? 1 : 0])});
}
const sum = (field: keyof typeof rows[number]) => rows.reduce((n, row) => n + Number(row[field] ?? 0), 0);
const share = (part: number, whole: number) => whole ? Math.round(1000 * part / whole) / 10 : 0;
const hinted = rows.filter(row => row.bytes > 0);
const summary = {
  tasks: rows.length,
  rightStart: rows.filter(row => row.right > 0).length,
  recall: share(sum("right"), sum("changed")), precision: share(sum("right"), sum("listed")),
  widerRecall: share(sum("widerRight"), sum("changed")), widerPrecision: share(sum("widerRight"), sum("widerListed")),
  hints: hinted.length, hintsWithARightFile: hinted.filter(row => row.hintRight > 0).length,
  hintPrecision: share(sum("hintRight"), sum("hinted")), hintRecall: share(sum("hintRight"), sum("changed")),
  hintBytes: Math.round(sum("bytes") / (hinted.length || 1)),
  medianMs: rows.map(row => row.ms).sort((a, b) => a - b)[rows.length >> 1] ?? 0,
};
console.log(flags.includes("--json") ? JSON.stringify({summary, rows}) : summary);
