import { readFileSync } from "node:fs";
import { endTurn, recordUsage, trace } from "./index.ts";

function run() {
  const event = JSON.parse(readFileSync(0, "utf8"));
  const {hook_event_name: name, cwd, prompt, session_id, turn_id, agent_id} = event;
  if (typeof cwd !== "string") return;
  const turn = session_id && turn_id ? {session: JSON.stringify([session_id, agent_id ?? ""]), id: turn_id} : null;
  if (name === "PostModelRequest" && turn) {
    const id = event.request_id && Number.isSafeInteger(event.attempt_number)
      ? JSON.stringify([event.request_id, event.attempt_number]) : event.response_id ?? "";
    recordUsage(cwd, turn, id, event.token_usage);
  } else if ((name === "Stop" || name === "Interrupt") && turn) {
    endTurn(cwd, turn);
  } else if (name === "UserPromptSubmit" && typeof prompt === "string" && prompt.trim()) {
    const {context} = trace(cwd, {prompt: prompt.slice(0, 8192), limit: 6}, turn ? {source: "codex", turn} : {source: "library"});
    if (context) return {hookSpecificOutput: {hookEventName: name, additionalContext: context}};
  }
}

try { console.log(JSON.stringify(run() ?? {})); }
catch { console.log("{}"); }
