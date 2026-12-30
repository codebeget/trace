// The adapter for Claude Code. One hook command serves every event; `hooks/hooks.json` lists them.
//
// What the harness gives, as its hooks showed on Claude Code 2.1.355:
//   UserPromptSubmit      the prompt and its `prompt_id`. Context that is returned reaches the model with the prompt.
//   PreToolUse on Agent   the task of a subagent before it starts. Only here can a hook read that task.
//   SubagentStart         the subagent's id and type, and no task. Context that is returned reaches the subagent.
//                         In the default mode it follows its PreToolUse within about 30 ms. In auto mode, where each
//                         call is reviewed first, two calls of one message were seen before either start.
//   SubagentStop          the path of the subagent's transcript. No hook reports token use, so it is read from there.
//   Stop, Interrupt       the end of a turn of the main conversation.
// A hook must never break the session that it serves: on any error it prints `{}` and exits with 0.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { collect, lines } from "./sessions.ts";
import { closeTurn, holdsCheckouts, top, trace, type TurnId, type Usage } from "./index.ts";
import { digest, directory } from "./store.ts";

// Subagents that read the web or settings. A list of source files tells them nothing.
const NO_CODE = /^(?:claude-code-guide|web-fetch|statusline-setup)$/;

// Said once to each agent. In 20 paired tasks on Opus 5.6 it lowered cost by 24% (18% to 31%), and the share of
// the code found was the same, give or take nine points. There it stood in the system prompt, not in this hook, and the
// tasks only located code. A change that is built and checked is not tested yet. ENGINEERING.md has the limits.
const READING = "How to read here: each answer of a tool is paid for again by every later request. So put all looks that do not depend on each other into one message, as parallel calls, and take only the lines that you need.";

type Event = {
  hook_event_name?: string; session_id?: string; cwd?: string; prompt?: string; prompt_id?: string;
  transcript_path?: string; agent_transcript_path?: string;
  tool_name?: string; tool_input?: {prompt?: unknown; subagent_type?: unknown}; agent_type?: unknown; agent_id?: unknown;
};

const LABEL = /\b(?:checkout|worktree|working (?:tree|directory|folder)|repository|repo|cwd)\b/i;

// An orchestrator names the checkout that its helper works in, which is often not its own folder. The first folder in
// the task that is the root of a Git working tree is that checkout. A brief is text from outside: it is read up to a
// fixed length, and only a few folders are asked about.
function workTree(task: string, cwd: string) {
  const paths = /"((?:~|\/)[^"\n]{1,400})"|'((?:~|\/)[^'\n]{1,400})'|`((?:~|\/)[^`\n]{1,400})`|(?:^|[\s(=:,])((?:~|\/)[\w@%+.\/-]{1,400})/g;
  const text = task.slice(0, 16384), named: {path: string; labelled: boolean}[] = [];
  for (const found of text.matchAll(paths)) {
    // "Never touch ~/other" names a folder to stay out of. A line that labels the checkout says where to work.
    const line = text.slice(text.lastIndexOf("\n", found.index) + 1, found.index);
    if (/\b(?:never|not|don['’]t|without|except|avoid)\b/i.test(line)) continue;
    named.push({path: (found[1] ?? found[2] ?? found[3] ?? found[4])!, labelled: LABEL.test(line)});
  }
  // After a label the rest of the line can be the path itself, spaces and all.
  for (const [, rest] of text.matchAll(/^[^\n:]{0,40}\b(?:checkout|worktree|working (?:tree|directory|folder)|repository|repo|cwd)\b[^\n:]{0,20}:[ \t]*((?:~|\/)[^\n]{1,400})$/gim)) {
    named.unshift({path: rest!.trim(), labelled: true});
  }
  let asked = 0;
  for (let {path} of [...named.filter(n => n.labelled), ...named.filter(n => !n.labelled)]) {
    let end = path.length;
    while (end > 1 && (path[end - 1] === "." || path[end - 1] === "/")) end--;
    path = path.slice(0, end);
    if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
    else if (path.startsWith("~")) continue;
    try {
      if (!statSync(path).isDirectory()) continue;
      if (++asked > 8) break;
      if (top(path) === realpathSync.native(path)) return path;
    } catch { /* Not a folder, or not in a working tree. */ }
  }
  return cwd;
}

// A brief for a helper holds the task and much procedure: how to check, how to land, what to report. The words of the
// procedure name scripts in every repository. Where the brief labels its task, only that part is ranked.
function taskOf(brief: string) {
  const start = /^[ \t>*#-]*(?:TASK|Task|GOAL|Goal)\b[^\n:]{0,20}:/m.exec(brief);
  if (!start) return brief;
  const rest = brief.slice(start.index);
  const labels = [...rest.matchAll(/^[ \t>*#-]*([A-Z][A-Za-z ,']{1,28}):/gm)].filter(m => !/^(?:TASK|Task|GOAL|Goal)\b/.test(m[1]!));
  const part = rest.slice(0, labels[0]?.index ?? rest.length).trim();
  return part.length > 40 ? part : brief;
}

// What a session keeps between two hooks, in a private folder of its own and never in the run history:
//   hint-*  a hint from the moment its task is known to the start of the subagent, a few milliseconds later.
//           Rewriting the task instead would make a permission check review the call a second time.
//   turn-*  where a turn began, because the folder that a brief names, or the session's own folder, can be another
//           one when the turn ends.
//   seen-*  that a subagent has started once. One that is resumed starts again without a task, and gets no hint.
// The folders of all sessions stand in one place, so that an old one can be found and removed.
const sessions = () => directory("claude-code");
function session(id: string) {
  const dir = join(sessions(), digest(id).slice(0, 32));
  mkdirSync(dir, {recursive: true, mode: 0o700});
  return dir;
}
const HINT_WAITS_MS = 1500, TURN_KEPT_MS = 2 * 24 * 3600 * 1000;

// Hints that nobody took hold paths, and a session that ended leaves its folder. Both go at the next prompt or stop.
function sweep(own: string) {
  const now = Date.now(), old = (file: string, ms: number) => { try { return !(now - statSync(file).mtimeMs < ms); } catch { return false; } };
  try {
    for (const name of readdirSync(own)) if (name.startsWith("hint-") && old(join(own, name), HINT_WAITS_MS)) rmSync(join(own, name), {force: true});
    for (const name of readdirSync(sessions())) {
      const dir = join(sessions(), name);
      if (dir !== own && old(dir, TURN_KEPT_MS) && readdirSync(dir).every(file => old(join(dir, file), TURN_KEPT_MS))) rmSync(dir, {recursive: true, force: true});
    }
  } catch { /* Another hook is sweeping. */ }
}

// One file for each task, so a call that was refused and made again leaves one hint. A task without a hint leaves an
// empty one, which says that a subagent is about to start.
function hold(dir: string, type: string, task: string, context: string) {
  writeFileSync(join(dir, "hint-" + digest(task).slice(0, 32) + ".json"), JSON.stringify({type: type && digest(type), context}), {mode: 0o600});
}

// A subagent starts about 30 ms after its task was seen, also when several start in one message, so exactly one hint
// waits for it. The harness gives a hook no id that joins the two events. When two hints wait, one of them is from a
// call that was refused, or the order is not the one that was observed: then nobody knows whose is whose, and the
// subagent gets none. A wrong hint costs more than a missing one.
function take(dir: string, type: string) {
  const now = Date.now(), fresh: {file: string; context: string}[] = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (!(now - statSync(file).mtimeMs < (name.startsWith("hint-") ? HINT_WAITS_MS : TURN_KEPT_MS))) { rmSync(file, {force: true}); continue; }
      if (!name.startsWith("hint-") || !name.endsWith(".json")) continue;
      const held = JSON.parse(readFileSync(file, "utf8"));
      // A call that names no type starts the default one.
      if ((!held.type || held.type === digest(type)) && typeof held.context === "string") fresh.push({file, context: held.context});
    } catch { /* Another hook took it. */ }
  }
  if (fresh.length !== 1) return;
  try {
    // Two subagents that start at the same moment cannot take the same hint.
    renameSync(fresh[0]!.file, fresh[0]!.file + ".taken");
    rmSync(fresh[0]!.file + ".taken", {force: true});
    return fresh[0]!.context;
  } catch { /* Another hook took it. */ }
}

type Began = {root: string; from?: number};
const turnFile = (dir: string, turn: TurnId) => join(dir, "turn-" + digest(turn.session + "\0" + turn.id).slice(0, 32) + ".json");
// A message that arrives in the middle of a turn submits the same prompt again. The turn began the first time.
function begin(dir: string, turn: TurnId, began: Began) {
  try { writeFileSync(turnFile(dir, turn), JSON.stringify(began), {mode: 0o600, flag: "wx"}); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
}
// The file stays until it is old: a subagent that is resumed stops a second time, and its later requests count too.
function began(dir: string, turn: TurnId, ends = false): Began | undefined {
  try {
    const kept = JSON.parse(readFileSync(turnFile(dir, turn), "utf8"));
    if (ends) rmSync(turnFile(dir, turn), {force: true});
    if (typeof kept.root === "string") return {root: kept.root, ...(Number.isSafeInteger(kept.from) ? {from: kept.from} : {})};
  } catch { /* A turn that began before the hooks were installed. */ }
}

// A subagent has no id before it starts, and its transcript does not carry the id of the call that started it. Its task
// is in both places, so the task names it. Each subagent is a session of its own: two that work in one tree at the same
// time overlap, and then no edit is credited to either.
const agentTurn = (id: string, task: string): TurnId => ({session: id + "\0" + digest(task), id: "agent"});

// The transcript holds several lines for one model request, each with the count so far. The last one is the request.
// Its format is internal to Claude Code, so every field is checked and a line that does not fit is passed over.
// With `promptId` only the requests of that prompt count. `from` is where the file ended when the prompt came.
function readTranscript(path: string, promptId?: string, from = 0) {
  const requests = new Map<string, Usage>();
  let task: string | undefined, current: unknown = from ? promptId : undefined;
  for (const line of lines(path, from)) {
    if (line.length > 16 << 20 || (!line.includes('"usage"') && !line.includes('"user"'))) continue;
    let row;
    try { row = JSON.parse(line.toString()); } catch { continue; }
    const message = row?.message;
    if (row?.type === "user") {
      if (row.promptId !== undefined) current = row.promptId;
      const text = typeof message?.content === "string" ? message.content
        : Array.isArray(message?.content) ? message.content.find((part: {type?: string}) => part?.type === "text")?.text : undefined;
      if (task === undefined && typeof text === "string") task = text;
      continue;
    }
    const id = row?.requestId ?? message?.id, usage = message?.usage;
    if (row?.type !== "assistant" || typeof id !== "string" || !usage || (promptId !== undefined && current !== promptId)) continue;
    const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
    const cached = count(usage.cache_read_input_tokens);
    // Claude counts fresh, written and reused input apart. Trace's input is all three.
    const input = count(usage.input_tokens) + count(usage.cache_creation_input_tokens) + cached;
    const output = Math.max(count(usage.output_tokens), requests.get(id)?.output_tokens ?? 0);
    requests.set(id, {input_tokens: input, output_tokens: output, cached_input_tokens: cached});
  }
  return {task, requests};
}

// The runs of a benchmark go through the same hooks. They are kept apart from the runs of real work.
const source = process.env.TRACE_BENCH ? "bench" : "claude";

function run(event: Event) {
  const {hook_event_name: name, session_id: id, cwd} = event;
  if (typeof id !== "string" || !id || typeof cwd !== "string") return;

  if (name === "UserPromptSubmit") {
    const {prompt, prompt_id: promptId} = event;
    // A slash command is one word after the slash. A prompt that begins with a path is a prompt.
    if (typeof prompt !== "string" || !prompt.trim() || /^\/[\w:-]+(?:\s|$)/.test(prompt)) return;
    const turn = typeof promptId === "string" && promptId ? {session: id, id: promptId} : undefined;
    sweep(session(id));
    // The harness also submits its own notices as prompts: a helper's report, a finished command. They ask nothing
    // about the code, and the turn still counts.
    const notice = /^\s*<[a-z][\w-]*[\s>]/.test(prompt);
    const {context} = notice || holdsCheckouts(cwd) ? {context: ""} : trace(cwd, {prompt: prompt.slice(0, 8192), limit: 6}, turn ? {source, turn} : {source: "library"});
    if (turn) {
      let from = 0;
      try { from = statSync(event.transcript_path ?? "").size; } catch { /* No transcript yet: read all of it at the end. */ }
      begin(session(id), turn, {root: top(cwd), from});
    }
    const said = join(session(id), "seen-main"), rule = notice || existsSync(said) ? "" : READING;
    if (rule) writeFileSync(said, "", {mode: 0o600});
    if (context || rule) return {hookSpecificOutput: {hookEventName: name, additionalContext: [rule, context].filter(Boolean).join("\n\n")}};
  }

  if (name === "PreToolUse" && (event.tool_name === "Agent" || event.tool_name === "Task")) {
    const {prompt, subagent_type: type} = event.tool_input ?? {};
    if (typeof prompt !== "string" || !prompt.trim() || (typeof type === "string" && NO_CODE.test(type))) return;
    const root = workTree(prompt, cwd), turn = agentTurn(id, prompt), dir = session(id);
    const {context} = holdsCheckouts(root) ? {context: ""} : trace(root, {prompt: taskOf(prompt).slice(0, 8192), mentions: prompt.slice(0, 16384), limit: 6}, {source, turn});
    begin(dir, turn, {root: top(root)});
    hold(dir, typeof type === "string" ? type : "", prompt, context);
  }

  if (name === "SubagentStart") {
    const dir = session(id), seen = join(dir, "seen-" + digest(String(event.agent_id ?? "")).slice(0, 32));
    if (typeof event.agent_id === "string" && existsSync(seen)) return;
    writeFileSync(seen, "", {mode: 0o600});
    const type = typeof event.agent_type === "string" ? event.agent_type : "", context = take(dir, type);
    if (!NO_CODE.test(type)) return {hookSpecificOutput: {hookEventName: name, additionalContext: [READING, context].filter(Boolean).join("\n\n")}};
  }

  if (name === "SubagentStop" && typeof event.agent_transcript_path === "string") {
    const {task, requests} = readTranscript(event.agent_transcript_path);
    if (task === undefined) return;
    const turn = agentTurn(id, task), root = began(session(id), turn)?.root;
    // A subagent that this hook never saw start has no run to close.
    if (root) closeTurn(root, turn, [...requests]);
  }

  if ((name === "Stop" || name === "Interrupt") && typeof event.prompt_id === "string" && event.prompt_id) {
    // A prompt ends once. Its record goes with it.
    const turn = {session: id, id: event.prompt_id}, start = began(session(id), turn, true);
    if (!start) return;
    sweep(session(id));
    let requests = new Map<string, Usage>();
    // The edits of the turn are compared also when its transcript cannot be read.
    try { if (typeof event.transcript_path === "string") requests = readTranscript(event.transcript_path, event.prompt_id, start.from).requests; } catch { /* Counted as no requests. */ }
    closeTurn(start.root, turn, [...requests]);
  }
}

let event: Event = {};
try {
  event = JSON.parse(readFileSync(0, "utf8"));
  console.log(JSON.stringify(run(event) ?? {}));
} catch { console.log("{}"); }
// The record of the run comes last, when the harness already has its answer. What fails here is read at the next end.
if (/^(?:SubagentStop|Stop|Interrupt)$/.test(event?.hook_event_name ?? "")) {
  try { collect([event.agent_transcript_path, event.transcript_path].filter(p => typeof p === "string")); } catch { /* Read next time. */ }
}
