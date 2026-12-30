# Trace reference

[Getting started](README.md) · [Architecture](ARCHITECTURE.md) · [Engineering decisions](ENGINEERING.md)

## Command line

The commands here are for a copy of Trace in the folder `trace/` of a project. In a clone of Trace itself, write `node run.mjs`.

`node trace/run.mjs <repo> <operation>` accepts a directory inside a Git working tree. File queries use root-relative paths. For `--uses`, Git searches from the supplied directory. Pass the repository root for a project-wide search. The [CLI](cli.ts) accepts one operation per invocation.

| Operation | Result |
| --- | --- |
| `"task description"` | Ranked files, related files, and likely tests. Use `--` before a task that starts with a dash. |
| `--file trace/index.ts` | The indexed file and nearby dependencies, consumers, and tests. |
| `--check trace/metrics.ts` | [One linked test](#one-linked-test) or an abstention as JSON. |
| `--symbol recordUsage` | Exact, case-sensitive definition matches with one-based line numbers. |
| `--uses recordUsage [folder]` | Tracked code and settings within the search directory that hold the name as a whole word, tests last, in at most 6,000 characters. An optional folder narrows the search. Text matches can include unrelated uses of the same name. |
| `--changes` | Eligible tracked changes against `HEAD`, including deletions, plus untracked files. Before the first commit, all eligible files count as changes. |
| `--map` | JSON for the full resolved file graph. |
| `--map-batch -- index.ts "src/a file.ts"` | [Ordered links and Git activity](#map-batches) for 1 to 100 paths as JSON. |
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
| `firstCheck(repo, source, options?, include?)` | A [single test decision](#one-linked-test) with its revision and snapshot. |
| `stats(repo)` | Returns saved runs with a numeric `id` and timestamp `at` in epoch milliseconds. |
| `recordComparison(repo, id, baseline, input)` | Library equivalent of `--pair`. |

### One linked test

Use `--check` with one root-relative source. It prints JSON and never runs a test. For example, from Trace’s own Git root you can supply known task words through standard input.

```sh
printf '%s' 'Reject impossible cached counts in Trace comparisons' | node run.mjs . --check --hint stdin -- metrics.ts
```

Without a hint the [selector](#propagation-research-api) prefers a direct import and breaks ties by path. `--hint source` uses the source basename as task text. `--hint stdin` accepts one nonblank task up to 8,192 UTF-16 code units. Both use words in test filenames only to break ties. Repeat `--known path` to skip up to 100 checks already considered. Put `--` before a source starting with a dash. The optional `--json` gives the same output. Other operations and `--limit` cannot accompany this call.

For `action: "check"`, inspect `checks[0].path` and its `evidence` before using the project’s test runner. For `action: "abstain"`, inspect `reason` and `uncovered`. Both exit successfully. Missing sources, absent links and exhausted choices can all produce abstention. Invalid arguments exit with an error. A static import cannot establish that the test exercises the change.

`firstCheck(".", "metrics.ts", {task: "Trace comparisons", known: ["feedback.test.ts"]})` returns the same shape, including `revision` and `snapshot`. Its optional fourth argument filters sources, intermediate files and suites. The scan still reads eligible files across the repository. Both the CLI and API can update the private code index. They skip Git history and save no run or task. When you already have a propagation view, reuse `view.decide({changed: [source], task, known, limit: 1})`.

`normalizeCheckPaths(source, known)` returns `{path, excluded}` without opening the repository. It accepts relative file paths, including a leading `./`, and rejects absolute paths, parent traversal, empty paths and directory endings. The CLI checks both source and known paths before reading standard input.

### Opening the map

`initialAtlas(repo, path)` returns `{map, initial}` from one survey. An exact indexed path wins. Otherwise the first file with the most incoming uses opens. An empty map has no initial file. Selection does not open the session database.

The local dashboard can request this envelope with `GET /api/map?initial=…`. Omit the parameter for the original flat map. The server keeps the map and its full Git revision for two seconds. Territory counts changes at that revision and reads current local activity. On a hit, or if the user has changed the selected file, the client reads the current file detail separately. A fragment over 4,096 encoded characters travels only after matching a listed path. Paths, symbols and content hashes belong to the local workspace.

### Map batches

`--map-batch` prints the JSON result of `mapBatch` in one survey. Only `--limit` and the optional `--json` can accompany it. Pass each path as a separate argument. Put `--` before the paths if any begin with a dash. This operation can update the local index. It records no query and reads no session activity.

Both calls take 1 to 100 repository-relative paths in Git's slash format. An empty path, a NUL byte, a leading slash or a `..` component raises an error. Duplicate paths keep their positions. Missing, excluded and unreadable files produce `null`. Call again after edits. Concurrent edits can produce a mixed view.

`mapBatch(repo, paths, limit = 8)` returns `{revision, snapshot, entries}`. The first two fields identify the surveyed commit and eligible working-tree content. Each non-null entry has these fields.

| Field | Meaning |
| --- | --- |
| `path` | Normalized, root-relative path. |
| `uses`, `usedBy`, `tests` | Direct dependencies, non-test consumers and test consumers in graph order. Each list holds at most `limit` paths. The integer limit must be 1 to 100. |
| `omitted` | Counts beyond the limit under the same three keys. |
| `changes`, `recent`, `heat` | Number of changes in the last 2,000 non-merge commits, number in the last 60, and weighted count. Each change loses half its weight per 60 later non-merge commits. |

History follows exact filenames without rename detection. Before the first commit, `revision` is empty and all three counts are zero. A history error fails the call. The result includes type-only links, and the order gives no measure of importance. The function never opens the session database. Paths can still identify private work.

`dashboardBatch(repo, paths, since)` requires a nonnegative safe integer in milliseconds since the Unix epoch. It reads local session aggregates at or after that instant. Git heat uses the same commit window regardless of `since`. This call can update the private cell layout and can fail if the local session database is unreadable.

| Field | Meaning |
| --- | --- |
| `map` | The full `atlas(repo)` result, including every indexed file. |
| `entries` | Requested `fileEntry` details in input order. These can include symbols, indexed words and external package names. |
| `cells` | Each cell is either null or a zero-based index into `map.files`. |
| `heat` | One tuple per **map file**, in map order. Each tuple contains `[changes, recent, heat, runs, read]`. The last two numbers count runs and estimated characters read. |

For cell `n`, read `const i = batch.cells[n]`. When `i != null`, the file is `batch.map.files[i]` and its activity is `batch.heat[i]`. Index zero is a valid file. The path count limits requested details only. A full dashboard can still be large.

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
| `UserPromptSubmit` | 10 s | Returns `additionalContext`: a hint if there is one, and once in a session the reading rule. Skips a slash command. |
| `PreToolUse` on `Agent` | 10 s | Finds the hint for the subagent's task and holds it. Returns nothing, so the call is not changed. |
| `SubagentStart` | 5 s | Returns the reading rule, and the held hint if there is one, as `additionalContext`. A subagent that reads no code gets neither. |
| `SubagentStop` | 20 s | Reads the subagent's transcript for token use and closes its turn. |
| `Stop`, `Interrupt` | 20 s, 5 s | Reads the requests of the prompt from the transcript and closes the turn. |

A folder with no commit of its own and another checkout directly inside gets no file hint. It holds projects and is none.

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
| `hints`, `changed`, `hits` | Suggested paths, verified content changes on paths observed twice, and their intersection. |
| `observationGaps` | Number of paths seen in only one scan. New, deleted and unreadable files can all cause gaps. The hit rate requires zero gaps. Legacy rows without this field stay in history. |

### Sessions

Trace can show sessions collected by local hooks or imported from another database. `SubagentStop`, `Stop` and `Interrupt` read what the transcripts gained since the last time, about 0.1 s for a run that just ended. Load the runs from before the hooks once:

```sh
node trace/run.mjs --collect ~/.claude/projects/<project>
node trace/run.mjs --collect ~/.codex/sessions/<year>/<month>/<day>
```

No hook records a Codex run here. Repeat the second line to add what is new.

"What each commit took" on the Sessions page shows the cost, the requests and the searches for each commit, newest first. A request counts once: for the next commit of its prompt, for the last one when it is the closing answer, else for the next commit of the run. The work of a helper without a commit counts for the next commit of its conversation. The last row holds the work that no commit followed, such as a review. "On a branch" looks for the commit, or a later one with the same subject, on the branches of its repository. "None yet" is not a failure. Cost is the list price in [`work.ts`](work.ts), without discounts, and a model that is not there has no cost. [`finished`](sessions.ts) returns the same numbers to a script. [How a commit is found](ARCHITECTURE.md#which-commit-the-work-ended-in) lists what is missed.

On the Sessions page, "What the context was read for" charges each request to the first thing that the model then did. "What filled the context" charges each token to what brought it in, once for every later request that read it again. An answer of a tool without a request link has no known place in the context, so it is counted once in a row of its own, which is a lower limit. Use the second table to choose what to make smaller.

To add the runs of another computer, copy its database whole and collect the copy. A later copy adds only what is new. Put the key of the other store beside the copy, under the same name. Without it the counts are right and its words stay digests. Treat the key as a secret. If `own.key` itself is lost or damaged, recording stops, and the Sessions page and `--collect` say how to start again.

```sh
sqlite3 sessions.sqlite ".backup there.sqlite"   # there
cp own.key there.key                             # there, to read its words here
node trace/run.mjs --collect there.sqlite        # here
```

`/sessions` then shows what the context was read for, the runs day by day, and each run with the files that it opened and the names that it searched for. The choice of a folder tells the runs of two computers apart. The database is `sessions.sqlite` in the private cache directory, with one row for each run, model request and tool call. A request has its own id, so a copied or resumed session does not count twice. It holds sizes and times, and the paths, searched names and skills as [digests](ARCHITECTURE.md#what-is-kept-of-a-run). It holds no prompt, answer, command or tool output. A page shows the words that the repository it serves has, and `#` with sixteen characters for the others. The title of a helper is read from its transcript folder when the page asks and is not stored.

A phase without model requests can still show tools. **Unattributed** means the run has missing request links, so the input cannot reliably be assigned. It stays in the totals. The phase table labels partial coverage. A dash means the measurement is unavailable. Summed tool times can overlap. They are not elapsed session time.

For exports on a shared clock, [`sessionToolTime(db, {since, until}, filter)`](sessions.ts) reads a caller-owned SQLite connection. The optional filter selects runs by end time (`since`), `kind` and folder (`under`). `reportedMs` sums every available duration in those runs. The window clips only intervals from `calls.at` to `tool_detail.finished`, in milliseconds, excluding the finish. `elapsedMs` sums those intervals, `occupiedMs` counts each covered millisecond once and `peak` counts the most concurrent calls. Two calls lasting ten seconds with three seconds in common give twenty elapsed seconds, seventeen occupied seconds and a peak of two.

[`toolTime`](toolTime.ts) accepts up to 100,000 calls in any order and counts missing, invalid, zero-length, outside and clipped intervals. Missing or invalid endpoints contribute no coverage. If all endpoints are unusable, occupancy and peak are unavailable (`null`), including on caches that retain only durations. A recorded start can be an event timestamp. Coverage describes the recorded calls and cannot establish processor use or user wait.

`/territory` draws one hexagon for each source file and colors it by how much agents read it, or by how often and how lately it changed. The amount of reading is an estimate: the output of a call that names several files is split evenly among them. On one repository of 2,000 files, the 5% that changed most and latest took about 35% of the later changes. Adding the heat of neighboring files did not forecast better, so a cell shows only its own file. The hexagons are a way to draw. The list beside the map holds the answer.

On 23 December 2026 the totals of 4,649 transcripts were compared with a separate count in Python. Requests (129,366), input tokens, output tokens and tool calls (160,484) were equal.

### Whole-task comparisons

[`metrics.ts`](metrics.ts) exposes `recordBenchmark(dir, comparison)` and `comparisons(dir)`. Compute `dir` with `directory(top(repo))` using [`store.ts`](store.ts). The exported `Comparison` type defines the input. These functions store measurements supplied by the caller. They do not launch trials.

Each row includes `at`, `task`, `model`, `snapshot`, `without`, and `with`. Optional `controls` add named variants. Identical `at` and `snapshot` keys retain the first record. Each variant requires `ms`, `input`, `cached`, `output`, and `passed`. Supply `requests` with `first` to show the first-request breakdown.

Timing uses milliseconds. `queryMs` is part of `hookMs`. Net tool time equals `toolMs - overlapMs`. The remaining time equals elapsed time minus `clientMs`, `hookMs`, and net tool time. Optional `firstTokenMs` and `streamingMs` must appear together and fit inside that remainder. Ordinary usage hooks do not measure these intervals. The dashboard labels the balance **Client gaps**.

The dashboard groups matching task, snapshot, rate card, treatment, and control names. Use distinct task labels for different prompts or model configurations. Only records tagged `gpt-6.3-astra-standard` receive the [dashboard's cost estimate](dashboard.html).

## Propagation research API

`const view = propagation(repo)` freezes the working tree and the history reachable from HEAD in memory. Reuse the view for related queries and rebuild when the tree or HEAD changes. Its `revision` identifies HEAD and its `snapshot` identifies the indexed contents. The normal private index cache is used. This API records no agent run.

```ts
const decision = view.decide({
  changed: ["src/order.ts"],
  planned: ["src/order.ts", "src/tax.ts"],
  task: "refund a cancelled order",
  known: ["test/checkout.test.ts"],
  limit: 2,
}, path => path.startsWith("src/") || path.startsWith("test/"));
```

Use root-relative paths. `known` excludes checks already considered. Optional `planned` paths absent from `changed` get first priority and appear in `plannedOnly`. They might be intentionally unchanged. Each slot favors new direct imports, then reach through one caller, then task words in test filenames and path order. Only when no ordinary test is linked, Trace also looks for a named suite importing a test helper that imports the source. It checks this before excluding known tests. An existing selection or an all-known list stays unchanged. Recognized type-only edges are skipped. The limit defaults to 3 and accepts 1–10. The predicate applies to sources, intermediate callers and tests. It does not limit scanning.

`action: "check"` returns paths with the sources they reach and an optional intermediate `via`. Inspect `uncovered` for remaining sources. `action: "abstain"` returns no tests and explains why. Missing or disallowed sources reject the whole request. These are static links. The caller must verify the snapshot, runner eligibility and actual outcomes.

`view.rank("src/order.ts", path => path.startsWith("src/")).slice(0, 5)` returns other non-test source files. Unknown seeds return an empty list. The optional predicate filters candidates before normalization. It controls output, not which repository files Trace may read. Only use this with a repository the operator may inspect.

Each candidate has its normal Trace score for the seed path (`baseline`), a direct graph link in either direction (`linked`) and a count of shared history entries (`shared`). The experimental score adds the baseline divided by the highest remaining baseline, the count divided by the highest remaining count, and one for a link. Missing signals contribute zero. Path order breaks ties. Scores are relative ranks, not probabilities. A match in a later commit does not establish edit order or that an agent would benefit from seeing it.

### Task suggestions

Use `view.rankTask("adjust order totals", include)` to score the same frozen source and history with a task description. Results include the path, score and individual signals from `predict`. The predicate filters output before you take the first five. Empty input and nonpositive scores return no candidates. Use only task text available at the decision point. This method keeps the query in memory and records no run.

### Structural suggestions

Use `view.rankRelated("src/order.ts", include)` for the relationship-only ranking. This examines direct neighbours and the files from the seed's historical changes. It skips the repository-wide text prediction. Each result carries `path`, `shared`, `linked` and `score`. The score is the shared count divided by the largest included count (at least one), plus one for a direct link. Only positive scores are returned. If the seed has neither kind of evidence, the result is empty.

The fast path computes the same structural component as deriving it from every result of `rank` and sorting again. Dropping the baseline term can change which files come first. The graph, history and lexical index are still built when creating a view. Reuse it only while its snapshot remains current.
