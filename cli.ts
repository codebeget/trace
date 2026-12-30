import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { coverage, firstCheck, mapBatch, normalizeCheckPaths, recordComparison, stats, trace } from "./index.ts";
import { uses } from "./uses.ts";

const usage = `node trace/run.mjs <repo> [--json | --context] [--limit 8] <task | --file path | --symbol name | --changes | --map | --stats | --coverage>
node trace/run.mjs <repo> --check [--hint source|stdin] [--known path]... [--json] [--] <source>
node trace/run.mjs <repo> --map-batch [--limit 8] [--json] [--] <path>...
node trace/run.mjs <repo> --uses <name> [folder]
node trace/run.mjs <repo> --dashboard [--port 8766]
node trace/run.mjs --collect <folder of transcripts, or sessions.sqlite of another computer>...
node trace/run.mjs <repo> --source-only [--model MODEL] [--effort LEVEL] [--json] [task or stdin]
node trace/run.mjs <repo> --pair ID --baseline INPUT_WITHOUT_TRACE --input INPUT_WITH_TRACE
File paths are relative to the Git root. Use -- before tasks beginning with a dash.`;

async function checkTask() {
  if (process.stdin.isTTY) throw Error("Pipe a task on standard input");
  process.stdin.setEncoding("utf8");
  let task = "";
  for await (const chunk of process.stdin) {
    task += chunk;
    if (task.length > 8192) throw Error("Task exceeds 8192 characters");
  }
  if (!task.trim()) throw Error("Expected a task on standard input");
  return task;
}

try {
  const { values: v, positionals: [root, ...task] } = parseArgs({allowPositionals: true, options: {
    file: {type: "string"}, symbol: {type: "string"}, uses: {type: "string"}, limit: {type: "string"}, changes: {type: "boolean"},
    check: {type:"boolean"}, hint: {type:"string",multiple:true}, known: {type:"string",multiple:true},
    "map-batch": {type:"boolean"},
    map: {type: "boolean"}, stats: {type: "boolean"}, coverage: {type: "boolean"}, json: {type: "boolean"}, help: {type: "boolean"},
    context: {type:"boolean"}, dashboard: {type:"boolean"}, collect: {type:"boolean"}, port: {type:"string"},
    "source-only": {type:"boolean"}, model: {type:"string"}, effort: {type:"string"},
    pair: {type:"string"}, baseline: {type:"string"}, input: {type:"string"},
  }});
  const operations = [v.dashboard, v.stats, v.coverage, v.pair, v.changes, v.map, v.file, v.symbol, task.length].filter(Boolean);
  if (v.check || v.hint || v.known) {
    if (!root || !v.check || task.length !== 1 || Object.keys(v).some(k => !["check","hint","known","json"].includes(k)) ||
        (v.hint && (v.hint.length !== 1 || !["source","stdin"].includes(v.hint[0]!)))) throw Error(usage);
    const path = task[0]!;
    if (v.hint?.[0] === "stdin") normalizeCheckPaths(path, v.known);
    const hint = v.hint?.[0] === "source" ? posix.basename(path) : v.hint ? await checkTask() : "";
    console.log(JSON.stringify(firstCheck(root, path, {task:hint, known:v.known ?? []})));
  } else if (v["map-batch"]) {
    if (!root || Object.keys(v).some(k => !["map-batch","limit","json"].includes(k))) throw Error(usage);
    console.log(JSON.stringify(mapBatch(root, task, v.limit === undefined ? undefined : Number(v.limit))));
  } else if (v.help) console.log(usage);
  else if (v.uses) {
    if (!root || task.length > 1 || Object.keys(v).length > 1) throw Error(usage);
    console.log(uses(root, v.uses, task[0]));
  }
  else if (v.collect) {
    if (!root || Object.keys(v).length > 1) throw Error(usage);
    const {collect, merge, transcripts} = await import("./sessions.ts");
    const given = [root, ...task], copies = given.filter(path => path.endsWith(".sqlite"));
    for (const copy of copies) {
      const {runs, added, unread} = merge(copy);
      console.log(`${runs} runs of another computer, ${added} of them new`);
      if (unread) console.log(`No key lies beside ${copy}. Unless it was brought before, the words of this store stay digests: put it there as ${copy.replace(/\.sqlite$/, ".key")} and collect again`);
    }
    const files = given.filter(path => !copies.includes(path)).flatMap(transcripts);
    console.log(`${collect(files)} request lines read from ${files.length} transcripts`);
  }
  else if (v["source-only"]) {
    if (!root || Object.keys(v).some(k => !["source-only","model","effort","json"].includes(k)) ||
        (!task.length && process.stdin.isTTY)) throw Error(usage);
    const args = ["exec","--ephemeral","--sandbox","read-only","--no-read-memories","--no-subagents",
      "--web-search","disabled","--disable","apps","--disable","plugins","--disable","image_generation",
      "-c","skills.include_instructions=false","--enable","hooks"];
    if (v.json) args.push("--json");
    if (v.model) args.push("--model",v.model);
    if (v.effort) args.push("--effort",v.effort);
    const result = spawnSync("codex", [...args,"-"], {
      cwd:root, stdio:[task.length ? "pipe" : "inherit","inherit","inherit"],
      ...(task.length ? {input:task.join(" ")} : {}),
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } else if (!root || v.model || v.effort || operations.length !== 1 || (v.context && (!task.length || v.json)) ||
      (v.port && !v.dashboard) || ((v.input || v.baseline) && !v.pair)) throw Error(usage);
  else if (v.dashboard) {
    const {serve} = await import("./server.ts");
    const port = Number(v.port ?? 8766);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid port");
    serve(root, port).on("error", e => {console.error(e.message); process.exitCode = 1;})
      .on("listening", () => console.log("Trace  http://127.0.0.1:" + port + "/"));
  } else if (v.pair) {
    if (![v.pair, v.input, v.baseline].every(s => s && /^\d+$/.test(s))) throw Error(usage);
    recordComparison(root, Number(v.pair), Number(v.baseline), Number(v.input));
    console.log("Paired input tokens saved", Number(v.baseline) - Number(v.input));
  } else if (v.coverage) {
    const c = coverage(root), share = (part: number, whole: number) => whole ? (100 * part / whole).toFixed(1) + "%" : "none";
    if (v.json) console.log(JSON.stringify(c));
    else console.log([
      `${c.indexed} of ${c.files} files are source and in the graph, in ${c.packages} packages, with ${c.links} links`,
      `relative imports that lead to a file   ${c.imports.relativeFound} of ${c.imports.relative} (${share(c.imports.relativeFound, c.imports.relative)})`,
      `workspace imports that lead to a file  ${c.imports.workspaceFound} of ${c.imports.workspace} (${share(c.imports.workspaceFound, c.imports.workspace)})`,
      `imports of packages from outside       ${c.imports.outside}`,
      `source files that could not be read    ${c.unread.length}${c.unread.length ? ": " + c.unread.slice(0, 5).join(", ") : ""}`,
      `source files with no link at all       ${c.alone.length}`,
      `not in the graph: ` + Object.entries(c.notSource).slice(0, 10).map(([kind, n]) => `${n} ${kind}`).join(", "),
    ].join("\n"));
  } else if (v.stats) {
    const runs = stats(root);
    console.log(v.json ? JSON.stringify(runs) : runs.length ? runs.map(r =>
      [`#${r.id}`, new Date(r.at).toISOString(), r.mode, r.ok ? "ok" : "error", r.ms + "ms", r.indexed + " indexed", r.reused + " reused"].join(" ")).join("\n") : "No runs");
  } else {
    const { file, symbol, changes, map, limit } = v;
    const result = trace(root, { prompt: task.join(" ").trim(), file: file ?? "", symbol: symbol ?? "",
      changes: !!changes, map: !!map, limit: Number(limit ?? 8) }, {source:"cli"});
    if (!result.metrics.recorded) console.error("Trace analytics unavailable. This run was not recorded.");
    if (v.context) { if (result.context) console.log(result.context); }
    else if (v.json || v.map) console.log(JSON.stringify(result));
    else {
      const {hash, metrics: m, files, related, tests} = result;
      console.log(`Trace #${m.id ?? "?"} · ${hash.slice(0,12)} · ${m.total} files · ${m.edges} links · ${m.indexed} indexed · ${m.reused} reused · ${m.ms} ms`);
      for (const [label, rows] of Object.entries({files, related, tests})) {
        for (const r of rows) if ("why" in r) console.log(label, r.path + (r.line ? ":" + r.line : ""), "—", r.why);
      }
      if (!files.length) console.log("No matches");
      if (m.matches > files.length) console.log(`Showing ${files.length} of ${m.matches} matches`);
    }
  }
} catch (e) {
  console.error(e instanceof Error ? e.message : "Trace failed");
  process.exitCode = 1;
}
