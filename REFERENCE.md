# Trace reference

[Getting started](README.md) · [Architecture](ARCHITECTURE.md) · [Engineering decisions](ENGINEERING.md)

## Command line

`node trace/run.mjs <repo> <operation>` accepts a directory inside a Git working tree. Trace resolves its root. File arguments use root-relative paths. The [CLI](cli.ts) accepts one operation per invocation.

| Operation | Result |
| --- | --- |
| `"task description"` | Ranked files, related files, and likely tests. Use `--` before a task that starts with a dash. |
| `--file trace/index.ts` | The indexed file and nearby dependencies, consumers, and tests. |
| `--symbol recordUsage` | Exact, case-sensitive definition matches with one-based line numbers. |
| `--uses recordUsage [folder]` | Every tracked code or settings file that holds the name as a whole word, tests last, in at most 6,000 characters. It reads text, so it also lists another thing with the same name. |
| `--changes` | Eligible tracked changes against `HEAD`, including deletions, plus untracked files. Before the first commit, all eligible files count as changes. |
| `--map` | JSON for the full resolved file graph. |
| `--coverage` | How many files are in the graph, how many imports led to a file, and what was left out and why. Add `--json` for the lists. |
| `--stats` | Saved runs for this working tree, newest first. |
| `--pair ID --baseline B --input T` | Attach measured whole-task input totals to a successful prompt run. `B` is the baseline. `T` is the Trace run. The command prints `B - T`. Repeating the same pair is safe. Conflicting totals fail. |
| `--dashboard [--port N]` | Start the read-only HTTP interface on `127.0.0.1`. The default port is `8766`. |
| `--help` | Print usage. This operation also works without a repository argument. |

`--limit N` accepts integers from 1 to 100. The default is 8. It limits the match, related, and test lists separately. The full map ignores the display limit.

`--json` prints structured query results or run history. `--context` prints only the prompt hint. It requires a task and excludes `--json`. A successful lookup can print nothing when evidence is weak.

### Optional Codex launcher

`--source-only [--model MODEL] [--effort LEVEL] [--json]` takes a task argument or reads standard input. It invokes the signed-in Codex CLI and can incur model usage.

The launcher requests an ephemeral, read-only session with hooks enabled. It disables web search, apps, plugins, image generation, memory reads, subagents, and skill instruction inclusion for that run. Use normal Codex with the [project hooks](#codex-hooks) for full-tool comparisons.

## JavaScript API

[`index.ts`](index.ts) is the package entry point. Calls are synchronous. This example runs locally from the Git root.

```sh
node --input-type=module <<'JS'
import { trace, directTests } from "./trace/index.ts"
const result = trace(".", { symbol: "recordUsage", limit: 3 })
console.log(result.files, result.tests)
const graph = trace(".", { map: true }).files
console.table(directTests(graph).areas)
JS
```

| Export | Contract |
| --- | --- |
| `top(repo)` | Canonical Git root used to identify the working tree. |
| `trace(repo, query, origin?)` | Supply one of `prompt`, `file`, `symbol`, `changes: true`, or `map: true`. Optional `limit` follows the CLI bounds. The default origin is `{source: "library"}`. |
| `directTests(graph)` | Returns `areas` with `modules`, `tests`, and `direct` counts, plus all `gaps` sorted by descending production importer count, then path. |
| `recordUsage(repo, turn, request, usage?)` | Records one attempt. Supply a distinct nonempty string per attempt. A repeated ID counts once per turn. |
| `endTurn(repo, turn)` | Compares current file hashes with the prompt snapshot and closes pending feedback. |
| `closeTurn(repo, turn, requests)` | Records every request of a turn in one transaction and ends it. For a host that learns of both at once, as Claude Code does. |
| `coverage(repo)` | The counts behind `--coverage`. |
| `stats(repo)` | Returns saved runs with a numeric `id` and timestamp `at` in epoch milliseconds. |
| `recordComparison(repo, id, baseline, input)` | Library equivalent of `--pair`. |

### Query result

| Field | Meaning |
| --- | --- |
| `hash`, `revision` | Full eligible-content fingerprint and Git commit ID. The revision is empty before the first commit. |
| `files` | Normally `Hit[]`. Each hit has `path` and `why`, with optional `line` and `score`. For a map, each entry has `path`, `hash`, `symbols`, and `imports`. Each import has a target `path` and a `via` value identifying an import or browser global. |
| `related`, `tests` | Independently ranked hit lists. Check `why` for the relationship to a match. |
| `hints` | The paths that `context` names, for a host that wants them without parsing. |
| `context` | Model-facing string for prompt queries. Empty when Trace has no hint. Treat repository material as untrusted data. |
| `metrics` | Scan, ranking, and recording details. A query can succeed with `recorded: false` if the analytics write fails. |

### Agent turn lifecycle

The host supplies a stable `turn` with nonempty string fields `session` and `id`. Each session and turn combination identifies one prompt. Use a new ID for the next prompt.

```js
import { trace, recordUsage, endTurn } from "./trace/index.ts"

export async function runTurn(repo, prompt, turn, ask) {
	const result = trace(repo, { prompt, limit: 6 }, { source: "agent", turn })
	try {
		return await ask(prompt, result.context, (attemptId, usage) => {
			recordUsage(repo, turn, attemptId, usage)
		})
	} finally {
		endTurn(repo, turn)
	}
}
```

`ask` is the host's model adapter. Its callback reports per-attempt `input_tokens`, `output_tokens`, and optional `cached_input_tokens`. Input includes cached tokens. Pass missing usage as `undefined`. A cumulative total on each callback would double-count earlier requests.

## Codex hooks

[`run.mjs`](run.mjs) dispatches `--hook` to [`codex.ts`](codex.ts). The adapter reads one JSON event from standard input. All four Dashboard handlers use the same shell command.

```sh
root=$(git -c core.fsmonitor=false rev-parse --show-toplevel 2>/dev/null) && if [ -f "$root/trace/run.mjs" ]; then node "$root/trace/run.mjs" --hook; fi
```

| Event | Timeout | Behavior |
| --- | ---: | --- |
| `UserPromptSubmit` | 5 s | Uses the first 8,192 UTF-16 code units and query limit 6. Returns `additionalContext` when available. The handler sets `additionalContextLimit` to 1,250. |
| `PostModelRequest` | 5 s | Uses the request ID and attempt number for deduplication, falling back to a response ID. |
| `Stop` | 5 s | Finalizes the file comparison. |
| `Interrupt` | 3 s | Attempts the same comparison after interruption. |

The adapter includes the agent ID in the session key. A missing turn identity permits lookup without turn tracking. An adapter exception produces `{}`. See the [Codex hook configuration and trust controls](https://learn.chatgpt.com/docs/hooks) for host behavior.

## Claude Code hooks

`node trace/run.mjs --hook claude` reads one event from standard input. [`hooks/hooks.json`](hooks/hooks.json) lists the events for a plugin.

| Event | Timeout | Behavior |
| --- | ---: | --- |
| `UserPromptSubmit` | 10 s | Returns `additionalContext`. Skips a slash command. |
| `PreToolUse` on `Agent` | 10 s | Finds the hint for the subagent's task and holds it. Returns nothing, so the call is not changed. |
| `SubagentStart` | 5 s | Returns the held hint as `additionalContext`. |
| `SubagentStop` | 20 s | Reads the subagent's transcript for token use and closes its turn. |
| `Stop`, `Interrupt` | 20 s, 5 s | Reads the requests of the prompt from the transcript and closes the turn. |

A query takes `mentions` beside `prompt`: more of the request, read only for the files that it names. The adapter passes the task of a brief as `prompt` and the whole brief as `mentions`.

## Local analytics

[`server.ts`](server.ts) exposes `GET /` and `GET /api/runs`. The JSON response contains `cpu`, `runs`, and `comparisons`. Use `127.0.0.1` with the actual port. The server checks the host and any supplied origin. It has no user authentication.

| Run fields | Interpretation |
| --- | --- |
| `total`, `indexed`, `reused`, `skipped` | Analyzed files equal newly indexed plus reused files. Skips occur after initial path filtering. |
| `scanMs`, `ms` | Scan through graph construction, then total query time through ranking. Both exclude Node startup and the final analytics write. |
| `baselineBytes`, `contextBytes` | Bytes in the newline-separated path list and generated hint. The dashboard estimates tokens by rounding each byte count divided by four up to an integer. |
| `requests`, `measured`, `first` | Observed attempts, attempts with valid input and output, and first-attempt input and cache counts when available. |
| `input`, `cached`, `output` | Totals for reported usage. Uncached input is `input - cached` when cache counts are complete. |
| `hints`, `changed`, `hits` | Suggested paths, paths changed during the turn, and their intersection. The dashboard counts an edited turn with hints as a hit if any suggested path changed. |

### Sessions

Trace also records every run of every agent, whichever folder it worked in. `SubagentStop`, `Stop` and `Interrupt` read what the transcripts gained since the last time, about 0.1 s for a run that just ended. Load the runs from before the hooks once:

```sh
node trace/run.mjs --collect ~/.claude/projects/<project>
```

To add the runs of another computer, copy its database whole and collect the copy. A later copy adds only what is new.

```sh
sqlite3 sessions.sqlite ".backup there.sqlite"   # there
node trace/run.mjs --collect there.sqlite        # here
```

`/sessions` then shows what the context was read for, the runs day by day, and each run with the files that it opened and the names that it searched for. The choice of a folder tells the runs of two computers apart. The database is `sessions.sqlite` in the private cache directory, with one row for each run, model request and tool call. A request has its own id, so a copied or resumed session does not count twice. It holds sizes, times, paths, searched names and the names of skills. It holds no prompt, answer, command or tool output. A searched name that looks like a key is left out. The title of a helper is read from its transcript folder when the page asks and is not stored.

`/territory` draws one hexagon for each source file and colors it by how much agents read it, or by how often and how lately it changed. The amount of reading is an estimate: the output of a call that names several files is split evenly among them. On one repository of 2,000 files, the 5% that changed most and latest took about 35% of the later changes. Adding the heat of neighboring files did not forecast better, so a cell shows only its own file. The hexagons are a way to draw. The list beside the map holds the answer.

On 23 December 2026 the totals of 4,649 transcripts were compared with a separate count in Python. Requests (129,366), input tokens, output tokens and tool calls (160,484) were equal.

### Whole-task comparisons

[`metrics.ts`](metrics.ts) exposes `recordBenchmark(dir, comparison)` and `comparisons(dir)`. Compute `dir` with `directory(top(repo))` using [`store.ts`](store.ts). The exported `Comparison` type defines the input. These functions store measurements supplied by the caller. They do not launch trials.

Each row includes `at`, `task`, `model`, `snapshot`, `without`, and `with`. Optional `controls` add named variants. Identical `at` and `snapshot` keys retain the first record. Each variant requires `ms`, `input`, `cached`, `output`, and `passed`. Supply `requests` with `first` to show the first-request breakdown.

Timing uses milliseconds. `queryMs` is part of `hookMs`. Net tool time equals `toolMs - overlapMs`. The remaining time equals elapsed time minus `clientMs`, `hookMs`, and net tool time. Optional `firstTokenMs` and `streamingMs` must appear together and fit inside that remainder. Ordinary usage hooks do not measure these intervals. The dashboard labels the balance **Client gaps**.

The dashboard groups matching task, snapshot, rate card, treatment, and control names. Use distinct task labels for different prompts or model configurations. Only records tagged `gpt-6.3-astra-standard` receive the [dashboard's cost estimate](dashboard.html).
