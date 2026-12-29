// Runs the same task twice in Claude Code, once with Trace's hooks and once without, and keeps both measurements as one
// comparison for the analytics page. It starts real model runs: each pair costs model usage on the signed-in account.
//
// Usage: node bench.ts <worktree A> <worktree B> <tasks.jsonl> [--tasks 6] [--model sonnet] [--turns 40]
// Both worktrees are detached checkouts of one repository that only this command touches. A task is {"id","text","commit"}.
// Only tasks whose commit changed 2 to 12 source files are run: one file is found by chance, and many are a rewrite.
// The agent is asked which existing files the task will change, with read-only tools, at the commit before the work
// landed. The files that the commit changed grade the answer, so nobody has to judge it.
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { eligible, testFile } from "./graph.ts";
import { top } from "./index.ts";
import { recordBenchmark } from "./metrics.ts";
import { directory } from "./store.ts";

const [a, b, list, ...flags] = process.argv.slice(2);
if (!a || !b || !list) throw Error("node bench.ts <worktree A> <worktree B> <tasks.jsonl>");
const flag = (name: string, otherwise: string) => flags.includes(name) ? flags[flags.indexOf(name) + 1] ?? otherwise : otherwise;
const most = Number(flag("--tasks", "6")), model = flag("--model", "sonnet"), turns = flag("--turns", "40");
const git = (tree: string, ...args: string[]) => execFileSync("git", ["-C", tree, ...args], {encoding: "utf8", maxBuffer: 64 << 20});
for (const tree of [a, b]) if (git(tree, "status", "--porcelain").trim()) throw Error(tree + " has changes");

const hook = `node "${join(import.meta.dirname, "run.mjs")}" --hook claude`;
const one = (timeout: number, matcher?: string) => [{...(matcher ? {matcher} : {}), hooks: [{type: "command", command: hook, timeout}]}];
const withTrace = JSON.stringify({hooks: {UserPromptSubmit: one(10), PreToolUse: one(10, "Agent|Task"), SubagentStart: one(5), SubagentStop: one(20), Stop: one(20)}});
const without = JSON.stringify({disableAllHooks: true});
// No `git log` and no `git show`: the worktree's repository also holds the commit that did the task.
const tools = ["Read", "Grep", "Glob", ...["git grep", "grep", "rg", "ls", "cat", "sed -n", "head", "tail", "find", "wc"].map(c => `Bash(${c}:*)`)].join(",");
// What to do stands in the system prompt, so that the prompt is the task alone, as a person would type it.
const brief = "The user gives a task for this repository. Do not do the task. Find out which existing files will have to change for it: investigate the code with the tools that you have, and edit nothing. "
  + "End your answer with one JSON array of at most 12 paths from the root of the repository, the most certain first, and nothing after it.";

type Task = {id: string; text: string; commit: string};
async function ask(tree: string, settings: string, task: Task, changed: string[]) {
  const started = performance.now();
  // Only the project's own settings: the hooks, plugins and instructions of whoever runs this are not part of the comparison.
  const {stdout} = await promisify(execFile)("claude", ["-p", task.text, "--append-system-prompt", brief, "--model", model, "--max-turns", turns, "--output-format", "json", "--setting-sources", "project",
    "--settings", settings, "--allowedTools", tools, "--no-session-persistence"], {cwd: tree, maxBuffer: 64 << 20, timeout: 15 * 60_000}).catch(error => ({stdout: String(error.stdout ?? "")}));
  const ms = Math.round(performance.now() - started);
  let result: Record<string, any> = {};
  try { result = JSON.parse(stdout); } catch { /* Counted as a failed run. */ }
  const usage = result.usage ?? {}, count = (value: unknown) => Number.isSafeInteger(value) ? Number(value) : 0;
  const cached = count(usage.cache_read_input_tokens);
  let answer: unknown = [];
  try { answer = JSON.parse(/\[[^\[\]]*\]\s*$/.exec(String(result.result ?? "").replace(/```\s*$/, "").trim())?.[0] ?? "[]"); } catch { /* No list: nothing right. */ }
  const named = Array.isArray(answer) ? answer.filter(path => typeof path === "string").slice(0, 12) : [];
  const right = named.filter(path => changed.includes(path)).length;
  return {ms, input: count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached, cached, output: count(usage.output_tokens),
    // A run that ended in an error counts as no run, whatever it had spent by then.
    requests: result.is_error ? 0 : count(result.num_turns), passed: right > 0, answer: named, score: Math.round(1000 * right / changed.length) / 1000,
    ...(Number.isFinite(result.total_cost_usd) ? {cost: result.total_cost_usd} : {})};
}

const tasks: Task[] = readFileSync(list, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
let done = 0;
for (const task of tasks) {
  if (done >= most) break;
  const changed = git(a, "diff", "--name-only", "--no-renames", "--diff-filter=M", task.commit + "~1", task.commit).split("\n").filter(path => eligible(path) && !testFile(path));
  if (changed.length < 2 || changed.length > 12) continue;
  for (const tree of [a, b]) git(tree, "checkout", "-q", "--detach", task.commit + "~1");
  // The two runs share the minute, the machine and the provider's load. Which checkout gets Trace alternates.
  const [treeWith, treeWithout] = done % 2 ? [b, a] : [a, b];
  const [treated, control] = await Promise.all([ask(treeWith, withTrace, task, changed), ask(treeWithout, without, task, changed)]);
  const {answer: named, ...withTraceRun} = treated, {answer: plain, ...withoutRun} = control;
  recordBenchmark(directory(top(a)), {at: Date.now(), task: task.id + " · " + task.text.slice(0, 80), model: "claude " + model, snapshot: task.commit.slice(0, 16),
    without: withoutRun, with: withTraceRun, treatment: "With Trace"});
  // The answers themselves, so that a score can be checked by hand. They hold paths, so they stay beside the index.
  appendFileSync(join(directory(top(a)), "bench-answers.jsonl"), JSON.stringify({task: task.id, commit: task.commit, changed, without: plain, with: named}) + "\n", {mode: 0o600});
  done++;
  const line = (run: typeof treated) => `${(run.ms / 1000).toFixed(0)} s, ${run.requests} requests, ${run.input + run.output} tokens, ${run.cost === undefined ? "no cost" : "$" + run.cost.toFixed(2)}, ${Math.round(run.score * 100)}% of ${changed.length} files`;
  console.log(`${task.id}\n  without  ${line(control)}\n  with     ${line(treated)}`);
}
