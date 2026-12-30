# Why Trace works this way

[Getting started](README.md) · [Architecture](ARCHITECTURE.md) · [Command and API reference](REFERENCE.md)

A coding agent can spend seconds deciding where to look before it writes a line of code. Trace searches locally before the model receives the prompt. The design earns its cost when that evidence removes a round trip and preserves the quality of the answer.

If you already know the file and line, read them directly. If you need a definition, its callers, and the tests that exercise them, Trace can assemble those locations in one scan. The useful measure is how much work the agent can skip after that scan.

## Why the map batch lasts one call

Each standalone file lookup checks the working tree and resolves all imports. For known paths, share one survey across lookups and reuse the existing reverse link traversal. Keeping the survey between requests would hide edits. Building a second index made no measurable difference in an eight-file trial.

Validate the batch before touching the tree. Return one result per input, including duplicate paths and nulls for misses. Cap each structural list and count omitted links. Keep the dashboard's words, symbols and activity behind a separate function. Encode heat and cell positions against the dashboard's ordered file list to avoid repeating paths.

Check the decoded dashboard against independent calls on a stable tree. Check structural reads with an unusable session database and repeat after an edit. Compare request counts and serialized bytes separately from elapsed time and model usage.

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

## Measured on Claude Code

The numbers above are from the Codex adapter and one read-only task. On Claude Code the same idea was measured again, on a monorepo of about 2,900 source files in 65 packages, and the result is different.

**The graph is right.** The TypeScript type checker judged every link of 2,737 files. It confirms 17,602 of Trace's 17,604 links. Trace has 99.6% of the compiler's module links, and an import through a package's entry file reaches the file that declares the name in 98.6% of pairs. [`--coverage`](REFERENCE.md#command-line) reports the same shares without a compiler.

**Retrieval beats a simple guess, and is modest.** [`eval.ts`](eval.ts) replays finished tasks at the commit before each landed. On 67 held-out tasks a list of 16 files held a changed file in 62, against 45 for the 16 most recently changed files. The list held 27% of all changed files. One repository and two days of work: the tasks are not independent.

**What moved the replay, and what did not.** Reading whole commit messages, and not only their subjects, put a changed file into 57 hints of 67 on the development half (from 52) and into 54 on the held-out half (from 51). Three ideas from large code search systems were tried on top and left out: counting a word in a declared name or a path five times (BM25F) lowered the share of changed files found from 34.7% to 32.2%; ranking outward from the best files along the import links (seeded PageRank) changed nothing; showing only names near the best one found fewer right files.

**No saving is shown.** [`bench.ts`](bench.ts) ran eight tasks twice on Sonnet, with the hooks and without, at the same minute. The agent had to name the files that the task would change.

| Eight pairs | Without Trace | With Trace |
| --- | ---: | ---: |
| Model turns | 141 | 144 |
| Cost as Claude Code reports it | $3.92 | $3.89 |
| Elapsed seconds | 458 | 434 |
| Changed files found, mean share | 58% | 57% |

The spread between pairs is about 20% in turns and 16% in cost. Eight pairs can show a change of 20%, and nothing smaller. About 40 tasks with two runs on each side are needed to see 7%.

**Why the Codex result does not carry over.** The Codex task was a question, and reading was most of it: Trace put the needed lines into the prompt and 31 requests became 13. A change that is built and checked spends its requests elsewhere. In 37 builder runs with 2,033 requests on that monorepo, a run took 54 requests and 56 minutes at the median:

| Share of requests | What the agent was doing |
| ---: | --- |
| 41% | Running checks and a browser walk-through, and looking at their output |
| 17% | Searching |
| 11% | Editing |
| 7% | Reading code |
| 24% | Landing, instructions and the rest |

Ten of the 56 minutes were spent waiting for the model. The context was 54,000 tokens before any work and 218,000 at the end, and each request read all of it again: 439 of 461 million input tokens came from the cache. Searching and reading together are a quarter of the requests, and a perfect list of files saves about 5% of the time. An earlier version of this text said that it could save a quarter of the tokens at most. That counted requests and was wrong: it left out what an answer costs after its own request.

### What an answer costs later

An answer of a tool stays in the context, and every later request reads it again. The Sessions page charges each token to what brought it in. In 158 builder runs with 1.4 billion input tokens, answers to searches and reads made up 43% of the input, the first request 22%, and what the agent wrote itself 16%. In 111 helper runs, searches and reads made up 67%. The parts explain 93% and 96% of what was billed. They are estimated from characters, at 2.4 for one token.

A replay priced five rules on the 43 of those runs in which no answer of a tool passed 10,500 characters, because newer runs have that limit. They hold 17% of the input tokens, and their contexts are smaller than those of the others. Cached input counted a tenth of fresh input, a write to the cache 1.25 and output 5.

| Rule | Cost in the replay |
| --- | ---: |
| Put a look that directly follows another look into the same request | 11% lower, at most |
| Looked-up text 30% shorter | 10% lower |
| A helper looks before the first edit and hands back a fifth | 8% lower |
| Compact at 120,000 to 150,000 tokens into 20,000 | 4% to 8% lower, and the range reaches zero |
| The same into 8,000 | 16% to 18% lower, but real compactions left about 18,000 |
| Drop looked-up text after 10 or 20 requests | 10% to 12% higher |

Dropping old text loses because everything behind it is written to the cache again. After 28 real compactions the agents looked up four times as much text in the next ten requests as in the ten before, and the replay does not count that.

### One sentence, tested live

One sentence asks for the first two rules, and the hook now says it once to each agent: put independent looks into one message, and take only the lines you need. Twenty finished changes of one repository were given to Opus 5.6 at medium effort, at the commit before each, in three ways at the same minute. The agent had to name the declarations that the change would touch.

| Twenty tasks | Plain | The sentence | The sentence and a command that prints single declarations |
| --- | ---: | ---: | ---: |
| Cost as Claude Code reports it | $23.19 | $17.62 | $17.28 |
| Tokens written to the cache | 2.36 M | 1.73 M | 1.66 M |
| Requests to the model | 144 | 137 | 147 |
| Tool calls | 415 | 388 | 360 |
| Declarations found, mean share | 36% | 36% | 36% |

The sentence cost 24% less than plain (95% range 18% to 31%) and was cheaper in 18 of 20 tasks. The share found differed by one point, with a range of nine points down to seven up, so a loss is not excluded. In one task the plain run found 44% and both others gave no answer. The saving comes from shorter reads. The requests hardly fell, and the calls in each request did not rise: these agents already asked for several things at once. The command added nothing that could be seen and was left out. This test ran without hooks, so it says nothing about the hints or the links of the graph. No result here asks for a change to them.

Limits: one repository, one model, and tasks that end when the place is found, after about seven requests. A change that is built and checked takes about 50, with fewer calls in each, and more of them are checks. The sentence together with a hint was not tested. In the test the sentence stood in the system prompt, and the hook gives it as context beside the prompt, and does not repeat it after a compaction.

## Design decisions and limits

| Decision | Engineering reason | Cost or limit |
| --- | --- | --- |
| Run TypeScript directly on Node.js 26 | The CLI, hooks, and library share one implementation. Node provides SQLite and hashing. The installed Git executable handles repository queries. | Each hook starts Node. Synchronous scans block the caller until they finish. |
| Know a file by the hash of its bytes | A same-size edit can change behavior. Path and digest together also distinguish renames. | Every scan checks the size, both change times and the inode of each file. It opens a file only when one of them changed, or when the file changed less than two seconds before the scan. |
| Keep the words of a run as digests with a key | No rule about the look of a word tells a password from a name. [`safe.ts`](safe.ts) seals all of them, and a page reads those that its repository has. | A query on the database itself sees digests. A word that the repository never had stays closed. |
| Cache file facts and rebuild links | Adding `src/rates/index.ts` can resolve an unchanged import of `./rates`. | Edge resolution repeats on every query. |
| Use local lexical analysis and Git history | The library works before project dependencies are installed. Uncommitted work is visible immediately. | Dynamic imports and aliases can escape detection. Commit vocabulary can become stale. |
| Require a unique match for named functions | A common name such as `render()` can identify several unrelated modules. | Ambiguous names fall back to text ranking. Weak evidence produces no hint. |
| Bound inline excerpts and check file hashes again | The host can supply current source without an extra request. A partial or stale excerpt can mislead the agent. | Excerpts cost input tokens. Large, ambiguous, or sensitive-looking selections fall back to locations. |
| Limit feedback to tie-breaking | An observed edit gives weak evidence of relevance. Multiple writers make attribution unreliable. | Overlap loses feedback. A hit cannot establish that the agent used the suggestion. |
| Separate the disposable index from SQLite | Index corruption can be repaired by rescanning. Measurements survive a rebuild. | Temporary storage can disappear. Concurrent writers can replace each other's index snapshots. |

The [test suite](trace.test.ts) exercises same-size edits, renames, deleted providers, overlapping turns, duplicate usage events, excerpt fallback, and impossible timing totals. These checks protect the conditions behind the performance claim.

Two rules came before this one, and a review with made-up secrets broke both. A list of known signs of a key missed the next kind. A rule about the shape of a word kept 20% of random strings of 16 small letters and any password that is a word, and it lost names such as `x86_64` and `BTreeMap`.

Keeping a word only when the repository of the run has it was tested too. Of 349 real runs, 61 worked in a repository that still had files when they were read. The rest had their folder removed, or worked in a folder that tracks nothing. A search of the repository for 200 words took 0.6 seconds, in a hook that runs at each end of a turn.

So the words are sealed when they are written and opened when they are read. In 60 real transcripts with 14,524 searched words, one checkout could open 89% of the words and 78% of the different ones. The others belong to other projects or to nothing. Of 7,399 paths the name of the file could be opened in 64%. The map of what runs read found 921 files, and 880 with plain paths.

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
