# Trace

Trace helps coding agents find the code they need in a Git working tree. It connects definitions to callers and tests, then returns a short list of paths or selected source lines. You can run a query locally without a model, an API key, or a running server.

[Command and API reference](REFERENCE.md) · [Architecture](ARCHITECTURE.md) · [Engineering decisions and measurements](ENGINEERING.md)

## Find a definition and its callers

Use Node.js 26 or later and Git. The library runs directly from this folder. It has no package dependencies.

1. Clone this repository and open a terminal in its root. The commands on this page run from there.
2. Run the same lookup twice.

   ```sh
   node run.mjs . --symbol recordUsage
   node run.mjs . --symbol recordUsage
   ```

   Look for the definition in `index.ts`, a caller in `codex.ts`, and a test in `trace.test.ts`. On an unchanged tree, the second run should report `0 indexed` and reuse the file analyses.

3. Preview what the agent would receive for a question about the same code.

   ```sh
   node run.mjs . --context "How do recordUsage() and endTurn() handle the same turn?"
   ```

   Open the suggested locations before you edit. Trace never executes suggested commands. Omit `--context` to inspect ranked matches if the preview is empty.

To use Trace in another project, copy this directory to `trace/` at its Git root and write `node trace/run.mjs` in place of `node run.mjs`. To leave that project as it is, stay here and give its path in place of the dot.

## Review the impact of an edit

```sh
node run.mjs . --changes
node run.mjs . --context "Audit direct test coverage"
node --test
```

`--changes` shows working changes and nearby code. The audit lists modules that tests do not import directly. A test can still reach those modules through another file. Run the affected project's checks as well.

## Choose one test to inspect

From the Trace repository root, ask for a test linked to `metrics.ts`. If you have already tried it, pass its path to `--known`.

```sh
node run.mjs . --check metrics.ts
node run.mjs . --check --known feedback.test.ts metrics.ts
```

The first command suggests `feedback.test.ts`. The second suggests `trace.test.ts`. Both import `metrics.ts`. To break a tie with task words, pipe them to `--check --hint stdin`. Use `--hint source` to favor test names that share words with the source filename. A name can mislead, especially for integration tests. [Check the evidence](REFERENCE.md#one-linked-test) and run the appropriate suite yourself.

## Reuse a code graph

From the root of this repository, try a related-file lookup and a test recommendation on the same snapshot.

```sh
node --input-type=module <<'JS'
import { propagation } from "./index.ts";

const view = propagation(".");
console.table(view.rankRelated("graph.ts").slice(0, 5));
const result = view.decide({ changed: ["graph.ts"], limit: 2 });
console.dir(result, { depth: null });
JS
```

`rankRelated` follows direct imports in either direction and files that changed together in Git. Use `rankTask` for a question written in words. Rebuild the snapshot after editing files or switching commits.

`decide` explains which source each test reaches, directly or through one caller. Check `uncovered` even when you get a recommendation. Trace can abstain when it finds no link. It does not run tests or establish coverage. See the [API reference](REFERENCE.md#propagation-research-api) for planned changes, filters and partial results.

## Inspect several files and their Git activity

Pass 1 to 100 paths in one call. Quote paths with spaces. Run these examples from the root of this Trace repository.

```sh
node run.mjs . --map-batch --limit 4 -- index.ts graph.ts
```

The command checks the working tree once and prints the result of [`mapBatch`](REFERENCE.md#map-batches) as JSON. The result contains repository paths, link counts, Git activity and snapshot identifiers. It omits symbol names, source excerpts and session data.

In JavaScript you can iterate over those same entries.

```sh
node --input-type=module <<'JS'
import { mapBatch } from "./index.ts"
const { entries } = mapBatch(".", ["index.ts", "graph.ts"], 4)
for (const entry of entries) {
  if (entry) console.log(entry.path, entry.usedBy, entry.tests, entry.heat, entry.omitted)
}
JS
```

The limit applies separately to dependencies, consumers and tests. A missing file returns `null` in its original position. Heat gives more weight to recent changes. Direct links include type imports and cannot establish test coverage.

For a local dashboard, [`dashboardBatch`](REFERENCE.md#map-batches) includes symbols, words, the full map and aggregate session activity. Keep that result local.

## Connect Codex

Review [what can reach the model](ARCHITECTURE.md#what-leaves-the-process) before enabling hooks. A scoped request such as `Read source under src/ for totals() and readItems()` can include masked code in the prompt.

1. Inspect the four Trace handlers in the Dashboard checkout's `.codex/hooks.json`. When moving Trace, merge those handlers into the target project's hook file. Preserve unrelated handlers. [Hook settings](REFERENCE.md#codex-hooks) lists the command and timeouts.
2. Review the commands in `/hooks` for the trusted checkout. Confirm that the hook environment can run `node` and `git`.
3. Ask Codex how `recordUsage()` and `endTurn()` handle the same turn. After the turn ends, inspect the latest prompt record.

   ```sh
   node run.mjs . --stats --json
   ```

   Look for `source: "codex"` and compare `requests` with `measured`. The normal hooks leave the agent's tools and skills available. The optional `--source-only` launcher changes that environment.

## Connect Claude Code

The [Claude Code adapter](claude.ts) needs no change to a prompt or an agent definition. Review [what can reach the model](ARCHITECTURE.md#what-leaves-the-process) first.

1. Use the hooks as a plugin, or merge [`hooks/hooks.json`](hooks/hooks.json) into `.claude/settings.local.json` with the absolute path of `run.mjs` in place of `${CLAUDE_PLUGIN_ROOT}`. Set `TRACE_CACHE_DIR` in the command if the hooks and the CLI should share one history.
2. Ask a question about the code. Then inspect the newest record.

   ```sh
   node run.mjs . --stats --json
   ```

   Look for `source: "claude"`, and compare `requests` with `measured`.

| Event | What Trace does |
| --- | --- |
| `UserPromptSubmit` | Returns the hint as `additionalContext`. |
| `PreToolUse` on `Agent` | Finds the hint for the subagent's task. No other hook can read that task. The hint is for the first Git root that the task names, so an orchestrator in one folder can start helpers in other checkouts. The task itself is not changed: a rewritten call is reviewed twice under auto mode. |
| `SubagentStart` | Gives the subagent the hint that was just found, as `additionalContext`. |
| `SubagentStop`, `Stop`, `Interrupt` | Reads token use from the transcript, one count per model request, and compares the files with those at the start of the turn. |

Claude Code reports token use to no hook, and its transcript format is internal. The adapter checks every field that it reads and passes over a line that does not fit. A hook error prints `{}`, so Trace cannot stop a session.

## See the map and the measurements

```sh
node run.mjs . --dashboard
```

Open [the map](http://127.0.0.1:8766/map). It shows each stage of the scan in numbers, the packages with the links between them, and any file as the index holds it. [Runs](http://127.0.0.1:8766/) lists every query. [With and without](http://127.0.0.1:8766/compare) lists each task that [`bench.ts`](bench.ts) ran both ways. If the port is busy, add `--port 8876`. Stop a server you started with Ctrl+C.

The dashboard reads local records. The names and paths of runs are stored as digests, and the page shows the words that this repository has. [What is kept of a run](ARCHITECTURE.md#what-is-kept-of-a-run) lists the limits: whoever has the store and its key can test guesses, and the index of a repository holds words of its source. To measure savings, [compare equivalent tasks](ENGINEERING.md#how-to-evaluate-a-change). A single run cannot tell you how long the task would have taken without Trace.
