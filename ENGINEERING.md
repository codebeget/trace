# Why Trace works this way

[Getting started](README.md) · [Architecture](ARCHITECTURE.md) · [Command and API reference](REFERENCE.md)

A coding agent can spend seconds deciding where to look before it writes a line of code. Trace searches locally before the model receives the prompt. The design earns its cost when that evidence removes a round trip and preserves the quality of the answer.

If you already know the file and line, read them directly. If you need a definition, its callers, and the tests that exercise them, Trace can assemble those locations in one scan. The useful measure is how much work the agent can skip after that scan.

## Where the time went

In the production forecast task, the agent needed the fields returned by several functions and the caller that combined them. Previous Trace identified the right lines. The model still had to generate a read command, wait for its result, and continue.

The revised path includes a small set of checked excerpts when the prompt explicitly scopes the read. All six revised runs avoided a separate source lookup. One run requested more skill material. The agent retained access to the same tools and skills throughout.

### Measured results

The experiment used a reconstructed Dashboard checkout on an Apple M4 Pro with 48 GiB of memory. Each of six rounds ran all three variants in a different order. The task, checkout, model, reasoning effort, and required first read of seven skill files stayed fixed.

The task implemented `planning(m, fresh)` for production API demand, entitlement headroom, and business group growth. The grader checked unavailable values, real zeroes, missing history, ordering, and input mutation. All 18 answers passed the same 20 cases each.

The table gives the median and range of six end-to-end CLI runs per variant. Counts are totals across those six runs.

| Measure | Without Trace | Previous Trace | Scoped excerpts |
| --- | ---: | ---: | ---: |
| Median seconds | 24.44 | 19.12 | 15.72 |
| Range in seconds | 22.52 to 26.02 | 17.23 to 24.73 | 15.34 to 19.14 |
| Model requests | 31 | 19 | 13 |
| Tool calls | 25 | 13 | 7 |
| Uncached input tokens | 66,993 | 62,430 | 70,323 |
| All input and output tokens | 636,137 | 385,840 | 253,966 |

Median elapsed time fell **35.7%** against the baseline and **17.8%** against previous Trace. The revised version won all six paired timing comparisons against both alternatives.

The original 88.7% wait figure was a remainder after subtracting local work. A temporary local collector separated the following intervals on the rerun. Each cell is a mean per task, summed across requests within the task.

| Seconds per task | Without Trace | Previous Trace | Scoped excerpts |
| --- | ---: | ---: | ---: |
| Waiting for first tokens | 9.25 | 5.73 | 3.84 |
| Streaming responses | 11.76 | 10.94 | 9.42 |
| Other unattributed gaps | 0.78 | 0.72 | 0.73 |

The revised lookup itself averaged 72 ms. Even eliminating it entirely would save less than a tenth of a second. Removing intermediate requests reduced both waits and generated output. The client could not isolate provider queueing, inference, and network transit from one another.

### Why uncached input rose

Trace adds evidence to the first request. That extra input can outweigh the tokens saved by skipping a read. In one pair, the baseline reused 17,408 first-request tokens and the revised run reused zero.

Across all six pairs, uncached input rose **5.0%**. In the five pairs with equal first-request cache counts, it fell **19.7%**. The subset explains sensitivity to cache reuse. The full result includes the outlier.

The distinction matters for cost. Across the six runs, scoped excerpts added 3,330 uncached input tokens and saved 384,456 cached input tokens and 1,045 output tokens. Multiply each count by its own per-token rate. The change saves money only if the two savings exceed the extra uncached input cost.

These results describe one read-only coding task with GPT-6.3 Astra at low effort. The variants ran in fresh CLI processes with a warm local index. Different tool outputs, provider load, or larger files can change the result. The current, larger forecast sources exceed the excerpt budget and take the fallback path.

## Design decisions and limits

| Decision | Engineering reason | Cost or limit |
| --- | --- | --- |
| Run TypeScript directly on Node.js 26 | The CLI, hooks, and library share one implementation. Node provides SQLite and hashing. The installed Git executable handles repository queries. | Each hook starts Node. Synchronous scans block the caller until they finish. |
| Hash eligible bytes on each scan | A same-size edit can change behavior. Path and digest together also distinguish renames. | Warm scans still read the working tree. The main saving is reused analysis. |
| Cache file facts and rebuild links | Adding `src/rates/index.ts` can resolve an unchanged import of `./rates`. | Edge resolution repeats on every query. |
| Use local lexical analysis and Git history | The library works before project dependencies are installed. Uncommitted work is visible immediately. | Dynamic imports and aliases can escape detection. Commit vocabulary can become stale. |
| Require a unique match for named functions | A common name such as `render()` can identify several unrelated modules. | Ambiguous names fall back to text ranking. Weak evidence produces no hint. |
| Bound inline excerpts and check file hashes again | The host can supply current source without an extra request. A partial or stale excerpt can mislead the agent. | Excerpts cost input tokens. Large, ambiguous, or sensitive-looking selections fall back to locations. |
| Limit feedback to tie-breaking | An observed edit gives weak evidence of relevance. Multiple writers make attribution unreliable. | Overlap loses feedback. A hit cannot establish that the agent used the suggestion. |
| Separate the disposable index from SQLite | Index corruption can be repaired by rescanning. Measurements survive a rebuild. | Temporary storage can disappear. Concurrent writers can replace each other's index snapshots. |

The [test suite](trace.test.ts) exercises same-size edits, renames, deleted providers, overlapping turns, duplicate usage events, excerpt fallback, and impossible timing totals. These checks protect the conditions behind the performance claim.

## How to evaluate a change

1. Define a correct answer and the improvement needed to justify the change. Include inputs that could expose a shortcut.
2. Freeze the checkout, prompt, model, reasoning effort, tool access, and skill reads. Record whether the local index starts cold or warm.
3. Alternate the baseline and treatment. Time the entire task. Capture per-request usage and the first request's cached input separately.
4. Grade the outputs without variant labels. Keep failures and outliers visible. Check that the agent actually used the proposed path.
5. Compare median latency, range, requests, uncached input, and successful outcomes. Report overlapping intervals only once. Use the [comparison fields](REFERENCE.md#whole-task-comparisons) to retain the evidence.

The historical run is labeled **Forecast · request timing** in [local analytics](http://127.0.0.1:8766/). The following command recomputes the main figures if the original six comparison rows remain in this working tree's cache. It makes no model calls.

```sh
node --input-type=module <<'JS'
import { top } from "./trace/index.ts"
import { directory } from "./trace/store.ts"
import { comparisons } from "./trace/metrics.ts"

const rows = comparisons(directory(top(".")))
	.filter(row => row.task === "Forecast · request timing")
if (rows.length !== 6 || new Set(rows.map(row => row.snapshot)).size !== 1) {
	throw Error("The original six comparisons are unavailable in this cache")
}
function summarize(runs) {
	const ms = runs.map(run => run.ms).sort((a, b) => a - b)
	const sum = field => runs.reduce((n, run) => n + run[field], 0)
	return {
		medianMs: (ms[2] + ms[3]) / 2,
		requests: sum("requests"),
		tools: sum("tools"),
		uncached: sum("input") - sum("cached"),
		total: sum("input") + sum("output"),
		passed: runs.filter(run => run.passed).length
	}
}
console.table({
	without: summarize(rows.map(row => row.without)),
	previous: summarize(rows.map(row => row.controls[0].run)),
	scoped: summarize(rows.map(row => row.with))
})
JS
```

The retained records contain measurements and labels. Recreating the original task requires its fixture and grader. The temporary checkout and per-request capture were removed after verification.
