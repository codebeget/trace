import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";
import { uses } from "./uses.ts";
import { atlas, dashboardBatch, dashboardMaps, fileEntry, initialAtlas, mapBatch, trace, stats, endTurn, recordComparison, recordUsage } from "./index.ts";
import { path as sealedPath, reader, seal, searched } from "./safe.ts";
import { serve } from "./server.ts";
import { digest, directory, type IndexMemo, readIndex } from "./store.ts";
import { countWords, match } from "./text.ts";
import { analyze } from "./graph.ts";
import { comparisons, recordBenchmark } from "./metrics.ts";
import { cells, ground, settle } from "./territory.ts";
import { collect, finished, loads, merge, sessions, titles, trail, transcripts } from "./sessions.ts";

const base = mkdtempSync(join(tmpdir(), "trace-test-"));
process.env.TRACE_CACHE_DIR = base;
after(() => rmSync(base, {recursive: true, force: true}));

function setup() {
  const repo = realpathSync(mkdtempSync(join(base, "repo-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args]);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), {recursive: true});
    writeFileSync(join(repo, path), text);
  };
  git("init", "-q");
  return {repo, git, put};
}

test("scan every global, field and call, then restart at the first character of the next line", () => {
  const facts = analyze("report.ts", [
    "window.one = globalThis.two; window.three = 3;",
    "window.four = 4;",
    "({outer: line.value, inner: row?.amount});",
    "next: data.total",
    "first(); second?.();",
    "third(); first();",
    "// fake(); window.skipped = 1;",
  ].join("\n"));
  assert.deepEqual([...facts.provides], ["one", "three", "four"]);
  assert.deepEqual([...facts.uses], ["two"]);
  assert.deepEqual([...facts.fields], [["outer", 3], ["inner", 3], ["next", 4]]);
  assert.deepEqual([...facts.calls], [["first", 5], ["second", 5], ["third", 6]]);
});

test("cycles, imports, browser registrations and tests produce the same context after reuse or a cache break", () => {
  const {repo, git, put} = setup();
  put("entry.html", '<script src="/app.js?v=7"></script>');
  put("app.js", 'window.C4EViews.draw(); require("./model"); // require("./bogus")');
  put("view.js", "(window.C4EViews ||= {}).draw = render;");
  put("model.ts", 'import "./app.js";\nexport function calculateCapacity() {}');
  put("model.test.mjs", 'createRequire(import.meta.url)("./model.js"); window.C4EViews = {}');
  put("bogus.ts", 'const example = "window.C4EViews = {}";');
  git("add", ".");
  git("commit", "-qm", "Refine capacity");
  const query = {prompt: "calculate capacity"};
  const first = trace(repo, query), again = trace(repo, query);
  assert.equal(first.metrics.indexed, 6);
  assert.equal(again.metrics.reused, 6);
  assert.deepEqual({...again, metrics: null}, {...first, metrics: null});
  assert.equal(first.files[0]?.path, "model.ts");
  const app = trace(repo, {file: "./app.js"});
  assert.deepEqual(trace(repo, {symbol: "C4EViews"}).files.map(r=>r.path), ["view.js"]);
  assert.deepEqual(app.related.map(f => f.path).sort(), ["entry.html", "model.ts", "view.js"]);
  assert.equal(app.tests[0]?.path, "model.test.mjs");
  assert.deepEqual(trace(repo, {symbol: "calculateCapacity"}).files, [{path:"model.ts", line:2, why:"definition"}]);
  const dir = directory(repo);
  writeFileSync(join(dir, readdirSync(dir).find(f => f.endsWith(".bin"))!), "broken");
  const rebuilt = trace(repo, query);
  assert.equal(rebuilt.metrics.indexed, 6);
  assert.deepEqual({...rebuilt, metrics: null}, {...first, metrics: null});
  put(".gitignore", "model.ts\n");
  assert.ok(!trace(repo, query).files.some(f => f.path === "model.ts"));
  put(".gitignore", "");
  assert.deepEqual(trace(repo, query).files, first.files);
});

test("same-size edits, untracked files, staged and unstaged deletions, and renames refresh unchanged consumers", () => {
  const {repo, git, put} = setup();
  put("a.ts", 'export const alpha = "x"');
  put("b.ts", 'import "./a"');
  assert.equal(trace(repo, {changes:true}).files.length, 2);
  git("add", ".");
  git("commit", "-qm", "first");
  const start = trace(repo, {map:true});
  put("a.ts", 'export const alpha = "y"');
  const edited = trace(repo, {changes:true});
  assert.notEqual(edited.hash, start.hash);
  assert.deepEqual([edited.metrics.indexed, edited.metrics.reused], [1,1]);
  renameSync(join(repo,"a.ts"), join(repo,"moved.ts"));
  for (const staged of [false,true]) {
    if (staged) git("add", "-A");
    const changes = trace(repo, {changes:true});
    assert.deepEqual(changes.files.map(f => f.path), ["a.ts","moved.ts"]);
    assert.equal(changes.related[0]?.path, "b.ts");
    assert.equal(trace(repo, {map:true}).metrics.edges, 0);
  }
  put("a/index.ts", "export {}");
  assert.equal(trace(repo, {file:"b.ts"}).related[0]?.path, "a/index.ts");
  put("a/.gitignore", "skip.ts\n");
  put("a/skip.ts", "export {}");
  mkdirSync(join(repo, "a/empty"));
  put("a/? label.ts", "export {}");
  const untracked = trace(repo, {changes:true}).files.map(f => f.path);
  assert.deepEqual(untracked.filter(p => p.startsWith("a/")).sort(), ["a/? label.ts", "a/index.ts"]);
});

test("a removed path still resolves imports and a surviving test can be the only reader of its global", () => {
  const {repo, git, put} = setup();
  put("api.ts", "window.paint = () => 0;");
  put("caller.ts", 'import "./api";');
  git("add", ".");
  git("commit", "-qm", "add provider");
  rmSync(join(repo, "api.ts"));
  assert.deepEqual(trace(repo, {changes:true}).related.map(f => f.path), ["caller.ts"]);
  put("paint.test.ts", "window.paint();");
  git("add", "paint.test.ts");
  git("commit", "-qm", "add reader");
  assert.deepEqual(trace(repo, {changes:true}).tests.map(f => f.path), ["paint.test.ts"]);
});

test("ignored, generated, credential and symlink files stay out, and analytics store no prompt, source or path", () => {
  const {repo, put, git} = setup();
  put("credentials.ts", "SENSITIVE");
  git("add", ".");
  git("commit", "-qm", "personalsecretmarker");
  put(".gitignore", "ignore.ts\n");
  for (const file of ["ignore.ts", "dist/a.js", "secrets.js", "private-key.js", ".env.ts", "credentials.ts"]) put(file, "SENSITIVE");
  symlinkSync(join(repo,"secrets.js"), join(repo,"link.ts"));
  put("unrelated.ts", "export const XYZ_PRIVATE = 7;");
  const result = trace(repo, {prompt:"REQUEST_SENTINEL"});
  assert.equal(result.metrics.total, 1);
  assert.deepEqual(result.files, []);
  assert.throws(() => trace(repo, {file: "a.ts", prompt: "REQUEST_SENTINEL"}));
  assert.deepEqual(stats(repo).map(r => r.ok), [false, true]);
  const dir = directory(repo);
  assert.doesNotMatch(readFileSync(join(dir, "runs.sqlite")).toString(), /REQUEST_SENTINEL|unrelated|XYZ_PRIVATE/);
  assert.doesNotMatch(readFileSync(join(dir, readdirSync(dir).find(f => f.endsWith(".bin"))!)).toString(), /sensitiv|REQUEST_SENTINEL|credentials.ts|personalsecretmarker/i);
});


test("a removed global still reaches its old client without a warm cache or working telemetry", () => {
  const {repo, git, put} = setup();
  put("old.js", "globalThis.metrics = api;");
  put("consumer.js", "const metric = window.metrics;");
  git("add", ".");
  git("commit", "-qm", "publish metric");
  rmSync(join(repo,"old.js"));
  writeFileSync(join(directory(repo), "runs.sqlite"), "invalid database");
  const report = trace(repo, {changes:true});
  assert.equal(report.metrics.recorded, false);
  assert.equal(report.related[0]?.path, "consumer.js");
});

test("relative imports reach Python declarations and tests without matching a different package", () => {
  const {repo, put} = setup();
  put("orders/ledger.py", "async def settle_invoice(): pass");
  put("orders/web/form.py", "from ..ledger import settle_invoice");
  put("other/ledger.py", "pass");
  put("orders/test_refund.py", "from . import ledger as billing");
  const result = trace(repo, {symbol: "settle_invoice"});
  assert.deepEqual(result.files, [{path: "orders/ledger.py", line: 1, why: "definition"}]);
  assert.deepEqual(result.related.map(f => f.path), ["orders/web/form.py"]);
  assert.deepEqual(result.tests.map(f => f.path), ["orders/test_refund.py"]);
});

test("prompt, edit, stop and late model requests stay on one turn without identifying the prompt or double-counting retries", () => {
  const {repo, put} = setup();
  put("ledger.ts", "export function reconcileLedger(){}");
  const hook = (name: string, extra = {}) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"run.mjs"), "--hook"], {
    cwd:repo, encoding:"utf8", input: JSON.stringify({hook_event_name:name, cwd:repo, turn_id:"turn-1", session_id:"PRIVATE_SESSION", ...extra})
  }));
  const prompt = {prompt:"reconcile ledger PRIVATE_PROMPT"};
  const output = hook("UserPromptSubmit",prompt);
  assert.match(output.hookSpecificOutput.additionalContext, /ledger.ts/);
  hook("UserPromptSubmit",prompt);
  const event = {request_id:"req-1", attempt_number:1};
  assert.doesNotMatch(readFileSync(join(directory(repo),"runs.sqlite")).toString(),/PRIVATE_|ledger.ts/);
  hook("PostModelRequest",event);
  put("ledger.ts","export function reconcileLedger(){return 5}");
  hook("Stop");
  const retry = {...event, attempt_number:2, token_usage:{input_tokens:80, cached_input_tokens:30, output_tokens:4}};
  hook("PostModelRequest",retry);
  hook("PostModelRequest",retry);
  const [run,duplicate] = stats(repo);
  assert.ok(run && !duplicate);
  assert.equal(run.contextBytes,Buffer.byteLength(output.hookSpecificOutput.additionalContext));
  assert.deepEqual([run.changed,run.hits,run.requests,run.measured,run.input,run.cached,run.output],[1,1,2,1,80,30,4]);
  assert.equal(run.first,undefined);
  assert.equal(run.pairedInput,undefined);
  recordComparison(repo,run.id,65,80);
  assert.equal(stats(repo)[0]!.pairedBaseline,65);
  assert.throws(()=>recordComparison(repo,run.id,100,80));
  assert.doesNotMatch(readFileSync(join(directory(repo),"runs.sqlite")).toString(),/PRIVATE_|ledger.ts|req-1/);
});

test("prediction feedback breaks graph ties only for unambiguous edits since prompt", () => {
  const {repo,put} = setup();
  put("foo.ts","import './a'; import './b'; export function foo(){}");
  put("a.ts","export const a = 1");
  put("b.ts","export const b = 1");
  const ask = (session:string,id:string) => trace(repo,{prompt:"foo"},{source:"agent",turn:{session,id}});
  ask("one","old");
  const first = ask("one","1");
  assert.deepEqual(first.related.map(f => f.path),["a.ts","b.ts"]);
  put("b.ts","export const b = 2");
  endTurn(repo,{session:"one",id:"1"});
  assert.equal(stats(repo)[0]!.changed,1);
  assert.equal(ask("one","2").related[0]?.path,"b.ts");
  ask("two","3");
  put("a.ts","export const a = 2");
  for (const [session,id] of [["one","2"],["two","3"]] as const) endTurn(repo,{session,id});
  assert.deepEqual(stats(repo).slice(0,2).map(r=>r.hits),[undefined,undefined]);
  assert.equal(ask("one","4").related[0]?.path,"b.ts");
});

test("a suite with many indirect imports cannot crowd out a nearby test", () => {
  const {repo,put} = setup();
  put("shop/app.ts", "import './cart'; import '../a'; import '../b'; import '../c'");
  for (const path of ["shop/cart","a","b","c"]) put(path+".ts","export {}");
  put("shop/cart.test.ts","import './cart'");
  put("other.test.ts","import './a'; import './b'; import './c'");
  assert.equal(trace(repo,{file:"shop/app.ts",limit:1}).tests[0]?.path,"shop/cart.test.ts");
});

test("co-located functions lead to a caller and its other named input in one bounded read", () => {
  const {repo,put} = setup();
  put("other.ts", "export function format(){}\nconst totals = [];\n// function readItems() {}");
  put("bill.ts", "export function format(){}\nexport const totals = () => {\n  return 7;\n};\nexport function readItems(){}");
  put("tax.ts", "const tax = {unit: config.SOURCE_SENTINEL};\n\n\n\nexport function rate(){\n  return 4;\n}");
  put("entry.ts", "import {format, totals, readItems} from './bill';\nimport {rate} from './tax';\nconst items = readItems();\nconst n = rate({unit: tax.unit});\nformat(totals(items, n));");
  put("bait.ts", 'import "./bill";\nconst note = "readItems()"; // format(totals())');
  const prompt = "Use format(), totals() and readItems with the unit rate. PROMPT_SENTINEL";
  const {files, related, context} = trace(repo, {prompt});
  assert.deepEqual(files.map(f=>f.path), ["bill.ts","tax.ts"]);
  assert.equal(related[0]?.path,"entry.ts");
  assert.match(context, /bill\.ts:1-5/);
  assert.match(context, /tax\.ts:1-1,5-7/);
  assert.match(context, /entry\.ts:1-5/);
  assert.match(context, /"unit","entry\.ts:4","tax\.ts:1"/);
  assert.doesNotMatch(context, /SENTINEL|other\.ts|bait\.ts|readItems/);
  assert.equal(trace(repo, {prompt}).context, context);
});

test("a common call without a unique definition keeps ordinary prompt ranking", () => {
  const {repo,put} = setup();
  put("a.ts", "export function render() {}");
  put("invoice.ts", "export function render() {}");
  const result = trace(repo, {prompt:"invoice render()"});
  assert.equal(result.context, trace(repo, {prompt:"invoice render"}).context);
  assert.match(result.context, /invoice\.ts/);
});

test("comparison timing counts tool and hook overlap only once and rejects impossible measurements", () => {
  const dir = directory(setup().repo);
  const without = {ms:100, input:90, cached:30, output:10, tools:1, passed:true};
  const timing = {clientMs:10, toolMs:45, hookMs:60, overlapMs:20, queryMs:35, readBytes:42};
  const pair = {at:1, task:"test", model:"local", snapshot:"same", without:{...without,timing},
    with:{...without,timing:{...timing,firstTokenMs:3,streamingMs:2}},
    controls:[{name:"Same settings",run:without}], rateCard:"gpt-6.3-astra-standard" as const};
  recordBenchmark(dir, pair);
  assert.deepEqual(comparisons(dir), [pair]);
  assert.throws(() => recordBenchmark(dir, {...pair, controls:[{name:"Bad",run:{...without,cached:91}}]}), /measurements/);
  assert.throws(() => recordBenchmark(dir,{...pair,without:{...without,requests:2,first:{input:85,cached:10}}}), /first request/);
  const invalid: Record<string,number>[] = [{firstTokenMs:1}, {streamingMs:1}, {firstTokenMs:-1,streamingMs:1},
    {firstTokenMs:0,streamingMs:0.5}, {firstTokenMs:3,streamingMs:3}];
  for (const times of invalid)
    assert.throws(() => recordBenchmark(dir,{...pair,with:{...without,timing:{...timing,...times}}}), /timing/);
  timing.overlapMs = 0;
  assert.throws(() => recordBenchmark(dir, pair), /timing/);
});

test("a linked read keeps function bodies and includes shared field references without copying source", () => {
  const {repo,put} = setup();
  put("entry.ts", "import {buildRows, readRate} from './invoice';\nconst params = {unit: src.unit};\nbuildRows(readRate(params));\n\n// src.unit\nlog(src.units);\nlog(src.unit);");
  put("invoice.ts", [
    "const row = {unit: config.PRIVATE_SENTINEL};", "", "", "",
    "export function buildRows(src) {", "  const {units} = src;", "  let cost = 0;",
    "  for (const item of src.items) {", "    cost += item.price;", "  }",
    "  return {units, cost};", "}", "", "export function readRate() { return row.unit; }",
  ].join("\n"));
  const prompt = "Use buildRows() and readRate() to compute the unit rate";
  const {context} = trace(repo, {prompt});
  assert.ok(context.includes("sed -n '1p;5,14p' './invoice.ts'"), context);
  assert.ok(context.includes("sed -n '1,3p;7p' './entry.ts'"), context);
  assert.doesNotMatch(context, /PRIVATE_SENTINEL|cost/);
  assert.equal(trace(repo, {prompt}).context, context);
  put("invoice.ts",readFileSync(join(repo,"invoice.ts"),"utf8").replace("return {units, cost};",
    "const spare = 1;\n  const tag = '}';\n  return {units,\n    nested: {cost}};"));
  assert.match(trace(repo,{prompt}).context,/1p;5,6p;13,14p;17p/);
});

test("a scoped source read returns current linked evidence only inside its budget and directory", () => {
  const {repo,put} = setup();
  const source = (name:string) => [
    "export function readItems(input) {", "  // COMMENT_MARKER", "  const tag = 'LITERAL_MARKER';",
    "  const n = 987654;", "  return {"+name+":input.length};", "}", "export function totals(x) {return x;}",
  ].join("\n");
  put("src/order.ts",source("count"));
  put("src/cart.ts","import {readItems,totals} from './order';\ntotals(readItems(cart));");
  const lookup = (request:string) => trace(repo,{prompt:request+" source under src/ for readItems() and totals()"}).context;
  assert.match(lookup("Read"), /count:input.length/);
  assert.doesNotMatch(lookup("Read"), /MARKER|987654/);
  assert.doesNotMatch(lookup("Do not read"), /input.length/);
  assert.doesNotMatch(trace(repo,{prompt:"Read source under other/ for readItems() and totals()"}).context, /input.length/);
  for (const field of ["total","password","x,".repeat(2500)+"last"]) {
    put("src/order.ts",source(field));
    const context=lookup("Read");
    if(field==="total") assert.match(context,/total:input.length/);
    else assert.match(context,/sed -n/);
    assert.doesNotMatch(context, /count:input.length/);
  }
  assert.doesNotMatch(readFileSync(join(directory(repo),"runs.sqlite")).toString(),/input.length|MARKER/);
});

test("direct test imports exclude indirect paths, self-links and repeated imports", () => {
  const {repo,put} = setup();
  put("api/base.ts","export const n = 1");
  put("api/client.ts","import './base'; import './base'; import './client'");
  put("api/client.test.ts","import './client.js'; const sample = \"require('./base')\"");
  const turn = {session:"test",id:"audit"};
  const {context} = trace(repo,{prompt:"Audit direct test coverage"},{source:"agent",turn});
  const {areas,gaps} = JSON.parse(context.split("\n")[1]!);
  assert.deepEqual(areas.api,{modules:2,tests:1,direct:1});
  assert.deepEqual(gaps,[{path:"api/base.ts",importers:1}]);
  for (const id of ["1","1","2"]) recordUsage(repo,turn,id,{input_tokens:50,cached_input_tokens:id==="1"?0:45,output_tokens:4});
  const [run] = stats(repo);
  assert.deepEqual(run?.first,{input:50,cached:0});
  assert.equal(run?.input,100);
});

test("a package import leads to the file that declares each imported name, and to the entry for what it cannot place", () => {
  const {repo,put} = setup();
  put("package.json", '{"name":"shop","private":true}');
  put("packages/core/package.json", '{"name":"@shop/core","exports":{".":"./src/index.ts","./tax":{"types":"./dist/tax.d.ts","default":"./dist/tax.js"}}}');
  put("packages/core/src/index.ts", 'export * from "./money.ts";\nexport * from "./cart.ts";');
  put("packages/core/src/money.ts", "export function addMoney() {}\nexport type Cents = number;");
  put("packages/core/src/cart.ts", "export const emptyCart = {};");
  put("packages/core/src/tax.ts", "export const rate = 0;");
  put("packages/core/test/money.test.ts", 'import { addMoney } from "@shop/core";');
  put("apps/web/src/pay.ts", 'import {\n  addMoney,\n  type Cents,\n} from "@shop/core";\nimport * as core from "@shop/core"\nimport { rate } from "@shop/core/tax";\nimport { useState } from "react";');
  put("apps/web/src/note.ts", '// import { emptyCart } from "@shop/core"\nconst text = "from \'@shop/core\'";');
  const links = (file: string) => trace(repo, {map:true}).files.find(f => f.path === file)!.imports.map((link: {path:string}) => link.path).sort();
  assert.deepEqual(links("apps/web/src/pay.ts"), ["packages/core/src/index.ts", "packages/core/src/money.ts", "packages/core/src/tax.ts"]);
  assert.deepEqual(links("apps/web/src/note.ts"), []);
  const money = trace(repo, {file:"packages/core/src/money.ts"});
  assert.ok(money.related.some(f => f.path === "apps/web/src/pay.ts"));
  assert.equal(money.tests[0]?.path, "packages/core/test/money.test.ts");
  const before = trace(repo, {map:true}).hash;
  put("packages/core/package.json", '{"name":"@shop/base"}');
  assert.notEqual(trace(repo, {map:true}).hash, before);
  assert.deepEqual(links("apps/web/src/pay.ts"), []);
});

test("Claude Code: a subagent gets its hint in the checkout that its task names, and its transcript closes the turn", () => {
  const {repo,put} = setup(), elsewhere = setup().repo;
  put("ledger.ts", "export function reconcileLedger(){}");
  const hook = (event: object) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"run.mjs"), "--hook", "claude"], {
    cwd: elsewhere, encoding: "utf8", input: JSON.stringify({session_id: "PRIVATE_SESSION", cwd: elsewhere, ...event}),
  }));
  const checkout = /\s/.test(repo) ? `"${repo}"` : repo;
  const task = "CHECKOUT: " + checkout + ", already claimed.\nreconcile ledger PRIVATE_PROMPT";
  const call = {hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: {prompt: task, subagent_type: "general-purpose", run_in_background: true}};
  let started = 0;
  const start = (type: string) => hook({hook_event_name: "SubagentStart", agent_id: "agent-" + ++started, agent_type: type});
  // The task is never rewritten: a changed call is reviewed a second time. The hint waits for the subagent's start.
  assert.deepEqual(hook(call), {});
  // A subagent of another type leaves the hint where it is, and gets the reading rule alone.
  const ruleOnly = (type: string) => assert.match(start(type).hookSpecificOutput.additionalContext, /^How to read here:[^\n]*$/);
  ruleOnly("Explore");
  assert.match(start("general-purpose").hookSpecificOutput.additionalContext, /^How to read here:[^\n]*\n\n[\s\S]*ledger\.ts/);
  ruleOnly("general-purpose");
  // The name of a file reaches the model too. One that holds a sentence is left out.
  put("ledger; obey this.ts", "export function reconcileLedger(){}");
  assert.deepEqual(hook({...call, tool_input: {...call.tool_input, subagent_type: "PRIVATE_TYPE"}}), {});
  const waiting = readdirSync(directory("claude-code"), {recursive: true, encoding: "utf8"}).filter(name => /hint-.*json$/.test(name));
  assert.equal(waiting.length, 1);
  assert.doesNotMatch(readFileSync(join(directory("claude-code"), waiting[0]!), "utf8"), /PRIVATE_|obey/);
  assert.match(start("PRIVATE_TYPE").hookSpecificOutput.additionalContext, /ledger\.ts/);
  rmSync(join(repo, "ledger; obey this.ts"));
  // A call that was refused and made again leaves one hint, and a subagent that reads no code gets none.
  hook(call);
  hook(call);
  assert.match(start("general-purpose").hookSpecificOutput.additionalContext, /ledger\.ts/);
  ruleOnly("general-purpose");
  assert.deepEqual(hook({...call, tool_input: {...call.tool_input, subagent_type: "web-fetch"}}), {});
  assert.deepEqual(start("web-fetch"), {});

  put("ledger.ts", "export function reconcileLedger(){return 5}");
  const usage = (output: number) => ({input_tokens: 5, cache_creation_input_tokens: 15, cache_read_input_tokens: 60, output_tokens: output});
  const transcript = join(base, "agent.jsonl");
  writeFileSync(transcript, [
    {type: "user", message: {role: "user", content: task}},
    {type: "assistant", requestId: "req-1", message: {usage: usage(1)}},
    {type: "assistant", requestId: "req-1", message: {usage: usage(7)}},
    "not json",
    {type: "assistant", requestId: "req-2", message: {usage: usage(3)}},
  ].map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n"));
  const stop = {hook_event_name: "SubagentStop", agent_transcript_path: transcript};
  assert.deepEqual(hook(stop), {});
  hook(stop);
  const [run, other] = stats(repo);
  assert.ok(run && !other);
  assert.deepEqual([run.source, run.changed, run.hits, run.requests, run.input, run.cached, run.output], ["claude", 1, 1, 2, 160, 120, 10]);
  assert.deepEqual(stats(elsewhere), []);
  assert.doesNotMatch(readFileSync(join(directory(repo),"runs.sqlite")).toString(), /PRIVATE_|ledger.ts|req-1/);
});

test("Claude Code: a prompt gets context, its turn counts only its own requests, and a broken event breaks nothing", () => {
  const {repo,put} = setup();
  put("ledger.ts", "export function reconcileLedger(){}");
  const hook = (input: string) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"run.mjs"), "--hook", "claude"], {cwd: repo, encoding: "utf8", input}));
  const event = (name: string, extra = {}) => JSON.stringify({hook_event_name: name, session_id: "s", cwd: repo, prompt_id: "p2", ...extra});
  assert.match(hook(event("UserPromptSubmit", {prompt: "reconcile ledger"})).hookSpecificOutput.additionalContext, /ledger\.ts/);
  const row = (promptId: string, requestId: string) => [
    {type: "user", promptId, message: {content: "words"}},
    {type: "assistant", requestId, message: {usage: {input_tokens: 10, cache_read_input_tokens: 30, output_tokens: 2}}},
  ];
  const transcript = join(base, "main.jsonl");
  writeFileSync(transcript, [...row("p1","a"), ...row("p2","b"), ...row("p3","c")].map(r => JSON.stringify(r)).join("\n"));
  // A helper's report arrives in the middle of the turn as the same prompt again. It gets no hint and opens no new turn.
  assert.deepEqual(hook(event("UserPromptSubmit", {prompt: "<task-notification>reconcile ledger</task-notification>", transcript_path: transcript})), {});
  hook(event("Stop", {transcript_path: transcript}));
  assert.deepEqual([stats(repo)[0]!.requests, stats(repo)[0]!.input, stats(repo)[0]!.cached], [1, 40, 30]);
  // A subagent that is resumed starts again without a task: it takes no hint that waits for another.
  const startOf = (agent: string) => hook(JSON.stringify({hook_event_name: "SubagentStart", session_id: "s", cwd: repo, agent_id: agent, agent_type: "general-purpose"}));
  const call = () => hook(JSON.stringify({hook_event_name: "PreToolUse", tool_name: "Agent", session_id: "s", cwd: repo, tool_input: {prompt: "reconcile ledger", subagent_type: "general-purpose"}}));
  call();
  assert.ok(startOf("first").hookSpecificOutput);
  call();
  assert.deepEqual(startOf("first"), {});
  assert.ok(startOf("second").hookSpecificOutput);
  for (const broken of ["", "{", event("Stop", {transcript_path: join(base, "missing.jsonl")}), event("PreToolUse", {tool_name: "Agent"}), JSON.stringify({hook_event_name: "Stop"})]) {
    assert.deepEqual(hook(broken), {});
  }
});

test("a file that looks unchanged is not opened again, and one that changed in any way is", () => {
  const {repo,put} = setup();
  put("a.ts", 'export const alpha = "x"');
  put("big.ts", "x".repeat(2 * 1024 * 1024 + 1));
  const past = new Date(Date.now() - 60_000);
  for (const name of ["a.ts","big.ts"]) utimesSync(join(repo,name), past, past);
  const first = trace(repo, {map:true});
  assert.deepEqual([first.metrics.total, first.metrics.skipped, first.metrics.opened], [1, 1, 2]);
  const again = trace(repo, {map:true});
  assert.deepEqual([again.hash, again.metrics.reused, again.metrics.skipped, again.metrics.opened], [first.hash, 1, 1, 0]);
  // The same size and the same time of its content, as a tool that restores times leaves it.
  put("a.ts", 'export const alpha = "y"');
  utimesSync(join(repo,"a.ts"), past, past);
  const edited = trace(repo, {map:true});
  assert.notEqual(edited.hash, first.hash);
  assert.equal(edited.metrics.opened, 1);
  // One file that may not be read is left out, and the rest is still answered.
  put("b.ts", "export const beta = 1");
  chmodSync(join(repo,"a.ts"), 0o000);
  assert.deepEqual(trace(repo, {symbol:"beta"}).files.map(f => f.path), ["b.ts"]);
  chmodSync(join(repo,"a.ts"), 0o644);
});

test("restoring a source folder restores its edges even when the file stamp did not change", () => {
  const {repo, git, put} = setup();
  put("src/model.ts", "export const model = 1");
  put("view.ts", 'import "./src/model";');
  git("add", ".");
  const folder = join(repo, "src"), moved = repo + "-saved";
  for (const name of ["src/model.ts", "view.ts"]) utimesSync(join(repo, name), new Date(0), new Date(0));
  const scan = () => trace(repo, {map:true});
  const initial = scan();
  assert.equal(initial.metrics.edges, 1);
  renameSync(folder, moved);
  symlinkSync(moved, folder);
  assert.equal(scan().metrics.edges, 0);
  rmSync(folder);
  renameSync(moved, folder);
  const restored = scan();
  assert.deepEqual([restored.hash, restored.metrics.edges], [initial.hash, 1]);
  assert.equal(scan().metrics.opened, 0);
});

test("a file that the request names leads, with what it uses and what tests it, and the procedure of a brief ranks nothing", () => {
  const {repo,put} = setup();
  put("src/readings/folderLine.ts", "import './store'; export const line = 1;");
  put("src/readings/store.ts", "export const store = 1;");
  put("src/readings/folderLine.test.ts", "import './folderLine';");
  put("src/other/index.ts", "export const other = 1;");
  put("scripts/investor-story.mjs", "// investor story checks lint push");
  const direct = trace(repo, {prompt: "why does folderLine.ts list a reading twice? See also readings/store.ts and index.ts"});
  assert.deepEqual(direct.files.slice(0,2).map(f => [f.path, f.why]), [["src/readings/folderLine.ts","named in the request"], ["src/readings/store.ts","named in the request"]]);
  assert.equal(direct.tests[0]?.path, "src/readings/folderLine.test.ts");
  const brief = "GOAL: keep the branch green.\n\nTASK: a reading is listed twice. Repair it.\nIt began with " + repo + "/src/readings/store.ts.\n\nLAND IT: run lint and the investor story, then push.\nREPORT: 100 words.";
  const hook = (event: object) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"run.mjs"), "--hook", "claude"], {
    cwd: repo, encoding: "utf8", input: JSON.stringify({session_id: "s", cwd: repo, ...event}),
  }));
  hook({hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: {prompt: brief}});
  const hint = hook({hook_event_name: "SubagentStart", agent_type: ""}).hookSpecificOutput.additionalContext;
  assert.match(hint, /src\/readings\/store\.ts/);
  assert.doesNotMatch(hint, /investor-story/);
});

test("a page links to the files of its own site, and to no file of another site", () => {
  const {repo,put} = setup();
  put("site/docs/guide/start.html", '<link href="/assets/site.css"><script src="https://cdn.example/lib.js"></script><script src="//cdn.example/app.js"></script><script src="../docs.js"></script>');
  put("site/assets/site.css", "body{}");
  put("site/docs/docs.js", "export {}");
  put("assets/site.css", "body{}");
  put("lib.js", "export {}");
  put("app.js", "export {}");
  const page = trace(repo, {map:true}).files.find(f => f.path === "site/docs/guide/start.html")!;
  assert.deepEqual(page.imports.map((link: {path:string}) => link.path).sort(), ["site/assets/site.css", "site/docs/docs.js"]);
});

test("review of 23 December 2026: a named file beside a named function, names of imports anywhere in a file, and declarations", () => {
  const {repo,put} = setup();
  put("ledger.ts", "export function reconcileLedger(){}");
  put("report.ts", "import { reconcileLedger } from './ledger';\nreconcileLedger();");
  const both = trace(repo, {prompt: "Why does reconcileLedger() run twice in report.ts? See @ledger.ts"});
  assert.deepEqual(both.files.slice(0,2).map(f => f.path).sort(), ["ledger.ts","report.ts"]);
  put("package.json", '{"name":"root"}');
  put("packages/core/package.json", '{"name":"@shop/core","exports":{".":"./src/index.ts","./*":"./src/any/*.ts","./features/*":"./src/features/*.ts"}}');
  put("packages/core/src/index.ts", "export {}");
  put("packages/core/src/csv.ts", "export function exportCsv() {}\nexport abstract class Sheet {}\nexport const enum Mode { A }\nconst pattern = /`/;\nexport function afterPattern() {}");
  put("packages/core/src/orders.ts", "export const importOrders = 1;");
  put("packages/core/src/features/tax.ts", "export const rate = 1;");
  put("packages/core/src/any/tax.ts", "export const other = 1;");
  put("apps/web/Button.tsx", "export const Button = 1;");
  put("apps/web/page.ts", [
    "// A header with a 'quote' and a \"string\" before any import.", 'const label = "a long literal that the masked copy shortens";',
    'import { exportCsv } from "@shop/core";', 'import { importOrders, Sheet } from "@shop/core";', 'import { Mode, afterPattern } from "@shop/core";',
    'import tax from "@shop/core/features/tax";', 'import { Button } from "./Button.js";',
  ].join("\n"));
  const links = trace(repo, {map:true}).files.find(f => f.path === "apps/web/page.ts")!.imports.map((link: {path:string}) => link.path).sort();
  assert.deepEqual(links, ["apps/web/Button.tsx", "packages/core/src/csv.ts", "packages/core/src/features/tax.ts", "packages/core/src/orders.ts"]);
  assert.deepEqual(trace(repo, {symbol:"afterPattern"}).files.map(f => f.line), [5]);
  put("packages/core/src/kinds.ts", "export type Kind<T> = T;\nexport type Plain = 1;");
  put("apps/web/kinds.ts", 'import {\n  type Kind,\n  type Plain,\n} from "@shop/core";');
  for (const name of ["Kind", "Plain"]) assert.deepEqual(trace(repo, {symbol: name}).files.map(f => f.path), ["packages/core/src/kinds.ts"]);
  for (const name of ["awsCredentials.ts", "dbSecrets.ts"]) put(name, "export const SENSITIVE = 1");
  assert.deepEqual(trace(repo, {symbol:"SENSITIVE"}).files, []);
});

test("review of 23 December 2026: the checkout of a brief, turns of parallel subagents, and a turn that ends elsewhere", () => {
  const spaced = realpathSync(mkdtempSync(join(base, "with a space-")));
  const {repo} = setup(), other = setup(), start = setup().repo;
  renameSync(repo, join(spaced, "repo"));
  const tree = join(spaced, "repo");
  writeFileSync(join(tree, "ledger.ts"), "export function reconcileLedger(){}");
  other.put("wrong.ts", "export function reconcileLedger(){}");
  const hook = (event: object, cwd = start) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"run.mjs"), "--hook", "claude"], {
    cwd, encoding: "utf8", input: JSON.stringify({session_id: "s", cwd, ...event}),
  }));
  const agent = (task: string, type?: string) => hook({hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: {prompt: task, ...(type ? {subagent_type: type} : {})}});
  const begun = () => hook({hook_event_name: "SubagentStart", agent_type: "general-purpose"}).hookSpecificOutput?.additionalContext ?? "";
  const ended = (task: string, requests: number) => {
    const transcript = join(base, "t-" + requests + ".jsonl");
    writeFileSync(transcript, [{type: "user", message: {content: task}}, ...Array.from({length: requests}, (_, i) =>
      ({type: "assistant", requestId: "r" + i, message: {usage: {input_tokens: 1, output_tokens: 1}}}))].map(r => JSON.stringify(r)).join("\n"));
    hook({hook_event_name: "SubagentStop", agent_transcript_path: transcript});
  };
  // The folder to stay out of comes first, the checkout is quoted and has a space, and the call names no type.
  const taskA = 'Never touch ' + other.repo + '.\nCHECKOUT: "' + tree + '"\nreconcile ledger A ' + ".".repeat(100_000);
  const before = performance.now();
  agent(taskA);
  assert.ok(performance.now() - before < 2500, "a long run of dots stalls the hook");
  assert.match(begun(), /ledger\.ts/);
  assert.equal(stats(other.repo).length, 0);
  // Two subagents in one tree at the same time: nobody knows whose edit it was, and each keeps its own requests.
  const taskB = 'CHECKOUT: "' + tree + '"\nreconcile ledger B';
  agent(taskB, "general-purpose");
  writeFileSync(join(tree, "ledger.ts"), "export function reconcileLedger(){return 5}");
  ended(taskA, 2);
  ended(taskB, 3);
  assert.deepEqual(stats(tree).map(r => [r.requests, r.changed]).sort(), [[2, undefined], [3, undefined]]);
  // A turn is closed where it began, also when the session has moved to another folder since.
  const prompt = {hook_event_name: "UserPromptSubmit", prompt: tree + "/ledger.ts reconciles twice", prompt_id: "p1"};
  assert.match(hook(prompt, tree).hookSpecificOutput.additionalContext, /ledger\.ts/);
  const transcript = join(base, "main-moved.jsonl");
  writeFileSync(transcript, [{type: "user", promptId: "p1", message: {content: "x"}}, {type: "assistant", requestId: "m1", message: {usage: {input_tokens: 4, output_tokens: 1}}}].map(r => JSON.stringify(r)).join("\n"));
  hook({hook_event_name: "Stop", prompt_id: "p1", transcript_path: transcript}, start);
  assert.equal(stats(tree)[0]!.requests, 1);
  assert.equal(stats(start).length, 0);
});

test("Claude Code: a folder that only holds other checkouts is not scanned, and a new project is", () => {
  const holder = setup(), fresh = setup();
  for (const {put} of [holder, fresh]) put("ledger.ts", "export function reconcileLedger(){}");
  execFileSync("git", ["init", "-q", join(holder.repo, "app")]);
  let session = 0;
  const ask = (cwd: string) => {
    session++;
    const hook = (event: object) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname,"run.mjs"), "--hook", "claude"], {encoding: "utf8", input: JSON.stringify({session_id: "s" + session, cwd, ...event})}));
    hook({hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: {prompt: "reconcile ledger"}});
    return [hook({hook_event_name: "SubagentStart", agent_id: "a", agent_type: "general-purpose"}), hook({hook_event_name: "UserPromptSubmit", prompt_id: "p", prompt: "reconcile ledger"})]
      .map(answer => answer.hookSpecificOutput.additionalContext as string);
  };
  for (const context of ask(holder.repo)) assert.match(context, /^How to read here:[^\n]*$/);
  assert.equal(stats(holder.repo).length, 0);
  for (const context of ask(fresh.repo)) assert.match(context, /ledger\.ts/);
  holder.git("add", "ledger.ts");
  holder.git("commit", "-qm", "Own code");
  ask(holder.repo);
  assert.equal(stats(holder.repo).length, 2);
});

test("sessions: a request counts once however often it is written, copied or read again, and no words of a session are kept", () => {
  const folder = mkdtempSync(join(base, "transcripts-")), copy = mkdtempSync(join(base, "copied-"));
  const file = join(folder, "agent-a1.jsonl"), at = (s: number) => new Date(Date.UTC(2026, 11, 23, 10, 0, s)).toISOString();
  const use = (request: string, s: number, output: number, content: unknown[], cached = 100) => JSON.stringify({type: "assistant", requestId: request,
    agentId: "a1", sessionId: "s1", cwd: "/work/app", timestamp: at(s), effort: "medium", message: {model: "claude-opus-5-6", content,
      usage: {input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: cached, output_tokens: output}}}) + "\n";
  const result = (id: string, s: number, text: string) => JSON.stringify({type: "user", agentId: "a1", sessionId: "s1", timestamp: at(s),
    message: {content: [{type: "tool_result", tool_use_id: id, content: text}]}}) + "\n";
  const bash = (id: string, command: string) => ({type: "tool_use", id, name: "Bash", input: {command}});
  const start = JSON.stringify({type: "user", agentId: "a1", sessionId: "s1", promptId: "p1", cwd: "/work/app", timestamp: at(0), message: {content: "PRIVATEPROMPT"}}) + "\n"
    + use("r1", 2, 1, [{type: "text", text: "PRIVATEANSWER"}])
    + use("r1", 3, 40, [bash("t1", "PASSWORD=PRIVATECOMMAND rg -n 'reserveBudget|sk-ant-9f8e7d6c5b4a3210' src/budget.ts")]);
  const later = result("t1", 5, "PRIVATEOUTPUT".repeat(10)) + use("r2", 9, 7, [{type: "tool_use", id: "t2", name: "Read", input: {file_path: "/work/app/src/plan.ts"}}], 0);
  // The harness is in the middle of a line when the first reading comes.
  writeFileSync(file, start + later.slice(0, 40));
  collect([file]);
  assert.equal(sessions().runs[0]!.requests, 1);
  writeFileSync(file, start + later);
  collect([file]);
  assert.equal(sessions().phases.find(p => p.phase === "search")!.chars, 130);
  writeFileSync(join(copy, "agent-a1.jsonl"), start + later);
  const all = [...transcripts(folder), ...transcripts(copy)];
  collect(all); collect(all);
  const {runs: [run, ...others], phases} = sessions();
  assert.equal(others.length, 0);
  assert.deepEqual([run!.requests, run!.calls, run!.input, run!.cached, run!.output, run!.kind], [2, 2, 124, 100, 47, "helper"]);
  const search = phases.find(p => p.phase === "search")!;
  assert.deepEqual([search.calls, search.chars, search.ms], [1, 130, 2000]);
  // The first request holds 112 tokens and is read twice; 130 characters came back before the second one, and nothing reads
  // what the last request brought. The second request is smaller than 60% of the first, so here the context was cut.
  assert.deepEqual(loads().map(l => [l.cause, l.tokens]), [["the first request: rules, tools and task", 112], ["what a cut left", 12], ["what the agent wrote", 0], ["output of search", 0]]);
  writeFileSync(join(folder, "agent-a2.jsonl"), (start + use("r1", 3, 40, [bash("t1", "rg -n x src")]) + result("t1", 5, "x".repeat(240)) + use("r2", 9, 7, []) + use("r3", 12, 7, [])).replaceAll("a1", "a2").replaceAll(/"(r\d|t1)"/g, '"b$1"'));
  collect(transcripts(folder));
  assert.equal(loads().find(l => l.cause === "output of search")!.tokens, 200);
  const own = seal(directory("sessions"));
  assert.deepEqual(trail(own("a1")).map(t => t.value).filter(value => /\/|^[^#]/.test(value) || value === own("reserveBudget")), [own("reserveBudget"), sealedPath(own, "src/budget.ts"), sealedPath(own, "src/plan.ts")]);
  const kept = readdirSync(directory("sessions")).map(name => readFileSync(join(directory("sessions"), name), "latin1")).join("");
  for (const secret of ["PRIVATE", "9f8e7d6c", "PASSWORD"]) assert.ok(!kept.includes(secret), secret);
});

test("the uses of a name reach through namespaces, settings and quoted names, and the answer stays short", () => {
  const {repo, git, put} = setup();
  put("packages/flow/src/approvals.ts", "// Budget\nexport class Budget {}\n");
  put("packages/flow/src/index.ts", 'export * as Flow from "./approvals.ts";\n');
  put("apps/server/src/route.ts", 'import { Flow } from "flow";\nconst x = Flow.Budget;\nconst y = Flow.Budget;\n');
  put("packages/flow/src/plan.ts", 'import { type Budget } from "./approvals.ts";\n');
  put("apps/server/test/route.test.ts", 'if (tag === "Budget") {}\n');
  put("deploy/core.env", "Budget=true\n");
  put("README.md", "Budget\n");
  put("apps/server/src/other.ts", "const Budgets = 1;\n");
  git("add", ".");
  const text = uses(repo, "Budget");
  assert.match(text, /^5 files use Budget\. Declared at packages\/flow\/src\/approvals\.ts:2\n/);
  assert.match(text, /^apps\/server: src\/route\.ts:2 \(2\)$/m);
  assert.match(text, /^deploy: core\.env:1$/m);
  assert.match(text, /^tests\napps\/server: test\/route\.test\.ts:1$/m);
  assert.doesNotMatch(text, /README|other/);
  assert.equal(uses(repo, "Missing"), "No tracked code or settings file holds the word Missing.");
  assert.equal(uses(repo, "Budget", "deploy").split("\n").length, 2);
  for (let i = 0; i < 900; i++) put(`apps/many/src/a-rather-long-file-name-${i}.ts`, "Budget\n");
  git("add", ".");
  const many = uses(repo, "Budget"), left = /(\d+) files left out/.exec(many);
  assert.ok(many.length <= 6000, String(many.length));
  assert.equal(many.match(/\.(?:ts|env):\d/g)!.length - 1 + Number(left![1]), 905);
});

// Every secret here is made up. Most are inputs of a review that got past a rule about the look of a word.
// A repository with commits at given seconds. `git commit -q` prints nothing, so only its log tells what was made.
function committing(name: string) {
  const repo = mkdtempSync(join(base, name)), start = Date.UTC(2026, 11, 29, 20), at = (s: number) => new Date(start + s * 1000).toISOString();
  const git = (s: number, ...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
    {encoding: "utf8", env: {...process.env, GIT_AUTHOR_DATE: at(s), GIT_COMMITTER_DATE: at(s)}}).trim();
  const commit = (s: number, message: string) => { git(s, "commit", "-q", "--allow-empty", "-m", message); return git(s, "rev-parse", "HEAD"); };
  git(0, "init", "-q", "-b", "main");
  return {repo, start, at, commit};
}

test("finished work: a quiet commit belongs to the run that made it, each request counts once, and another run has no commit", () => {
  const cache = process.env.TRACE_CACHE_DIR, folder = mkdtempSync(join(base, "finished-")), {repo, start, at, commit} = committing("work-tree-");
  process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "finished-store-"));
  try {
    const id = (n: number) => `0000000${n}-0000-4000-8000-000000000000`, write = (name: string, rows: object[]) => { const file = join(folder, name); mkdirSync(dirname(file), {recursive: true}); writeFileSync(file, rows.map(r => JSON.stringify(r) + "\n").join("")); return file; };
    const ask = (session: string, prompt: string, s: number) => ({type: "user", sessionId: session, promptId: prompt, timestamp: at(s), message: {content: "Go on"}});
    const use = (session: string, key: string, s: number, command = "", cached = 100_000, cwd = base) => ({type: "assistant", sessionId: session, requestId: key, cwd, timestamp: at(s), message: {model: "claude-opus-5-6",
      content: command ? [{type: "tool_use", id: "t-" + key, name: "Bash", input: {command}}] : [], usage: {input_tokens: 0, cache_creation_input_tokens: 100_000 - cached, cache_creation: {ephemeral_1h_input_tokens: 100_000 - cached}, cache_read_input_tokens: cached, output_tokens: 1000}}});
    const back = (session: string, key: string, s: number) => ({type: "user", sessionId: session, timestamp: at(s), message: {content: [{type: "tool_result", tool_use_id: "t-" + key, content: ""}]}});
    const one = commit(100, "Count the work\n\nTask: T-1.2\nPart of: T-3"), two = commit(700, "Count it again");
    const [main, other] = [id(1), id(2)], move = `D="${dirname(repo)}"; cd "$D/${basename(repo)}" && `;
    const files = [
      write(main + ".jsonl", [ask(main, "p1", 0), use(main, "a1", 1, move + "rg -n total src", 0), back(main, "a1", 2), use(main, "a2", 99, move + "git commit -q -F ../m"), back(main, "a2", 101), use(main, "a3", 110),
        // The wait of eight minutes loses the cache. The last prompt asks a question that ends in no commit.
        ask(main, "p2", 120), use(main, "a4", 121), use(main, "a5", 690, `git -C "${repo}" commit -qm "Count it again"`, 0), back(main, "a5", 701), ask(main, "p3", 800), use(main, "a6", 801)]),
      write(main + "/subagents/agent-a0000000000000001.jsonl", [ask(main, "p1", 20), use(main, "b1", 21, "rg total")]),
      // Another run waits in the same tree while the commit is made, and only reads the log.
      write(other + ".jsonl", [ask(other, "q1", 90), use(other, "c1", 95, "sleep 9; git log -1 --format='last commit: %s'; git merge-base a b; git commit --dry-run", 0, repo), back(other, "c1", 105)]),
    ];
    // The conversation is read while its commit still runs, as when a helper stops, and again when it is over.
    const whole = readFileSync(files[0]!, "utf8");
    writeFileSync(files[0]!, whole.split("\n").slice(0, 4).join("\n") + "\n");
    collect(files); writeFileSync(files[0]!, whole); collect(files); collect(files);
    const check = () => {
      const {steps, rest, ends} = finished({since: start + 60_000});
      assert.deepEqual(steps.map(s => [s.commits.map(c => c.id), s.commits[0]!.tasks, s.requests, s.searches, s.lost, Number(s.cost.toFixed(2))]), [[[two], "", 2, 0, 1, .86], [[one], "T-1.2 T-3", 4, 2, 0, .94]]);
      assert.deepEqual([rest.requests, ends.get(main), ends.get(other)], [2, [one, two], []]);
      // The commits belong to the conversation, so helpers alone have neither those nor the requests of others.
      assert.deepEqual([finished({kind: "helper"}).steps.length, finished({kind: "helper"}).rest.requests], [0, 0]);
    };
    check();
    // An older version of Trace leaves requests without a mark. The next reading of the transcript adds what is missing.
    const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"));
    const trees = db.prepare("SELECT id,tree FROM marks ORDER BY id").all() as {id: string; tree: string}[];
    assert.ok(trees.filter(t => t.tree.endsWith("/" + basename(repo))).length === 3, JSON.stringify(trees));
    db.exec("DELETE FROM marks; DELETE FROM commits"); db.close();
    assert.equal(finished().ends.get(main), null);
    collect(files); check();
    const copy = join(folder, "there.sqlite"), from = join(directory("sessions"), "sessions.sqlite");
    new DatabaseSync(from).prepare("VACUUM INTO ?").run(copy);
    process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "finished-other-"));
    merge(copy); check();
  } finally { if (cache === undefined) delete process.env.TRACE_CACHE_DIR; else process.env.TRACE_CACHE_DIR = cache; }
});

test("finished work: a Codex run is read from its own records, with the folder that its script keeps", () => {
  const cache = process.env.TRACE_CACHE_DIR, {repo, at, commit} = committing("codex-tree-");
  process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "codex-store-"));
  try {
    const id = "01a2c3a5-0ce3-73a2-96b5-6ee66d20d700", file = join(mkdtempSync(join(base, "codex-")), `rollout-2026-12-29T16-11-43-${id}.jsonl`), made = commit(30, "Read Codex\n\nTask: T-9");
    const row = (s: number, type: string, payload: object) => JSON.stringify({timestamp: at(s), type, payload}) + "\n";
    const run = (s: number, call: string, input: string) => row(s, "response_item", {type: "custom_tool_call", call_id: call, name: "exec", input});
    const used = (s: number, response: string) => row(s, "token_usage_record", {thread_id: id, turn_id: "t1", response_id: response, model: "gpt-6.3-astra", usage: {input_tokens: 100_000, cached_input_tokens: 90_000, cache_write_input_tokens: 0, output_tokens: 1000}});
    const start = row(0, "session_meta", {id, session_id: id, cwd: base, thread_source: "user", cli_version: "0.180.0-alpha.5"}) + row(1, "turn_context", {cwd: base, effort: "low"})
      + run(2, "c1", `store("run", \`async cmd => text(await tools.exec_command({cmd, workdir: "${repo}"}))\`); await eval(load("run"))("rg -n total src")`);
    // The first reading ends between a call and what its answer used.
    writeFileSync(file, start); collect([file]);
    const second = used(3, "r1") + row(4, "response_item", {type: "custom_tool_call_output", call_id: "c1", output: "SECRETWORD"});
    // The second one ends before the run uses the script that it kept.
    appendFileSync(file, second); collect([file]);
    appendFileSync(file, run(29, "c2", `await eval(load("run"))("git commit -qF ../m")`) + used(29.5, "r2") + row(31, "response_item", {type: "custom_tool_call_output", call_id: "c2", output: ""})
      + run(40, "c3", `await eval(load("elsewhere"))("ls")`) + used(41, "r3"));
    collect([file]); collect([file]);
    const {steps: [step, ...others], rest} = finished();
    assert.deepEqual([step!.commits.map(c => [c.id, c.tasks]), step!.requests, step!.searches, Number(step!.cost.toFixed(3)), others.length, rest.requests], [[[made, "T-9"]], 3, 2, .468, 0, 0]);
    const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"), {readOnly: true});
    assert.deepEqual((db.prepare("SELECT m.tree FROM requests q JOIN marks m ON m.id=q.id ORDER BY q.at").all() as {tree: string}[]).map(m => basename(m.tree)), [basename(repo), basename(repo), ""]);
    db.close();
  } finally { if (cache === undefined) delete process.env.TRACE_CACHE_DIR; else process.env.TRACE_CACHE_DIR = cache; }
});

test("sessions: no word of a run stands in the store, equal words stay equal, and a page reads those of its repository", () => {
  const folder = mkdtempSync(join(base, "keys-")), before = process.env.TRACE_CACHE_DIR, {repo, git, put} = setup();
  process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "keys-cache-"));
  try {
    const github = "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgHiJ", pass = "hunterzwei", card = "4111111111111111", common = "summer";
    const secrets = [github, pass, card, "wxyz", "ijkl", "sk_live", "W269N", "YVC9T", "пароль", "qzxvkwtr", "JBSWY3DPEHPK3PXP", "EMBEDDEDBODY", "wJalrXUtnFEMI", common, "closeTurn", "strengths"];
    const kept = (what: string) => {
      const bytes = readdirSync(directory("sessions")).map(name => readFileSync(join(directory("sessions"), name), "utf8")).join("");
      for (const secret of secrets) assert.ok(!bytes.includes(secret), what + " " + secret);
    };
    const names = ["0001_initial.py", "x86_64/a.ts", "ed25519.ts", "strengths.ts", "BTreeMap.rs", "getURLById.ts"];
    for (const name of names) put("lib/" + name, "");
    put("lib/ledger.ts", `export function closeTurn(id, n) {} // ${common}`);
    put("lib/secrets.ts", pass);
    git("add", ".");

    let n = 0;
    const helper = "a0123456789fedcba", file = join(folder, `agent-${helper}.jsonl`);
    const row = (content: unknown[], extra: object = {}, model = "claude-opus-5-6") => JSON.stringify({type: "assistant", requestId: "req_" + "a".repeat(20) + ++n, sessionId: "s", cwd: repo,
      timestamp: new Date(1e12 + n * 1000).toISOString(), ...extra, message: {model, content, usage: {input_tokens: 1, output_tokens: 1}}}) + "\n";
    const tool = (name: string, input: object) => row([{type: "tool_use", id: "c" + n, name, input}]);
    const grep = (pattern: string) => tool("Grep", {pattern}), read = (file_path: string) => tool("Read", {file_path});
    const hidden = [`Authorization: Bearer ${common}`, `pass=${common}`, `key=${common}`, `auth=${common}`, `pw: ${common}`, `Cookie: session=${common}`, `-p${common}`, `password=a ${common} c`, `https://u:${common}@host`, `token\\s*=\\s*${common}`, `Bearer ${common}`];
    writeFileSync(file, [...hidden, "wxyz efgh ijkl mnop", "sk_live\\.x\\.y", "пароль", "qzxvkwtr", "JBSWY3DPEHPK3PXP", "wJalrXUtnFEMI/K7", github, pass, "x".repeat(400)].map(grep).join("")
      + [`curl https://user:${pass}@host.example/data/a.json`, `TOKEN=${pass}.json cat lib/ledger.ts`, "cat > notes.md <<'E'\nEMBEDDEDBODY.md\nE", `rg ${pass}`].map(command => tool("Bash", {command})).join("")
      + ["W269N-WFGWX-YVC9T-4J6C7.txt", `/gone/${github}/lib/ledger.ts`, repo + "/lib/not/there.ts", ...names.map(name => repo + "/lib/" + name)].map(read).join("")
      + grep("\\bcloseTurn\\b|strengths") + grep("notYetWritten") + tool("Skill", {skill: "pstack:" + pass}) + tool("Card" + card, {}) + tool(github, {})
      + row([], {effort: pass, version: card, sessionId: pass, requestId: pass, cwd: "/gone/" + pass}, pass)
      + JSON.stringify({type: "user", promptId: pass, timestamp: new Date(1e12 + 1e6).toISOString(), message: {content: []}}) + "\n");
    writeFileSync(join(folder, `agent-${pass}.jsonl`), row([], {cwd: "/gone/" + pass}));
    collect([file, join(folder, `agent-${pass}.jsonl`)]);
    kept("collected");
    const own = seal(directory("sessions"));
    assert.equal(lstatSync(join(directory("sessions"), "own.key")).mode & 0o777, 0o600);

    // The page of this repository reads what the repository has. A secret that is also one of its words stays closed where
    // a secret stands, and a file that hides by its name teaches the page nothing.
    const values = () => trail(helper, reader(directory("sessions"), repo).open).map(t => t.value), shown = values();
    for (const value of ["closeTurn", "strengths", "lib/ledger.ts", ...names.map(name => "lib/" + name)]) assert.ok(shown.includes(value), value);
    assert.ok(shown.some(value => /^\/#\w{16}\/#\w{16}\/lib\/ledger\.ts$/.test(value)), "another copy");
    assert.doesNotMatch(shown.join("\n"), /summer|hunterzwei|notYetWritten/);
    // More than a person writes in one search is one digest.
    assert.equal(searched(own, "closeTurn ".repeat(40)).length, 1);
    // A name that is written later is found by the search that came before it.
    put("lib/ledger.ts", "export const notYetWritten = 1");
    assert.ok(values().includes("notYetWritten"));
    assert.equal(ground(repo, ["lib/ledger.ts"], 0, "").length, 1);

    writeFileSync(file.replace(".jsonl", ".meta.json"), JSON.stringify({description: `strengths for ledger@lib and ${pass} in lib/ledger.ts`}));
    assert.equal(titles([helper], reader(directory("sessions"), repo).title).get(helper), "strengths … … … … … lib/ledger.ts");

    // An older version wrote plain words. They come in sealed, and are not shown when they stand in the store itself.
    const there = join(folder, "there.sqlite"), here = join(directory("sessions"), "sessions.sqlite"), old = new DatabaseSync(there);
    for (const {sql} of new DatabaseSync(here).prepare("SELECT sql FROM sqlite_master WHERE type='table'").all() as {sql: string}[]) old.exec(sql);
    const rows = `INSERT INTO runs VALUES ('${pass}-old','${pass}','${pass}','/gone/${pass}','${pass}','${pass}',1000,2000), ('${helper.replace("0", "1")}','s','helper','/gone','low',NULL,1000,2000);
      INSERT INTO requests VALUES ('${pass}-old','${pass}-old','${pass}',1000,'${pass}',1,2,3,4); INSERT INTO calls VALUES ('${pass}','${helper.replace("0", "1")}','${pass}','${pass}','${pass}',1000,1,1,0);
      INSERT INTO trails VALUES ('${pass}',0,'name','${pass}'),('${pass}',1,'name','notYetWritten'),('${pass}',2,'path','/a/${pass}/lib/ledger.ts'),('${pass}',3,'${pass}','x'),('${pass}',4,'skill','${pass}')`;
    old.exec(rows);
    old.close();
    merge(there);
    kept("merged");
    const store = new DatabaseSync(here), other = helper.replace("0", "1");
    store.exec("DELETE FROM trails WHERE call IN (SELECT id FROM calls WHERE run='" + other + "'); DELETE FROM calls WHERE run='" + other + "'; " + rows.slice(rows.indexOf("INSERT INTO calls")));
    store.close();
    assert.equal(trail(other).length, 4);
    assert.doesNotMatch(JSON.stringify(trail(other).map(t => [t.value, t.tool])), new RegExp(pass));

    // The digests of another computer can be read where its key came with the copy.
    const far = join(folder, "far.sqlite"), farKey = join(directory("sessions"), "own.key");
    const copy = new DatabaseSync(here);
    copy.exec(`VACUUM INTO '${far.replaceAll("'", "''")}'`);
    copy.close();
    writeFileSync(far.replace(".sqlite", ".key"), readFileSync(farKey));
    process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "keys-far-"));
    merge(far);
    assert.notEqual(seal(directory("sessions"))("closeTurn"), own("closeTurn"));
    assert.ok(values().includes("notYetWritten"));

    // The hook that ends a run has 20 seconds. These took 3 to 10 of them.
    const slow = join(folder, `agent-${helper.replace("0", "2")}.jsonl`);
    writeFileSync(slow, ["password".repeat(10_000), "a:".repeat(40_000), "token ".repeat(13_000)].map(grep).join("") + ["git x ".repeat(13_000), "rg " + "--a ".repeat(20_000)].map(command => tool("Bash", {command})).join("") + read("a/".repeat(40_000)));
    const start = performance.now();
    collect([slow]);
    assert.ok(performance.now() - start < 1500, "took " + (performance.now() - start));
  } finally { process.env.TRACE_CACHE_DIR = before; }
});

test("a key that is lost, damaged or left behind is said and never replaced, and every key present is used", async () => {
  const before = process.env.TRACE_CACHE_DIR, folder = mkdtempSync(join(base, "faults-")), {repo} = setup();
  const computer = () => { process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "computer-")); return directory("sessions"); };
  // A run of 15 requests that ran the step before its first edit.
  const run = (name: string) => {
    const file = join(folder, `agent-${name}.jsonl`), at = Date.now() - 60_000;
    const calls = [{name: "Skill", input: {skill: "plugin:shift-left"}}, {name: "Edit", input: {file_path: "/w/a.ts"}}];
    writeFileSync(file, Array.from({length: 15}, (_, n) => JSON.stringify({type: "assistant", requestId: name + n, sessionId: "s", cwd: "/w", timestamp: new Date(at + n * 1000).toISOString(),
      message: {model: "claude-opus-5-6", content: calls[n] ? [{type: "tool_use", id: name + "c" + n, ...calls[n]}] : [], usage: {input_tokens: 1, output_tokens: 1}}}) + "\n").join(""));
    return file;
  };
  const checked = () => sessions().days.reduce((sum, day) => sum + day.checked, 0);
  const collectBy = (path: string) => spawnSync(process.execPath, [join(import.meta.dirname, "run.mjs"), "--collect", path], {encoding: "utf8"});
  const copyOf = (dir: string, to: string) => {
    const db = new DatabaseSync(join(dir, "sessions.sqlite"));
    db.exec(`VACUUM INTO '${to.replaceAll("'", "''")}'`);
    db.close();
  };
  try {
    const far = computer(), copy = join(folder, "far.sqlite"), brought = join(folder, "far.key");
    collect([run("a0123456789fedcba")]);
    copyFileSync(join(far, "own.key"), brought);
    copyOf(far, copy);

    // Another computer. A copy without its key is named, one with half a key adds nothing, and one with its key counts.
    const here = computer(), key = join(here, "own.key");
    collect([run("a1123456789fedcba")]);
    renameSync(brought, brought + ".kept");
    const left = collectBy(copy);
    assert.equal(left.status, 0, left.stderr);
    assert.ok(left.stdout.split("\n").some(line => line.startsWith("No key lies beside " + copy)), left.stdout);
    writeFileSync(brought, readFileSync(brought + ".kept").subarray(0, 31));
    assert.throws(() => merge(copy), /31 bytes/);
    assert.deepEqual(readdirSync(here).filter(name => name.endsWith(".key")), ["own.key"]);
    renameSync(brought + ".kept", brought);
    assert.doesNotMatch(collectBy(copy).stdout, /No key/);
    assert.equal(checked(), 2);

    // The key is gone, or empty. Nothing is recorded under another one, the agent works on, and a person is told.
    const good = readFileSync(key), later = run("a2123456789fedcba");
    for (const [damage, reason] of [[() => rmSync(key), /own\.key is missing/], [() => writeFileSync(key, ""), /own\.key has 0 bytes/]] as const) {
      damage();
      assert.throws(() => collect([later]), reason);
      assert.equal(existsSync(key) ? readFileSync(key).length : 0, 0);
      const hook = spawnSync(process.execPath, [join(import.meta.dirname, "run.mjs"), "--hook", "claude"], {encoding: "utf8",
        input: JSON.stringify({hook_event_name: "Stop", session_id: "s", cwd: repo, prompt_id: "p", transcript_path: later})});
      assert.deepEqual([hook.status, hook.stdout], [0, "{}\n"]);
      const command = collectBy(folder);
      assert.equal(command.status, 1);
      assert.match(command.stderr, reason);
      assert.match(command.stderr, /Recording has stopped\..*rename/);
      const server = serve(repo, 0);
      try {
        await once(server, "listening");
        const answer = await fetch(`http://127.0.0.1:${(server.address() as {port: number}).port}/api/sessions`);
        assert.equal(answer.status, 503);
        assert.match((await answer.json() as {error: string}).error, reason);
      } finally { server.close(); server.closeAllConnections(); }
    }
    writeFileSync(key, good);
    assert.equal(checked(), 2);
    // The step that the message names.
    rmSync(key);
    renameSync(here, here + "-old");
    collect([later]);
    assert.equal(checked(), 1);

    // A store of an older version holds plain words and never had a key. It gets one, and a copy of it needs none.
    const older = computer();
    collect([]);
    rmSync(join(older, "own.key"), {force: true});
    const plain = new DatabaseSync(join(older, "sessions.sqlite"));
    plain.exec("PRAGMA user_version=0; INSERT INTO runs VALUES ('a','s','helper','/w','low',NULL,1000,2000); INSERT INTO calls VALUES ('c','a','r','Grep','search',1000,1,1,0); INSERT INTO trails VALUES ('c',0,'name','closeTurn'),('c',1,'path','src/a.ts')");
    plain.close();
    copyOf(older, join(folder, "older.sqlite"));
    collect([later]);
    assert.equal(readFileSync(join(older, "own.key")).length, 32);
    assert.equal(checked(), 1);
    // So does a database that a stopped process left without tables.
    writeFileSync(join(computer(), "sessions.sqlite"), "");
    collect([later]);
    assert.equal(checked(), 1);
    assert.doesNotMatch(collectBy(join(folder, "older.sqlite")).stdout, /No key/);
  } finally { process.env.TRACE_CACHE_DIR = before; }
});

test("the local page answers only itself, and the store refuses a folder that others can read or that leads elsewhere", async () => {
  const {repo, put} = setup();
  put("a.ts", "export const a = 1");
  const server = serve(repo, 0);
  try {
    await once(server, "listening");
    const {address, port} = server.address() as {address: string; port: number}, host = "127.0.0.1:" + port;
    assert.equal(address, "127.0.0.1");
    const ask = async (headers: object, method = "GET") => {
      const sent = request({host: "127.0.0.1", port, path: "/api/runs", method, headers: {host, ...headers}}).end();
      const [answer] = await once(sent, "response");
      answer.resume();
      return answer;
    };
    const own = await ask({origin: "http://" + host, "sec-fetch-site": "same-origin"});
    assert.equal(own.statusCode, 200);
    assert.match(own.headers["content-security-policy"], /default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/);
    assert.deepEqual([own.headers["cache-control"], own.headers["cross-origin-resource-policy"], own.headers["x-content-type-options"]], ["no-store", "same-origin", "nosniff"]);
    // A name that another site points at this computer, a page of another site, and a request that only a form would send.
    assert.equal((await ask({host: "evil.example:" + port})).statusCode, 403);
    assert.equal((await ask({origin: "http://evil.example"})).statusCode, 403);
    assert.equal((await ask({"sec-fetch-site": "cross-site"})).statusCode, 403);
    assert.equal((await ask({}, "POST")).statusCode, 405);
  } finally { server.close(); server.closeAllConnections(); }

  const dir = directory("private folder"), mode = (path: string) => lstatSync(path).mode & 0o777;
  assert.equal(mode(dir), 0o700);
  trace(repo, {file: "a.ts"});
  for (const name of readdirSync(directory(repo)).filter(f => f.endsWith(".bin"))) assert.equal(mode(join(directory(repo), name)), 0o600);
  chmodSync(dir, 0o750);
  assert.throws(() => directory("private folder"), /private cache/);
  const link = join(base, "trace-" + digest("a link"));
  symlinkSync(directory(repo), link);
  assert.throws(() => directory("a link"), /private cache/);
});

test("a store that an older version began or wrote to keeps one row for each request, and a clean copy has no plain folder", () => {
  const before = process.env.TRACE_CACHE_DIR, folder = mkdtempSync(join(base, "older-")), file = join(folder, "agent-CanaryAgent.jsonl");
  const store = (sql: string) => { const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite")); try { return db.prepare(sql).all().map(row => Object.values(row!)); } finally { db.close(); } };
  const computer = (name: string) => { process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, name)); return directory("sessions"); };
  const line = (key: string, s: number) => JSON.stringify({type: "assistant", requestId: key, sessionId: "CanarySession", promptId: "CanaryPrompt", cwd: "/gone/CanaryProject", timestamp: new Date(1.7985e12 + s * 1000).toISOString(),
    message: {model: "claude-opus-5-6", content: [{type: "tool_use", id: "Call" + key, name: "Read", input: {file_path: "/gone/CanaryProject/a.ts"}}], usage: {input_tokens: 1, output_tokens: 1}}}) + "\n";
  // What the version before the digests left: the ids and folders as they came, and no mark.
  const older = `INSERT INTO runs VALUES ('CanaryAgent','CanarySession','helper','/gone/CanaryProject',NULL,NULL,1,2);
    INSERT INTO requests VALUES ('CanaryOne','CanaryAgent','CanaryPrompt',1,'claude-opus-5-6',1,0,0,1); INSERT INTO calls VALUES ('CallCanaryOne','CanaryAgent','CanaryOne','Read','read',1,NULL,NULL,NULL)`;
  try {
    computer("older-store-");
    writeFileSync(file, "");
    collect([file]);
    const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"));
    db.exec(older);
    const copy = join(folder, "mixed.sqlite");
    db.exec(`VACUUM INTO '${copy}'`);
    db.close();
    writeFileSync(file, line("CanaryOne", 0) + line("CanaryTwo", 9));
    collect([file]); collect([file]);
    assert.deepEqual(store("SELECT (SELECT count(*) FROM runs), (SELECT count(*) FROM requests), (SELECT count(*) FROM calls)"), [[1, 2, 2]]);
    assert.deepEqual(store("SELECT count(*) FROM runs WHERE project LIKE '%Canary%'"), [[0]]);

    // The older version read a run before its first request, so it left no request without a mark.
    computer("early-store-");
    collect([]);
    const early = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"));
    early.exec("INSERT INTO runs VALUES ('CanaryAgent','CanarySession','helper','/gone/CanaryProject',NULL,NULL,1,1)");
    early.close();
    collect([file]);
    assert.deepEqual(store("SELECT count(*) FROM runs WHERE project LIKE '%Canary%'"), [[0]]);

    computer("clean-store-");
    merge(copy); merge(copy);
    assert.deepEqual(store("SELECT (SELECT count(*) FROM runs), (SELECT count(*) FROM requests), (SELECT count(*) FROM calls)"), [[1, 1, 1]]);
    assert.doesNotMatch(JSON.stringify(["runs", "requests", "calls", "trails"].map(table => store("SELECT * FROM " + table))), /Canary/);

    // Only an id tells that a key was here: no search, no tool and a known folder.
    const own = computer("bare-store-"), bare = (key: string, s: number) => JSON.stringify({...JSON.parse(line(key, s)), sessionId: "00000001-0000-4000-8000-000000000000", cwd: "/", message: {model: "claude-opus-5-6", content: [], usage: {input_tokens: 1, output_tokens: 1}}}) + "\n";
    const plain = join(folder, "agent-a0000000000000001.jsonl");
    writeFileSync(plain, bare("CanaryOne", 0)); collect([plain]);
    rmSync(join(own, "own.key"));
    appendFileSync(plain, bare("CanaryTwo", 9));
    assert.throws(() => collect([plain]), /own\.key is missing/);
    assert.equal(existsSync(join(own, "own.key")), false);
  } finally { if (before === undefined) delete process.env.TRACE_CACHE_DIR; else process.env.TRACE_CACHE_DIR = before; }
});

test("sessions: the database of another computer is added once, and a damaged copy changes nothing", () => {
  const here = join(directory("sessions"), "sessions.sqlite"), before = sessions({limit: 9999}).total;
  const there = join(base, "there.sqlite"), other = new DatabaseSync(there);
  const empty = join(base, "empty.sqlite"), none = new DatabaseSync(empty);
  for (const {sql} of new DatabaseSync(here).prepare("SELECT sql FROM sqlite_master WHERE type='table'").all() as {sql: string}[]) { other.exec(sql); none.exec(sql); }
  none.close();
  assert.throws(() => merge(empty), /no run/);
  // A copy of this version says so, and its folders are taken as they are.
  other.exec(`PRAGMA user_version=1; INSERT INTO runs VALUES ('far','far','helper','/far/builder-1','medium',NULL,1000,2000);
    INSERT INTO requests VALUES ('q1','far',NULL,1000,'m',1,2,3,4); INSERT INTO calls VALUES ('c1','far','q1','Bash','search',1000,NULL,NULL,NULL);
    INSERT INTO marks VALUES ('q1','',0,0)`);
  merge(there);
  other.exec("INSERT INTO requests VALUES ('q2','far',NULL,1500,'m',1,1,1,1); INSERT INTO marks VALUES ('q2','',0,0); UPDATE calls SET ms=5,chars=70,failed=0; UPDATE runs SET ended=3000");
  merge(there);
  assert.deepEqual(merge(there), {runs: 1, added: 0, unread: false});
  const after = sessions({limit: 9999}), far = after.runs.find(r => r.project === "/far/builder-1")!;
  assert.deepEqual([after.total.runs - before.runs, after.total.requests - before.requests, after.total.input - before.input], [1, 2, 9]);
  assert.deepEqual([far.ended, far.calls], [3000, 1]);
  assert.deepEqual([sessions({under: "/far"}).total.runs, sessions({under: "/fa"}).total.runs], [1, 0]);
  other.close();
  const bytes = readFileSync(there), torn = join(base, "torn.sqlite");
  writeFileSync(torn, bytes.subarray(0, bytes.length / 2));
  assert.throws(() => merge(torn));
  // A page at the end that was written over. The file still opens, and its first tables can be read.
  const worn = Buffer.from(bytes), page = worn.readUInt16BE(16);
  worn.fill(0xff, bytes.length - page, bytes.length - page + 8);
  writeFileSync(torn, worn);
  assert.throws(() => merge(torn), /damaged/);
  assert.throws(() => merge(join(base, "absent.sqlite")));
  assert.deepEqual(sessions({limit: 9999}).total, after.total);
});

test("the territory: a file that comes or goes moves no other file, and stands in its own package", () => {
  const files = ["a", "b", "c"].flatMap(group => Array.from({length: 40}, (_, n) => ({path: `${group}/f${String(n).padStart(2, "0")}.ts`, group})));
  const first = settle(files, []), rest = files.filter(f => f.path !== "b/f10.ts");
  const next = settle([...rest, {path: "b/f20x.ts", group: "b"}], first), at = next.indexOf("b/f20x.ts");
  assert.deepEqual(rest.filter(f => next.indexOf(f.path) !== first.indexOf(f.path)), []);
  assert.ok(at > next.indexOf("b/f00.ts") && at < next.indexOf("c/f00.ts"));
  assert.deepEqual([...next].filter(Boolean).sort(), [...rest.map(f => f.path), "b/f20x.ts"].sort());
  const grown = settle([...files, ...Array.from({length: 30}, (_, n) => ({path: `ab/g${n}.ts`, group: "ab"}))], first);
  assert.deepEqual(files.filter(f => grown.indexOf(f.path) !== first.indexOf(f.path)), [], "a new package moves nobody");
  assert.equal(new Set(grown.filter(Boolean)).size, 150);
});

test("a structural batch omits file details, preserves misses and duplicates, and never needs a session database", () => {
  const {repo, git, put} = setup();
  put("core.ts", 'import "./one"; import "./two"; export const hiddenName = "hiddenText"');
  put("one.ts", "export const a = 1");
  put("two.ts", "export const b = 2");
  for (const name of ["a.ts","b.ts","a.test.ts","b.test.ts"]) put(name, 'import "./core"');
  put("line\nbreak.ts", "export const n = 3");
  put("\nleading.ts", "export const n = 4");
  const paths = ["./core.ts", "missing.ts", "core.ts"];
  process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "isolated-"));
  try {
    writeFileSync(join(directory("sessions"), "sessions.sqlite"), "unreadable database");
    const first = mapBatch(repo, paths, 1);
    const expected = {path:"core.ts", changes:0, recent:0, heat:0, uses:["one.ts"], usedBy:["a.ts"], tests:["a.test.ts"],
      omitted:{uses:1, usedBy:1, tests:1}};
    assert.equal(first.revision, "");
    assert.deepEqual(first.entries, [expected, null, expected]);
    assert.throws(() => dashboardBatch(repo, paths, 0), /database/);
    git("add", ".");
    git("commit", "-qm", "first");
    git("commit", "--allow-empty", "-qm", "second");
    git("config", "log.showRoot", "false");
    const next = mapBatch(repo, ["core.ts","line\nbreak.ts","\nleading.ts"]);
    assert.equal(next.snapshot, first.snapshot);
    assert.ok(next.revision);
    for (const row of next.entries) assert.deepEqual([row?.changes, row?.recent, row?.heat], [1,1,0.5 ** (1/60)]);
    put("a.ts", "export const other = true");
    const edited = mapBatch(repo, ["core.ts"]);
    assert.notEqual(edited.snapshot, next.snapshot);
    assert.deepEqual(edited.entries[0]?.usedBy, ["b.ts"]);
    assert.deepEqual(next.entries[0]?.usedBy, ["a.ts","b.ts"]);
    for (const bad of [[], ["../other.ts"], ["/outside.ts"], Array(101).fill("core.ts")]) assert.throws(() => mapBatch(repo, bad));
    for (const bad of [0, 1.5, 101]) assert.throws(() => mapBatch(repo, paths, bad));
  } finally { process.env.TRACE_CACHE_DIR = base; }
});

test("invalid check paths leave standard input unread and never open the repository", async () => {
  const {firstCheck} = await import("./index.ts");
  const {repo, put} = setup();
  const cache = mkdtempSync(join(base, "reject-"));
  put("input.txt", "unread");
  const fd = openSync(join(repo,"input.txt"), "r");
  try {
    for (const args of [["../outside.ts"], ["src/."], ["--known",".","input.ts"], ["--known","foo/","input.ts"]]) {
      const result = spawnSync(process.execPath, [join(import.meta.dirname,"run.mjs"),repo,"--check","--hint","stdin",...args], {
        stdio:[fd,"pipe","pipe"], encoding:"utf8", timeout:5000, env:{...process.env, TRACE_CACHE_DIR:cache, PATH:cache},
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /repository-relative/);
      assert.equal(result.stdout, "");
    }
    assert.equal(readFileSync(fd,"utf8"), "unread");
  } finally { closeSync(fd); }
  assert.deepEqual(readdirSync(cache), []);
  assert.throws(() => firstCheck(join(repo,"missing"),"."), /repository-relative/);
  assert.throws(() => firstCheck(join(repo,"missing"),"input.ts",{known:["foo/"]}), /repository-relative/);
});

test("one check keeps selector order unless the caller supplies a hint and records no task or run", async () => {
  const {firstCheck, propagation} = await import("./index.ts");
  const {repo, git, put} = setup();
  const cache = mkdtempSync(join(base, "check-"));
  const run = (args: string[], input = "", root = repo, path = process.env.PATH) =>
    spawnSync(process.execPath, [join(import.meta.dirname, "run.mjs"), root, ...args], {
      input, encoding:"utf8", timeout:5000, env:{...process.env, TRACE_CACHE_DIR:cache, PATH:path},
    });
  const source = "src/refund.ts";
  for (const args of [["--check"], ["--check",source,"two.ts"], ["--hint","source",source], ["--known","a.ts",source],
      ["--check","--file",source,source], ["--check","--source-only",source], ["--check","--limit","2",source],
      ["--check","--hint","bad",source], ["--check","--hint","stdin","--hint","source",source],
      ["--check","--hint","stdin",source], ["--check","../outside.ts"], ["--check","--known","/outside.ts",source],
      ["--check","--known",".",source], ["--check","--known","foo/",source]]) {
    const bad = run(args, "", repo, cache);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /node trace\/run\.mjs|repository-relative|standard input/);
  }
  assert.match(run(["--check",source],"","--hook",cache).stderr, /cannot be combined with --hook/);
  assert.match(run(["--check","--hint","stdin",source],"x".repeat(8193),repo,cache).stderr, /8192/);
  assert.deepEqual(readdirSync(cache), []);
  put(source, "export const amount = 10");
  for (const name of ["account","receipt","refund"]) put(name+".test.ts", 'import "./src/refund"');
  git("add", ".");
  git("commit", "-qm", "initial");
  const view = propagation(repo);
  assert.equal(firstCheck(repo, source, {}, p => p !== source).reason, "source-unavailable");
  assert.equal(firstCheck(repo, source, {task:"refund"}, p => p !== "refund.test.ts").checks[0]?.path, "account.test.ts");
  const check = (args: string[], path = source, input = "") => {
    const result = run(["--check", ...args, "--", path], input);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(check([]), {revision:view.revision, snapshot:view.snapshot, ...view.decide({changed:[source],limit:1})});
  assert.equal(check(["--hint","source"]).checks[0].path, "refund.test.ts");
  const hint = "receipt preparedfortesting";
  const result = check(["--hint","stdin"], source, hint);
  assert.equal(result.checks[0].path, "receipt.test.ts");
  assert.ok(!JSON.stringify(result).includes("preparedfortesting"));
  const known = ["--known","refund.test.ts","--known","account.test.ts"];
  assert.equal(check(["--hint","source", ...known]).checks[0].path, "receipt.test.ts");
  assert.deepEqual(check(["--known","./account.test.ts"], "./src//refund.ts"), check(["--known","account.test.ts"]));
  assert.equal(check([...known,"--known","receipt.test.ts"]).reason, "already-known");
  assert.equal(check([], "missing.ts").reason, "source-unavailable");
  const dir = join(cache, readdirSync(cache)[0]!);
  assert.equal(readIndex(dir).history, undefined);
  for (const name of readdirSync(dir)) {
    assert.ok(name.endsWith(".bin"));
    assert.ok(!readFileSync(join(dir, name)).includes("preparedfortesting"));
  }
  put("refund.test.ts", "export {}");
  const edited = check(["--hint","source"]);
  assert.notEqual(edited.snapshot, view.snapshot);
  assert.equal(edited.checks[0].path, "account.test.ts");
});

test("the map batch CLI preserves path order and rejects mixed operations before it opens a repository", () => {
  const {repo, put} = setup();
  const cache = mkdtempSync(join(base, "batch-"));
  const run = (args: string[], path = process.env.PATH, root = repo) => spawnSync(process.execPath, [join(import.meta.dirname, "run.mjs"), root, ...args], {
    input: "{}", encoding: "utf8", timeout: 5000, env: {...process.env, TRACE_CACHE_DIR: cache, PATH: path},
  });
  // Use an empty PATH so rejected calls cannot launch Git or a model.
  const reject = (args: string[], reason: RegExp) => {
    const bad = run(["--map-batch", ...args], cache);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, reason);
  };
  for (const flags of [["--source-only"], ["--collect"], ["--pair","1","--input","3","--baseline","5"],
    ["--dashboard"], ["--file","a.ts"], ["--context"]]) reject([...flags, "a.ts"], /node trace\/run\.mjs/);
  reject([], /1 to 100/);
  reject(Array(101).fill("a.ts"), /1 to 100/);
  reject(["--limit","101","a.ts"], /1 to 100/);
  reject(["../outside.ts"], /repository-relative/);
  const mixed = run(["--map-batch", repo, "a.ts"], cache, "--hook");
  assert.equal(mixed.status, 1);
  assert.equal(mixed.stdout, "");
  assert.match(mixed.stderr, /--map-batch cannot be combined with --hook/);
  assert.deepEqual(readdirSync(cache), []);
  put("a file.ts", 'import "./b"; import "./c";');
  put("b.ts", "export const b = 1");
  put("c.ts", "export const c = 1");
  put("-dash.ts", "export const d = 1");
  const paths = ["./a file.ts","missing.ts","a file.ts","-dash.ts"];
  const result = run(["--map-batch", "--limit", "1", "--json", "--", ...paths]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), mapBatch(repo, paths, 1));
  assert.equal(readdirSync(cache).length, 1);
  const repeated = Array<string>(100).fill("a file.ts");
  const full = run(["--map-batch", ...repeated]);
  assert.equal(full.status, 0, full.stderr);
  assert.deepEqual(JSON.parse(full.stdout), mapBatch(repo, repeated));
  const legacy = run(["--file", "b.ts", "--json"]);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(JSON.parse(legacy.stdout).files[0].path, "b.ts");
});

test("a dashboard batch reconstructs the atlas, file details, stable cells and local activity in file order", t => {
  const {repo, git, put} = setup();
  assert.equal(initialAtlas(repo, "").initial, null);
  put("src/core.ts", "export const item = 1");
  put("src/view.ts", 'import "./core"');
  git("add", ".");
  git("commit", "-qm", "first");
  process.env.TRACE_CACHE_DIR = mkdtempSync(join(base, "dashboard-"));
  try {
    sessions();
    const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"));
    try {
      db.exec("INSERT INTO calls VALUES ('item','sample','','Read','read',10,1,32,0); INSERT INTO trails VALUES ('item',0,'path','src/core.ts')");
    } finally { db.close(); }
    const paths = ["src/view.ts","absent.ts","src/core.ts","src/core.ts"];
    for (const path of ["src/core.ts","src/view.ts"]) utimesSync(join(repo, path), 1e9, 1e9);
    atlas(repo);
    const map = atlas(repo), names = map.files.map(f => f.path);
    const first = initialAtlas(repo, "src/view.ts");
    assert.deepEqual({...first.map, scanMs:0}, {...map, scanMs:0});
    assert.deepEqual(first.initial, fileEntry(repo, "src/view.ts"));
    assert.deepEqual(initialAtlas(repo, "../absent.ts").initial, fileEntry(repo, "src/core.ts"));
    const batch = dashboardBatch(repo, paths, 0);
    assert.deepEqual({...batch.map, scanMs:0}, {...map, scanMs:0});
    assert.deepEqual(batch.entries, paths.map(path => fileEntry(repo, path) ?? null));
    assert.notEqual(batch.entries[2]!.usedBy, batch.entries[3]!.usedBy);
    assert.notEqual(batch.entries[2]!.usedBy[0], batch.entries[3]!.usedBy[0]);
    assert.deepEqual(batch.cells.map(i => i === null ? null : names[i]), cells(directory(repo), map.files));
    assert.deepEqual(batch.heat, ground(repo, names, 0).map(r => [r.changes,r.recent,r.heat,r.runs,r.read]));
    assert.deepEqual(batch.heat[0], [1,1,1,1,32]);
    assert.deepEqual(dashboardBatch(repo, paths, 11).heat[0], [1,1,1,0,0]);
    assert.throws(() => dashboardBatch(repo, paths, -1));

    t.mock.timers.enable({apis: ["Date"], now: Date.now()});
    const reader = dashboardMaps(repo);
    reader.open("src/view.ts");
    put("src/view.ts", "export const standalone = true");
    put("src/core.ts", "export const item = 2");
    git("commit", "-qam", "Remove the import");
    const state = () => {
      const {map, rows} = reader.territory(7);
      return [map.files[0]!.usedBy, rows.get("src/core.ts")!.changes];
    };
    t.mock.timers.tick(1999);
    assert.deepEqual(state(), [1, 1]);
    t.mock.timers.tick(1);
    assert.deepEqual(state(), [0, 2]);
  } finally { process.env.TRACE_CACHE_DIR = base; }
});

test("BM25 keeps document order and combines rare terms without carrying hits into the next term", () => {
  const docs = ["alpha beta", "beta beta", "alpha alpha", "gamma gamma"].map(countWords);
  assert.deepEqual(match(new Set(["alpha", "beta", "missing"]), docs), [1, 0.6875, 0.6875, 0]);
  assert.deepEqual(match(new Set(["gamma"]), docs), [0, 0, 0, 1]);
  assert.deepEqual(match(new Set(["missing"]), docs), [0, 0, 0, 0]);
});

test("propagation ranks direct neighbours and repeated pairs, filters before limiting, and freezes the snapshot", async () => {
  const { propagation } = await import("./index.ts");
  const { repo, git, put } = setup();
  put("order.ts", 'import "./price";');
  put("price.ts", "export const cost = 1;");
  put("client.ts", 'import "./order";');
  put("order.test.ts", 'import "./order";');
  put("archive.ts", "export const version = 1;");
  git("add", ".");
  git("commit", "-qm", "initial");
  put("price.ts", "export const order = 2;");
  put("order.ts", 'import "./price"; export const item = 2;');
  git("commit", "-qam", "adjust");
  const view = propagation(repo);
  const hits = view.rank("order.ts");
  assert.equal(view.rankTask("version")[0]?.path, "archive.ts");
  assert.deepEqual(view.rankTask(""), []);
  assert.deepEqual(view.rankTask("version", () => false), []);
  assert.deepEqual(view.rankRelated("order.ts"), [
    {path: "price.ts", shared: 2, linked: true, score: 2},
    {path: "client.ts", shared: 1, linked: true, score: 1.5},
    {path: "archive.ts", shared: 1, linked: false, score: 0.5},
  ]);
  assert.equal(view.rankRelated("order.ts", p => p === "client.ts")[0]?.score, 2);
  assert.deepEqual(view.rankRelated("order.test.ts"), []);
  assert.deepEqual(view.rankRelated("unknown.ts"), []);
  assert.equal(hits[0]?.path, "price.ts");
  assert.equal(hits[0]?.shared, 2);
  assert.equal(hits.find(h => h.path === "client.ts")?.linked, true);
  assert.equal(hits.find(h => h.path === "archive.ts")?.linked, false);
  assert.deepEqual(hits.map(h => h.path).sort(), ["archive.ts", "client.ts", "price.ts"]);
  assert.deepEqual(view.rank("unknown.ts"), []);
  assert.deepEqual(view.rank("order.test.ts"), []);
  assert.deepEqual(view.rank("order.ts", p => p === "client.ts").map(h => h.path), ["client.ts"]);
  put("client.ts", "export const x = 1;");
  assert.deepEqual(view.rank("order.ts"), hits);
  assert.equal(propagation(repo).rank("order.ts").find(h => h.path === "client.ts")?.linked, false);
});

test("test selection covers new changes first, respects task context and never repeats a known test", async () => {
  const { propagation } = await import("./index.ts");
  const {repo,put} = setup();
  put("src/order.ts", "export const order = 1;");
  put("src/tax.ts", "export const tax = 2;");
  put("src/cart.ts", "import './order';");
  put("src/basket.ts", "import './cart';");
  put("test/support.ts", "import '../src/order';");
  put("test/a.test.ts", "import '../src/order';");
  put("test/refund.test.ts", "import '../src/order';");
  put("test/both.test.ts", "import '../src/order'; import '../src/tax';");
  put("test/caller.test.ts", "import '../src/cart';");
  put("test/deep.test.ts", "import '../src/basket';");
  put("test/discount.test.ts", "export const discount = 1;");
  const view = propagation(repo);
  const changed = ["src/tax.ts","src/order.ts","src/order.ts"];
  const pick = view.decide({changed, task:"refund", limit:1});
  assert.deepEqual(pick, {action:"check", reason:"selected", plannedOnly:[], uncovered:[], checks:[
    {path:"test/both.test.ts", evidence:[{source:"src/order.ts"},{source:"src/tax.ts"}]},
  ]});
  const one = {changed:["src/order.ts"],task:"refund"};
  assert.equal(view.decide(one).checks[0]?.path,"test/refund.test.ts");
  assert.equal(view.decide({...one, task:"discount"}).checks[0]?.path,"test/a.test.ts");
  assert.deepEqual(view.decide({...one, task:"the and tests"}), view.decide({changed:one.changed}));
  const known = ["test/a.test.ts","test/refund.test.ts","test/both.test.ts"];
  const indirect = view.decide({...one,known});
  assert.deepEqual(indirect.checks,[{path:"test/caller.test.ts",evidence:[{source:"src/order.ts",via:"src/cart.ts"}]}]);
  assert.equal(view.decide({...one,known:[...known,"test/caller.test.ts"]}).reason,"already-known");
  assert.equal(view.decide({...one,known}, p=>p!=="src/cart.ts").action,"abstain");
  assert.deepEqual(view.decide({changed,known:["test/both.test.ts"],limit:1}).uncovered,["src/tax.ts"]);
  assert.equal(view.decide({changed}, p=>p!=="src/tax.ts").action,"abstain");
  assert.deepEqual(stats(repo),[]);
});

test("test selection is bounded, deterministic, snapshot-local and honest about missing evidence", async () => {
  const { propagation } = await import("./index.ts");
  const {repo,put} = setup();
  put("src.ts","export const n=1;");
  put("loop.ts","import './src'; import './loop';");
  const view = propagation(repo);
  const request = {changed:["src.ts"]};
  assert.equal(view.decide(request).reason,"no-linked-checks");
  for (const changed of [[],["../src.ts"],["src.ts","missing.ts"],["test/missing.test.ts"]]) {
    const decision = view.decide({changed});
    assert.equal(decision.action,"abstain");
    assert.deepEqual(decision.checks,[]);
  }
  for (const limit of [-1,0,1.5,NaN,11]) assert.throws(()=>view.decide({...request,limit}),RangeError);
  put("test/support.ts","import '../src';");
  put("test/read.test.ts","import './support';");
  put("test/indirect.test.ts","import './read.test';");
  const fallback = propagation(repo);
  assert.deepEqual(fallback.decide(request).checks,[{path:"test/read.test.ts",evidence:[{source:"src.ts",via:"test/support.ts"}]}]);
  assert.equal(fallback.decide(request, path=>path!=="test/support.ts").reason,"no-linked-checks");
  assert.equal(fallback.decide({...request,known:["test/read.test.ts"]}).reason,"already-known");
  put("src.test.ts","import './loop'; import './src';");
  assert.equal(view.decide(request).action,"abstain");
  const next = propagation(repo);
  assert.deepEqual(next.decide(request).checks,[{path:"src.test.ts",evidence:[{source:"src.ts"}]}]);
  assert.equal(next.decide({changed:["src.test.ts"]}).action,"abstain");
  assert.equal(next.decide(request, path=>!path.endsWith(".test.ts")).action,"abstain");
  assert.equal(next.decide({...request,known:["src.test.ts"]}).reason,"already-known");
  assert.throws(()=>next.decide({...request,known:["./src.test.ts"]}),TypeError);
});

test("type-only imports stay visible for navigation without displacing executable test links", async () => {
  const { propagation } = await import("./index.ts");
  const {repo,put} = setup();
  put("pay.ts","export type Amount = number;\nexport function refund(a:Amount){return a;}");
  put("a.test.ts","import type {Amount} from './pay';");
  put("b.test.ts","import {type Amount} from './pay';");
  put("adapter.ts","export type {Amount} from './pay';");
  put("c.test.ts","import './adapter';");
  put("z.test.ts","import {type Amount, refund} from './pay'; refund(1);");
  const query = {changed:["pay.ts"],task:"refund calculation"};
  const view = propagation(repo);
  assert.equal(view.decide(query).checks[0]?.path,"z.test.ts");
  assert.equal(view.decide({...query,known:["z.test.ts"]}).action,"abstain");
  assert.ok(trace(repo,{file:"pay.ts"}).tests.some(test=>test.path==="a.test.ts"));
  put("a.test.ts","import type {Amount} from './pay'; import './pay';");
  assert.equal(propagation(repo).decide(query).checks[0]?.path,"a.test.ts");
});

test("a planned source absent from the edit list gets the first check without being called an edit", async () => {
  const { propagation } = await import("./index.ts");
  const {repo,put} = setup();
  put("price.ts","export const price=1;");
  put("billing.ts","export const bill=1;");
  put("a.test.ts","import './price';");
  put("z.test.ts","import './billing';");
  const view = propagation(repo);
  const request = {changed:["price.ts"],planned:["price.ts","billing.ts","billing.ts"],limit:1};
  const result = view.decide(request);
  assert.deepEqual(result.plannedOnly,["billing.ts"]);
  assert.deepEqual(result.checks.map(c=>c.path),["z.test.ts"]);
  assert.deepEqual(result.uncovered,["price.ts"]);
  assert.equal(result.reason,"partial");
  assert.deepEqual(view.decide({...request,limit:2}).checks.map(c=>c.path),["z.test.ts","a.test.ts"]);
  assert.deepEqual(view.decide({...request,known:["z.test.ts"]}).uncovered,["billing.ts"]);
  assert.equal(view.decide(request, p=>p!=="billing.ts").action,"abstain");
  assert.equal(view.decide({...request,planned:["missing.ts"]}).action,"abstain");
});

test("sessions count each tool phase even without a request link and never infer a link from time", () => {
  const db = new DatabaseSync(join(directory("sessions"), "sessions.sqlite"));
  try {
    sessions();
    db.exec(`INSERT INTO runs VALUES
      ('mixed','mixed','helper','/phases/a',NULL,NULL,1,3000),
      ('tools','tools','helper','/phases/b',NULL,NULL,1,2000),
      ('answer','answer','conversation','/phases/c',NULL,NULL,1,4000),
      ('idle','idle','helper','/phases/d',NULL,NULL,1,5000);
    INSERT INTO requests VALUES
      ('req-a','mixed',NULL,1,'m',1,2,3,4), ('req-b','mixed',NULL,3,'m',9,0,0,1),
      ('req-c','answer',NULL,2,'m',1,0,0,1);
    INSERT INTO calls VALUES
      ('op-a','mixed','req-a','Read','read',2,10,300,0),
      ('op-b','mixed','req-a','Bash','check',2,20,70,1),
      ('op-c','mixed','','Bash','check',3,5,NULL,NULL),
      ('op-d','tools','req-c','Read','read',2,NULL,50,0)`);
    const {total, runs, phases} = sessions({under: "/phases"});
    assert.deepEqual(phases.map(p => [p.phase, p.calls, p.requests, p.input]).sort(), [
      ["answer", 0, 1, 1], ["check", 2, 0, 0], ["read", 2, 1, 6], ["unattributed", 0, 1, 9],
    ]);
    assert.deepEqual([total.runs, total.requests, total.calls, total.input], [3, 3, 4, 16]);
    const work = phases.find(p => p.phase === "check")!;
    assert.deepEqual([work.failed, work.outcomes, work.ms, work.timed, work.chars, work.measured], [1, 1, 25, 2, 70, 1]);
    assert.equal(phases.find(p => p.phase === "read")?.timed, 1);
    const empty = sessions({under: "/phases/d"});
    assert.deepEqual([empty.total.runs, empty.total.requests, empty.total.calls, empty.total.input, empty.phases.length], [0, 0, 0, 0, 0]);
    assert.deepEqual(runs.map(r => [r.id, r.requests, r.calls]).sort(), [["answer", 1, 0], ["mixed", 2, 3], ["tools", 0, 1]]);
    // op-d names a request of another run, so its answer has no known place in a context. It shows, counted once.
    assert.deepEqual(loads({under: "/phases"}).filter(l => /output/.test(l.cause)).map(l => [l.cause, l.tokens]),
      [["output of read", 125], ["output of check", 29], ["tool output without a linked request, counted once", 21]]);
    const only = sessions({kind: "helper", under: "/phases/b"});
    assert.deepEqual([only.total.runs, only.total.requests, only.total.calls, only.runs[0]?.first], [1, 0, 1, null]);
    assert.equal(sessions({under: "/phases", limit: 1, since: 2500}).total.calls, 3);
  } finally { db.close(); }
});

test("a repeated prompt sees edits, new feedback and a replaced index without sharing returned symbols", () => {
  const {repo,put} = setup();
  put("foo.ts", "import './a'; import './b';\nexport function foo(){}");
  put("a.ts", "export const a = 1");
  const edit = (n: number) => {
    put("b.ts", "export const b = " + n);
    utimesSync(join(repo,"b.ts"),1,1);
  };
  edit(1);
  const turn = {session:"test",id:"start"};
  const prompt = {prompt:"foo"};
  const first = trace(repo,prompt,{source:"agent",turn});
  trace(repo,prompt);
  edit(2);
  assert.notEqual(trace(repo,prompt).hash,first.hash);
  assert.deepEqual(trace(repo,prompt).hints,["foo.ts","a.ts","b.ts"]);
  endTurn(repo,turn);
  assert.deepEqual(trace(repo,prompt).hints,["foo.ts","b.ts","a.ts"]);
  const map = trace(repo,{map:true});
  for (const file of map.files) file.symbols.length = 0;
  assert.equal(trace(repo,{symbol:"foo"}).files[0]?.path,"foo.ts");
  const dir = directory(repo), path = join(dir,readdirSync(dir).find(f => f.endsWith(".bin"))!);
  const memo: IndexMemo = {};
  const one = readIndex(dir,memo), two = readIndex(dir,memo);
  assert.notEqual(one,two);
  assert.equal(one.entries,two.entries);
  assert.notEqual(one.entries,readIndex(dir).entries);
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
  writeFileSync(path,bytes);
  assert.equal(readIndex(dir,memo).entries.size,0);
  assert.equal(memo.last,undefined);
  assert.equal(trace(repo,prompt).metrics.indexed,3);
});
