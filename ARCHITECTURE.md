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

When a library process asks several prompts in a row, it may reuse the last decoded index. Every call reads and verifies the on-disk bytes first. The directory and checksum must both match. A weak reference lets Node reclaim that single entry under memory pressure. Each scan owns its changing fields and checks the working tree again. Rankings, feedback and caller-visible results are computed afresh. Hooks that launch a new process for each prompt cannot reuse this entry.

1. [`index.ts`](index.ts) resolves the canonical Git root. [`store.ts`](store.ts) loads `index-v14.bin` and checks the digest of its serialized body. The first scan rebuilds older indexes to distinguish explicit type imports. A missing file or digest mismatch starts an empty cache. Permission errors propagate.
2. Git lists tracked and untracked paths. Trace removes ignored paths, including tracked files that match ignore rules. For a changes view with a commit, one tagged listing also identifies untracked paths. If the extra tag bytes overflow Git’s output buffer, retry with the ordinary listings. This saves a second directory walk. A file created after that survey appears on the next refresh. The working tree can still change while Git compares it with the commit.
3. [`graph.ts`](graph.ts) filters paths by extension and name, excluding fixtures, generated directories, and common credential filenames. The reader skips symlinks, nonregular files, files over 2 MiB, and content containing a zero byte.
4. The scanner compares each eligible file's size, both change times and inode with what it saw last. An unchanged stamp can reuse a digest or a verified size or binary exclusion. A temporarily unavailable file is retried on its next scan. Older empty digests have no proof of exclusion and are rechecked once. Eligible new bytes are hashed with SHA-256. A matching path and digest reuse the file's facts. Otherwise `analyze` extracts new facts. A file changed within the last two seconds is always read, as Git's own index does.
5. Prompt queries load Git history on demand. When the index changes, Trace writes a temporary file and renames it into place. Finally, `connect` resolves every file's references against the current path set.

For each JavaScript or TypeScript file, the analyzer reuses three patterns across lines. It looks for global properties only on lines containing a period, fields on lines containing a colon, and calls on lines containing an opening parenthesis. Each scan runs until the final failed match resets the pattern's cursor for the next line.

| Identity | Inputs | What it determines |
| --- | --- | --- |
| Cache directory | Canonical Git root | Which working tree owns the index and database |
| File entry | Relative path and content digest | Whether the analyzer can reuse this file's facts |
| Query snapshot | Ordered file entry keys | Whether eligible paths or contents changed |
| History cache | Git revision and present paths | Whether cached commit evidence still applies |
| Turn | Digests of session and turn IDs | Which prompt owns usage and edit feedback |

A snapshot can change without a commit. A commit can change history without changing the snapshot. The scanner reads files in sequence, so concurrent writes can produce a mixed view.

## One map for several paths

```text
validated paths -> one working-tree survey -> links + Git heat at the surveyed revision
                                              |-> mapBatch       -> bounded path lists
                                              |-> dashboardBatch -> file details + local activity + cell layout
```

Each batch walks the imports once and keeps incoming links only for the requested files. Results follow request order, including duplicates and misses. Both calls reuse the index and discard the survey on return. Another call sees new edits. Git supplies only changed paths for heat. A tree without a commit has zero heat. A failed history read stops the call so that unavailable history cannot look like inactivity.

`mapBatch` returns only structural metadata for requested files and their direct neighbors. It never opens the session database. `dashboardBatch` is for a local reader. It can read aggregated session activity and save the cell layout. Neither call records a query or changes ranking, existing HTTP endpoints or the index format.

The desktop dashboard keeps the map and the full Git revision observed during its survey for two seconds. Territory asks Git for history at that revision even if another commit lands first. The map still includes working-tree edits. A repository without a resolved HEAD has no commit heat. Failure to read a known revision leaves history unavailable. Each request reads local activity for its own time range.

## The graph

A direct import and a re-export can refer to the same relative path. Resolve it once per source file during a survey. Keep both found and missing paths until that file’s references have been read. Discard the answers before the next file. Adding or removing a target is visible on the next survey, even when the importer did not change. The index on disk keeps no resolved paths.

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

A static link from a test file can be a fixture, a helper or a type reference. It does not establish execution. The check selector follows value imports in reverse to a named suite, directly or through one caller. If that yields no candidates it may instead cross one visible test helper. The same path filter applies at every step. Existing choices and requests for which all choices are known keep their original result.

`firstCheck` scans the working tree in file mode and asks that same selector for one suite. The `--check` command supplies no task words by default. Only an explicit hint supplies the source basename or task text from standard input. The command returns the decision and snapshot identifiers without a history query or run record. The broader `--file` lookup uses its own neighbor ranking.

## How Trace selects evidence

A file that the request names comes first: a full path, the end of one, an `@` mention, or a file name that only one file has. Prompt queries then try the following routes in order. The route by named functions is skipped when a file was named.

1. **Direct test audit.** `directTests` counts JavaScript and TypeScript modules imported directly by tests, including type imports. It groups modules by top-level directory and ranks gaps by production fan-in, the number of distinct non-test importers. The prompt summary fits up to eight gaps within 1,200 bytes. The library returns the full list.
2. **Named functions.** `locate` looks for calls, camelCase names, and names with underscores. A unique module must match the most explicit names. Trace follows callers to other named inputs and shared fields. It can suggest one batched read.
3. **Text and history.** [`text.ts`](text.ts) splits identifiers and scores terms with BM25. Rare terms carry more weight. For each term, the scorer records the matching document positions and frequencies in one pass. It then scores just those matches and clears the list before the next term. [`predict.ts`](predict.ts) combines normalized path, content, commit-message, and co-edit signals with weights of 0.5, 1.0, 0.8, and 0.5.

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

A stop first checks the pending turn. A missing or settled turn needs no repository scan. An overlap clears without a file observation. Otherwise Trace reads the files outside the writer lock, then checks the run and pending state again before saving the result. Two stops that start together can both read files, but only one can teach the ranker. The separate request ledger still accepts late usage.

Link feedback compares content hashes only for paths observed at both endpoints. If the sets differ, only verified positive votes survive. This also withholds votes for real additions and deletions. Old votes remain stored but no longer rank files. A counter starts at 1, moves between 0 and 3, and breaks ties between otherwise equal neighbors.

## Claude Code sessions

[`claude.ts`](claude.ts) keeps two kinds of small files in a private folder for each session, beside the caches and never in SQLite. A `hint-` file holds a hint for the moment between a subagent's task and its start, at most 1.5 seconds, with a digest of the type of the subagent. A `turn-` file holds the Git root where a turn began, and for a prompt the size of the transcript at that moment, so the turn is closed in the right place and only its own requests are read.

Four limits are known. Claude Code gives a hook no id that joins a subagent's task to its start, so Trace relies on their order. When two hints wait at one start, it gives none. In auto mode two calls of one message are both reviewed before either subagent starts, so there parallel subagents get no hint. A subagent that works in the same tree as the prompt that started it overlaps with that prompt, and no edit is credited to either. Two subagents with the same task in one session count as one run. Two subagents that work in the same tree at the same time get no edit credited, as with any overlapping sessions.

## Session accounting

One read transaction covers the private session view, including every run with a request or a tool call. A model request contributes its input once, to its first linked call in the same run, ordered by time then call ID. The indexed lookup matters when an entire export lacks links. Treat an unmatched request in a run with unlinked calls as unattributed. With no missing links, keep the existing answer category.

Aggregate tools separately by phase and retain groups from either side. A run with no model readings has no first or last token count. Missing tool measurements do not count as successful calls. The view reports the denominator for each partial measurement. The row limit affects the list, never the totals.

## Which commit the work ended in

[`work.ts`](work.ts) finds it. A transcript often does not say what was committed, because `git commit -q` prints nothing. Each working tree has a log of its own, `logs/HEAD`, with every commit and its second. When a call that can commit returns, Trace looks for commits in that log between the start and the end of the call. It asks the trees that the command names first, then the folder of the shell, then the trees that the run worked in before.

Two tables hold the result. `marks` has the working tree of each request, what it wrote to the cache for an hour, and whether a wait lost the cache: more than five minutes passed, the context did not shrink, and less than half of it came from the cache. `commits` has the call that made each commit. They stand apart from the older tables, so an older version can write to the same store. Requests that it leaves without a mark get one the next time a newer version reads that transcript, and a row that it wrote keeps its id. Do not go back to an older version with the same store: it writes plain words again, and a request whose id has a form that the harness does not use can then count twice.

A request is not given a commit in the store. [`finished`](sessions.ts) works it out for a page, so a later commit needs no change to old rows. Limits:

- A commit is not linked when it was made in the background or by a script that the command does not show, when its call returned before it, or when its working tree is gone. A rebase gives new hashes, and only the old ones are linked.
- A command that only names a commit in quotes, such as `rg "git commit"`, looks like one that commits. It gets a commit only when another run made one in the same tree while it ran.
- When two runs commit in one tree in the same second, both calls can claim the commit. The one that is read first gets it.
- Another conversation that reviewed the work has no commit. Its cost stands under the work that no commit followed.
- Codex starts each command in the folder of the conversation and often keeps the real one in a stored script. Trace follows text that a script stored with `store` and brings back with `load`. Where it cannot, the tree is empty, which means not known. A folder that is computed is not seen, and then the tree can be the folder of the conversation. A transcript of Codex that grew is read again from its start, because a later command can need an earlier script.

## What is kept of a run

[`safe.ts`](safe.ts) decides it, in one place. A searched word, each part of a path and the name of a skill are stored as an HMAC: a digest that needs a key. The key is `own.key`, 32 random bytes that Trace makes at the first use in the private folder of the store. Nothing is dropped, so counts stay right and equal words have equal digests.

| Value | What is kept |
| --- | --- |
| A searched word, a part of a path, a skill | A digest. A pattern longer than 300 characters, or one with a place for a secret such as `password=`, `Bearer` or a web address, gives one digest for all of it. |
| The folder of a run, and the working tree of a request | Each part that exists on this computer when the run is read, and a digest for the others. |
| Id, tool, model, effort, version | As the harness writes them. A value of another form is a digest. |
| A commit and its tasks | The hash, and each `Task:` or `Part of:` in its message that looks like `T-12.3`. The repository holds both. The subject is read from Git when the page asks and is not stored. |
| The path of a transcript | As it is, because the title is read beside it. It holds the name of the folder of the run. |

A page turns a digest into a word when the word stands in a tracked file of the repository that the page serves. So a run can be read after its own checkout is gone, and a name that an agent looked for before it existed can be read once it exists. Reading the words of a repository with 33 MB of text takes about four seconds. The server does it for the first sessions request, and again when five minutes have passed.

The limits:

- Whoever holds both the store and its key can test guesses. Copy the database without the key when others may see it.
- A secret that is an ordinary word of the repository can be read on the page when a run searched for it with no sign beside it. So can a secret that is committed there. Files that hide by their name, such as `.env` and `credentials.ts`, teach the page nothing.
- A tool that is called by a wrong name of plain letters is kept with that name. The names of folders that exist are kept.
- Without the key the digests cannot be read again. Trace makes a key only for a store that holds no digest. When `own.key` is missing beside digests, or is not 32 bytes long, Trace refuses to record and to show the runs. The agents work on, because a hook hides the fault from them. The Sessions and Territory pages and `--collect` say it. Put the key back from a copy, or rename the folder of the store to start a new one.
- A copy of another store that comes without its key is added, and `--collect` names it. Its words stay digests until it is collected again with the key beside it. A key that is not 32 bytes long is refused, and nothing is added.
- The title of a helper is not stored. The page shows the words of it that the repository has.
- This is about runs. The index of a repository, the layout of its map, the `turn-` files and the hints hold words and paths of the project itself. Benchmark labels are kept as they were typed.

What stays readable on the disk without a key:

- In `sessions.sqlite`: the paths of transcripts, the folders that exist, ids, the hashes and tasks of commits, the names of models, tool names of plain letters, times and sizes.
- In the private folder of each repository: the index with its paths, symbols and words, `runs.sqlite` with its labels, and the `bench-answers.jsonl` that a benchmark writes, with task ids, commits, changed paths and the answers.
- In the private folder of each session: the hint and turn files.

A store that began with an older version holds plain words. The pages show them only by the same rule, and only the folder of a run is sealed in place, when its transcript is read again. The folders, ids, models and efforts of other such rows are shown as they stand. To clean a store, set `TRACE_CACHE_DIR` to a new folder and collect a copy of the old database there, with its key beside it if it has one. Every row that comes in is sealed, also for runs whose transcripts are gone. Check the new store, then delete the old one with its `-wal` and `-shm` files yourself, and every copy.

## Storage and recovery

Trace stores both files beneath `TRACE_CACHE_DIR` or the operating system's temporary directory, in `trace-<digest of canonical root>`. Set the same absolute parent for the CLI, hooks, and server. The index contains paths, symbols, and word counts. Protect it as project data.

Normal run records omit prompt text, raw source, and model answers. Keep benchmark labels free of confidential material. A failed analytics write can leave a usable query result with `recorded: false`. The [hook adapter](codex.ts) returns an empty object on exceptions.

A fresh cache parent isolates a suspected cache problem without deleting history. Losing the index costs another analysis pass. Losing SQLite removes measurements and learned tie-breaks. The [server](server.ts) reads SQLite on each request and serves [the dashboard](dashboard.html) without rebuilding the graph.
