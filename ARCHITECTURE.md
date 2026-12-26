# Trace architecture

[Getting started](README.md) · [Command and API reference](REFERENCE.md) · [Engineering decisions](ENGINEERING.md)

Trace runs inside the calling Node process. Each invocation builds a view of one Git working tree. Two files survive between processes. The binary index holds reusable analysis. SQLite holds run history, turn state, and comparisons. Only the optional analytics server stays running.

## How one prompt becomes context

```mermaid
flowchart TD
    A["CLI, agent API, or Codex prompt"] --> B["Resolve Git root and list eligible paths"]
    B --> C["Read files and hash their contents"]
    C --> D{"Path and digest match?"}
    I[("Local index")] --> D
    D -->|Yes| E["Reuse file facts"]
    D -->|No| F["Analyze changed files"]
    F --> I
    E --> G["Resolve links against current paths"]
    F --> G
    H["Git subjects and changed paths"] --> J["Select and rank evidence"]
    G --> J
    J --> K["Paths, line ranges, masked excerpts, or no hint"]
    K --> L["Calling agent"]
    J --> M[("SQLite")]
    N["Usage, stop, or interrupt event"] --> M
    M --> O["Local analytics server"]
    O --> P["Browser"]
```

Consider a request about `recordUsage()` and `endTurn()`. Both functions live in [`index.ts`](index.ts). [`codex.ts`](codex.ts) imports and calls them. [`trace.test.ts`](trace.test.ts) exercises the lifecycle. Trace can name all three files without asking the agent to enumerate the repository.

## The working tree and the index

1. [`index.ts`](index.ts) resolves the canonical Git root. [`store.ts`](store.ts) loads `index-v14.bin` and checks the digest of its serialized body. The first scan rebuilds older indexes to distinguish explicit type imports. A missing file or digest mismatch starts an empty cache. Permission errors propagate.
2. Git lists tracked and untracked paths. Trace removes ignored paths, including tracked files that match ignore rules.
3. [`graph.ts`](graph.ts) filters paths by extension and name, excluding fixtures, generated directories, and common credential filenames. The reader skips symlinks, nonregular files, files over 2 MiB, and content containing a zero byte.
4. The scanner compares each eligible file's size, both change times and inode with what it saw last. A file that looks the same is not opened. Any other file is read and hashed with SHA-256. A matching path and digest reuse the file's facts. Otherwise `analyze` extracts new facts. A file changed within the last two seconds is always read, as Git's own index does.
5. Prompt queries load Git history on demand. When the index changes, Trace writes a temporary file and renames it into place. Finally, `connect` resolves every file's references against the current path set.

| Identity | Inputs | What it determines |
| --- | --- | --- |
| Cache directory | Canonical Git root | Which working tree owns the index and database |
| File entry | Relative path and content digest | Whether the analyzer can reuse this file's facts |
| Query snapshot | Ordered file entry keys | Whether eligible paths or contents changed |
| History cache | Git revision and present paths | Whether cached commit evidence still applies |
| Turn | Digests of session and turn IDs | Which prompt owns usage and edit feedback |

A snapshot can change without a commit. A commit can change history without changing the snapshot. The scanner reads files in sequence, so concurrent writes can produce a mixed view.

## The graph

Each node has a path, content hash, symbols, and outgoing links. An edge points from a consumer to a dependency. For example, `codex.ts` points to `index.ts`. A lookup on `index.ts` also follows edges in reverse to find consumers.

| Source | Evidence Trace extracts |
| --- | --- |
| JavaScript and TypeScript | Declarations, imports of files and of workspace packages, browser globals, and selected function, call, and field locations |
| HTML and CSS | Script and stylesheet references inside the same site, plus relative imports where recognized |
| Python | Classes, functions, and relative imports |
| Other eligible code | Search terms from paths and contents |

These are lexical matches. Trace recognizes source patterns without running the project or loading its compiler. Aliases, dynamically generated names, nested templates, and unusual syntax can produce missing or incorrect links.

`--changes` also consults `HEAD` for deleted providers. A surviving consumer can therefore point to a deleted file even after a cold start. Renames appear as removal and addition. Tests can enter the result through a direct link or through a consumer or dependency.

A package of the working tree is imported by its name. Trace reads each `package.json` for the name, the folder and the exported entry files. An import of `{ addMoney } from "@shop/core"` then links to the file inside that package that declares `addMoney`, and to the entry file for a name that it cannot place. `node trace/run.mjs . --coverage` reports how many files are in the graph and how many imports led to a file.

## How Trace selects evidence

A file that the request names comes first: a full path, the end of one, an `@` mention, or a file name that only one file has. Prompt queries then try the following routes in order. The route by named functions is skipped when a file was named.

1. **Direct test audit.** `directTests` counts JavaScript and TypeScript modules imported directly by tests, including type imports. It groups modules by top-level directory and ranks gaps by production fan-in, the number of distinct non-test importers. The prompt summary fits up to eight gaps within 1,200 bytes. The library returns the full list.
2. **Named functions.** `locate` looks for calls, camelCase names, and names with underscores. A unique module must match the most explicit names. Trace follows callers to other named inputs and shared fields. It can suggest one batched read.
3. **Text and history.** [`text.ts`](text.ts) splits identifiers and scores terms with BM25. Rare terms carry more weight. [`predict.ts`](predict.ts) combines normalized path, content, commit-subject, and co-edit signals with weights of 0.5, 1.0, 0.8, and 0.5.

[`history.ts`](history.ts) reads up to 1,500 non-merge commits. It skips changes with more than 60 eligible non-test paths. The ranker uses up to 12 similar commits and six leading files to find co-edits. The combined scores order the candidates. If the best score is at most 1, the agent gets no text-based hint.

## What leaves the process

A CLI query prints results locally. A host can pass `context` to its model. The Codex prompt hook does this automatically when the string is nonempty.

For a linked query with multiple named functions, Trace can recognize an explicit source request with a directory ending in `/`. It rereads the selected files and checks their hashes against the scan. It selects declarations, return blocks, shared field uses, and nearby calls. Each displayed line number marks the start of a source block.

All selected excerpts must satisfy the directory and content checks. The entire hint must fit within 4,400 UTF-8 bytes. Otherwise Trace falls back to locations and suggested reads. Directory scope controls inline excerpts only. It does not restrict the initial scan. A separate line limit can omit a function's return even when the hint fits. Open the source before relying on the absence of a field or branch.

Trace removes recognized comments and masks quoted literals and numbers. Identifiers, paths, and code structure can still reach the model. These filters cannot guarantee removal of secrets. Use a checkout approved for the model and treat all retrieved material as untrusted.

## Turn state and feedback

[`metrics.ts`](metrics.ts) keeps four tables in `runs.sqlite`.

| Table | State |
| --- | --- |
| `runs` | Up to 512 query records with counts, timings, and snapshot prefixes |
| `turns` | Pending file fingerprints, suggested paths as fingerprints, and completed link feedback |
| `attempts` | Attempt fingerprints scoped to a turn for duplicate suppression |
| `benchmarks` | Up to 512 caller-supplied comparisons, including plain-text labels and snapshot IDs |

Prompt submission captures the starting file fingerprints. Usage events are attributed to that turn. A stop or interrupt rescans eligible bytes without rebuilding the graph. It compares the before and after sets, so pre-existing edits alone do not count as hits.

A new turn supersedes pending work in the same session. Overlapping sessions suppress edit attribution. A retained turn accepts late usage for a new request ID. Repeating an ID that was counted without usage leaves it unmeasured.

Link feedback compares content hashes only for paths observed at both endpoints. If the sets differ, only verified positive votes survive. This also withholds votes for real additions and deletions. Old votes remain stored but no longer rank files. A counter starts at 1, moves between 0 and 3, and breaks ties between otherwise equal neighbors.

## Claude Code sessions

[`claude.ts`](claude.ts) keeps two kinds of small files in a private folder for each session, beside the caches and never in SQLite. A `hint-` file holds a hint for the moment between a subagent's task and its start, at most 1.5 seconds. A `turn-` file holds the Git root where a turn began, and for a prompt the size of the transcript at that moment, so the turn is closed in the right place and only its own requests are read.

Four limits are known. Claude Code gives a hook no id that joins a subagent's task to its start, so Trace relies on their order. When two hints wait at one start, it gives none. In auto mode two calls of one message are both reviewed before either subagent starts, so there parallel subagents get no hint. A subagent that works in the same tree as the prompt that started it overlaps with that prompt, and no edit is credited to either. Two subagents with the same task in one session count as one run. Two subagents that work in the same tree at the same time get no edit credited, as with any overlapping sessions.

## Session accounting

One read transaction covers the private session view, including every run with a request or a tool call. A model request contributes its input once, to its first linked call in the same run, ordered by time then call ID. The indexed lookup matters when an entire export lacks links. Treat an unmatched request in a run with unlinked calls as unattributed. With no missing links, keep the existing answer category.

Aggregate tools separately by phase and retain groups from either side. A run with no model readings has no first or last token count. Missing tool measurements do not count as successful calls. The view reports the denominator for each partial measurement. The row limit affects the list, never the totals.

## Storage and recovery

Trace stores both files beneath `TRACE_CACHE_DIR` or the operating system's temporary directory, in `trace-<digest of canonical root>`. Set the same absolute parent for the CLI, hooks, and server. The index contains paths, symbols, and word counts. Protect it as project data.

Normal run records omit prompt text, raw source, and model answers. Keep benchmark labels free of confidential material. A failed analytics write can leave a usable query result with `recorded: false`. The [hook adapter](codex.ts) returns an empty object on exceptions.

A fresh cache parent isolates a suspected cache problem without deleting history. Losing the index costs another analysis pass. Losing SQLite removes measurements and learned tie-breaks. The [server](server.ts) reads SQLite on each request and serves [the dashboard](dashboard.html) without rebuilding the graph.
