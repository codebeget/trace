// Where a request worked, and the commit that its work ended in.
//
// A transcript names the folder of the shell, and often no commit: `git commit -q` prints nothing. Git keeps the other
// half. The log of a working tree has each commit with its second, so a commit belongs to the call that was running then.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const WORD = String.raw`(?:"([^"\n]{1,400})"|'([^'\n]{1,400})'|([^\s"'\x60;|&()<>]{1,400}))`;
const PLACES = new RegExp(String.raw`(?:^|[\s;(\x60"'])([A-Za-z_]\w*)=${WORD}|(\bcd|\s-C|\bworkdir["']?\s*:)\s*${WORD}`, "g");

/** The folders that a command moves to and those that it only names for Git, in order. Loops are not followed. */
export function places(command: string, cwd: string) {
  const values = new Map([["HOME", homedir()]]), moved: string[] = [], named: string[] = [];
  let here = cwd;
  for (const [, name, a, b, c, how, d, e, f] of command.slice(0, 20_000).matchAll(PLACES)) {
    const value = (a ?? b ?? c ?? d ?? e ?? f)!.replace(/\$\{?(\w+)\}?/g, (all, key) => values.get(key) ?? all).replace(/^~(?=\/|$)/, homedir());
    if (name) { values.set(name, value); continue; }
    const folder = resolve(here || "/", value);
    if (how!.trim() === "-C") named.push(folder); else { moved.push(folder); here = folder; }
  }
  return {moved, named};
}

/** Codex writes a script around its commands and often keeps the folder in it: `store("run", …)`, later `load("run")`.
 * Puts the kept text back in its place. `whole` is false when a script loads what was not seen. */
export function scripts() {
  const kept = new Map<string, string>(), string = new RegExp("^\\s*" + WORD + "\\s*\\)");
  return (script: string) => {
    let whole = true;
    const text = script.replace(/\bload\(\s*["'\x60]([\w-]+)["'\x60]\s*\)/g, (all, name) => kept.get(name) ?? (whole = false, all));
    for (const part of text.split(/\bstore\(/).slice(1)) {
      const [start, name] = /^\s*["'\x60]([\w-]+)["'\x60]\s*,/.exec(part) ?? [];
      if (start) { const value = part.slice(start.length), [, a, b, c] = string.exec(value) ?? []; kept.set(name!, a ?? b ?? c ? JSON.stringify(a ?? b ?? c) : value.slice(0, 2000)); }
    }
    return {text, whole};
  };
}

// Git with its options, then a subcommand that can commit. A list of arguments, as in `["git", "commit"]`, counts too.
const GAP = String.raw`["'\s,\[]{1,8}`, VALUE = String.raw`(?:"[^"\n]{0,400}"|'[^'\n]{0,400}'|[^\s"',]){1,400}`;
export const COMMITS = new RegExp(String.raw`\bgit(?:${GAP}(?:-[Cc]${GAP}${VALUE}|--?[a-z][\w-]*(?:=${VALUE})?|\$\{?\w+\}?)){0,6}${GAP}(?:commit|cherry-pick|revert|am|merge|pull)(?![\w-]|[^\n;|&]{0,2000}--dry-run)|\bland\.sh\b`);

type Entry = {id: string; second: number};
/** Reads each folder and each log once, so it serves for one reading of the transcripts. */
export function gitTrees() {
  const known = new Map<string, string>(), logs = new Map<string, Entry[]>();
  const above = (folder: string): string => {
    let root = known.get(folder);
    if (root === undefined) known.set(folder, root = existsSync(join(folder, ".git")) ? folder : folder === "/" ? "" : above(dirname(folder)));
    return root;
  };
  /** The working tree around a folder. A folder that is gone has none: the one above it can be another tree. */
  const root = (folder: string) => folder.startsWith("/") && existsSync(folder) ? above(folder) : "";
  const log = (tree: string) => {
    let entries = logs.get(tree);
    if (entries) return entries;
    entries = [];
    try {
      const git = join(tree, ".git"), dir = statSync(git).isDirectory() ? git : resolve(tree, readFileSync(git, "utf8").replace(/^gitdir: /, "").trim());
      for (const line of readFileSync(join(dir, "logs", "HEAD"), "utf8").split("\n")) {
        const [, id, second] = /^[\da-f]+ ([\da-f]{40,64}) .*> (\d+) [+-]\d{4}\t(?:commit|cherry-pick|revert|am|merge|pull)\b(?!.*: Fast-forward$)/.exec(line) ?? [];
        if (id) entries.push({id, second: Number(second)});
      }
    } catch { /* A tree without a log. */ }
    logs.set(tree, entries);
    return entries;
  };
  /** What was committed between two times, in the first of the groups of trees that has something. */
  const committed = (groups: readonly (readonly string[])[], from: number, to: number) => {
    for (const group of groups) {
      const found = [...new Set(group)].flatMap(tree => tree ? log(tree).filter(e => e.second * 1000 + 999 >= from && e.second * 1000 <= to).map(e => ({id: e.id, tree})) : []);
      if (found.length) return found;
    }
    return [];
  };
  return {root, committed};
}

/** The tasks that the message of a commit names, as in `Task: T-12.3` or `Part of: T-12.3`. */
export function tasks(tree: string, id: string) {
  try {
    const message = execFileSync("git", ["-C", tree, "log", "-1", "--no-show-signature", "--format=%B", id, "--"], {encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"]});
    return [...message.matchAll(/^(?:Task|Part of): *([A-Z]{1,4}-[\w.]{1,16}) *$/gm)].map(([, task]) => task).join(" ");
  } catch { return ""; }
}

export type Landed = {subject: string; branch: string; copy: string};
/** The subject of each commit, and a branch that has it or a later commit with the same subject. Asked when a page
 * shows it, because a commit reaches a branch after its run ended. */
export function landed(commits: readonly {id: string; tree: string; at: number}[]) {
  const found = new Map<string, Landed>(), repositories = new Map<string, Map<string, {id: string; tree: string; at: number}>>();
  const git = (tree: string, ...args: string[]) => execFileSync("git", ["-C", tree, ...args], {encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"]});
  for (const [tree, list] of Map.groupBy(commits, c => c.tree)) try {
    const home = resolve(tree, git(tree, "rev-parse", "--git-common-dir").trim()), all = repositories.get(home) ?? new Map();
    for (const commit of list) all.set(commit.id, commit);
    repositories.set(home, all);
  } catch { /* The tree is gone. */ }
  for (const list of repositories.values()) try {
    const all = [...list.values()], tree = all[0]!.tree, since = Math.floor(Math.min(...all.map(c => c.at)) / 1000) - 86400;
    const rows = (text: string) => text.split("\n").filter(Boolean).map(line => line.split("\0") as [id: string, second: string, subject: string, ref: string]);
    const reached = rows(git(tree, "log", "--branches", "--remotes", "--source", "--since=" + since, "--format=%H%x00%ct%x00%s%x00%S"));
    const own = new Map(reached.map(r => [r[0], r])), alike = Map.groupBy(reached, r => r[2]);
    for (const [id, second, subject] of rows(git(tree, "log", "--no-walk", "--format=%H%x00%ct%x00%s", ...list.keys(), "--"))) {
      const hit = own.get(id) ?? alike.get(subject)?.find(r => Number(r[1]) >= Number(second));
      found.set(id, {subject, branch: hit?.[3].replace(/^refs\/(?:heads|remotes)\//, "") ?? "", copy: hit && hit[0] !== id ? hit[0] : ""});
    }
  } catch { /* Git cannot read this one. */ }
  return found;
}

// Dollars for a million tokens, from the price pages of Anthropic and OpenAI on 29 December 2026: input, output, and the
// part of the input price that a cached token costs. A longer request than the fourth number multiplies both prices.
const PRICES: Record<string, readonly [input: number, output: number, cached: number, longer?: number, inputTimes?: number, outputTimes?: number]> = {
  "claude-opus-5-6": [4, 20, .05], "claude-opus-5-5": [4, 20, .05], "claude-fable-5-2": [8, 40, .025], "claude-fable-5-1": [10, 50, .025],
  "claude-sonnet-5-6": [2, 10, .05], "claude-sonnet-5-5": [2, 10, .05], "claude-haiku-5-5": [.1, .5, .1, 100_000, 5, 5],
  "gpt-6.3-astra": [8, 40, .05, 272_000, 2, 1.5],
};
export type Usage = {model: string | null; fresh: number; written: number; hour: number; cached: number; output: number};
/** The list price of a request, or nothing for a model without a price here. What the cache keeps for an hour costs twice
 * the input, and for five minutes one and a quarter. */
export function price({model, fresh, written, hour, cached, output}: Usage) {
  const [input, out, part, longer = Infinity, more = 1, moreOut = 1] = PRICES[model ?? ""] ?? [];
  if (input === undefined) return;
  const long = fresh + written + cached > longer;
  return ((fresh + (written - hour) * 1.25 + hour * 2 + cached * part!) * input * (long ? more : 1) + output * out! * (long ? moreOut : 1)) / 1e6;
}
