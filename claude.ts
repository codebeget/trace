// The adapter for Claude Code. One hook command serves every event; `hooks/hooks.json` lists them.
//
// What the harness gives, as its hooks showed on Claude Code 2.1.355:
//   UserPromptSubmit      the prompt and its `prompt_id`. Context that is returned reaches the model with the prompt.
//   PreToolUse on Agent   the task of a subagent before it starts. Only here can a hook read that task, and rewrite it.
//   SubagentStop          the path of the subagent's transcript. No hook reports token use, so it is read from there.
//   Stop, Interrupt       the end of a turn of the main conversation.
// A hook must never break the session that it serves: on any error it prints `{}` and exits with 0.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { endTurn, recordUsage, top, trace, type TurnId } from "./index.ts";
import { digest } from "./store.ts";

const OPEN = "<trace-context>", CLOSE = "</trace-context>";
// Subagents that read the web or settings. A list of source files tells them nothing.
const NO_CODE = /^(?:claude-code-guide|web-fetch|statusline-setup)$/;

type Event = {
  hook_event_name?: string; session_id?: string; cwd?: string; prompt?: string; prompt_id?: string;
  transcript_path?: string; agent_transcript_path?: string;
  tool_name?: string; tool_input?: {prompt?: unknown; subagent_type?: unknown};
};

// An orchestrator names the checkout that its helper works in, which is often not its own folder.
// The first folder in the task that is the root of a Git working tree is that checkout.
function workTree(task: string, cwd: string) {
  for (const [, named] of task.matchAll(/(?:^|[\s"'`(=:])((?:~|\/)[\w@%+.\/-]+)/g)) {
    const path = named!.replace(/^~(?=\/|$)/, homedir()).replace(/[.\/]+$/, "");
    try {
      if (statSync(path).isDirectory() && top(path) === realpathSync.native(path)) return path;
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

const withoutHint = (task: string) => {
  const at = task.lastIndexOf("\n\n" + OPEN);
  return at < 0 ? task : task.slice(0, at);
};
// A subagent has no id before it starts, and its transcript does not carry the id of the call that started it.
// Its task is in both places, so the task names the turn.
const agentTurn = (session: string, task: string): TurnId => ({session, id: "agent:" + digest(task)});

type Usage = {input_tokens: number; output_tokens: number; cached_input_tokens: number};

// The transcript holds several lines for one model request, each with the count so far. The last one is the request.
// Its format is internal to Claude Code, so every field is checked and a line that does not fit is passed over.
function readTranscript(path: string, promptId?: string) {
  const requests = new Map<string, Usage>();
  let task: string | undefined, current: unknown;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"usage"') && !line.includes('"user"')) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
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

function close(repo: string, turn: TurnId, requests: Map<string, Usage>) {
  for (const [id, usage] of requests) recordUsage(repo, turn, id, usage);
  endTurn(repo, turn);
}

function run(event: Event) {
  const {hook_event_name: name, session_id: session, cwd} = event;
  if (typeof session !== "string" || typeof cwd !== "string") return;

  if (name === "UserPromptSubmit") {
    const {prompt, prompt_id: id} = event;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.startsWith("/")) return;
    const {context} = trace(cwd, {prompt: prompt.slice(0, 8192), limit: 6}, id ? {source: "claude", turn: {session, id}} : {source: "library"});
    if (context) return {hookSpecificOutput: {hookEventName: name, additionalContext: context}};
  }

  if (name === "PreToolUse" && (event.tool_name === "Agent" || event.tool_name === "Task")) {
    const {prompt, subagent_type: type} = event.tool_input ?? {};
    if (typeof prompt !== "string" || !prompt.trim() || (typeof type === "string" && NO_CODE.test(type))) return;
    const task = withoutHint(prompt);
    const {context} = trace(workTree(task, cwd), {prompt: taskOf(task).slice(0, 8192), mentions: task.slice(0, 16384), limit: 6}, {source: "claude", turn: agentTurn(session, task)});
    if (context) return {hookSpecificOutput: {hookEventName: name, updatedInput: {...event.tool_input, prompt: task + "\n\n" + OPEN + "\n" + context + "\n" + CLOSE}}};
  }

  if (name === "SubagentStop" && typeof event.agent_transcript_path === "string") {
    const {task: first, requests} = readTranscript(event.agent_transcript_path);
    if (first === undefined) return;
    const task = withoutHint(first);
    close(workTree(task, cwd), agentTurn(session, task), requests);
  }

  if ((name === "Stop" || name === "Interrupt") && typeof event.prompt_id === "string") {
    const requests = typeof event.transcript_path === "string" ? readTranscript(event.transcript_path, event.prompt_id).requests : new Map();
    close(cwd, {session, id: event.prompt_id}, requests);
  }
}

try { console.log(JSON.stringify(run(JSON.parse(readFileSync(0, "utf8"))) ?? {})); }
catch { console.log("{}"); }
