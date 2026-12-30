// What the session store keeps of the text of a run: a digest of each word, made with a key that never leaves the
// private folder of the store. A word cannot be judged by its look, because a password can be a word and a name can look
// like a key. So none is written down. Equal words have equal digests, and a page turns those into words again that stand
// in the files of the repository it shows. This is about runs: the index of a repository holds words of its source.
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hidden } from "./graph.ts";
import { digest } from "./store.ts";

type Change = (word: string) => string;
const SEALED = /#[\da-f]{16}(?![\da-f])/g, ONE = /^#[\da-f]{16}$/, WORDS = /[\p{L}\p{N}_$]+(?:-[\p{L}\p{N}_$]+)*/gu;
// The place of a secret. A word that stands there can be in the repository too, so the pattern is kept as one digest.
const SECRET = /(?:pass|pw|pin|secret|token|key|auth|cookie|session|credential|login)\w*(?:\\s|[^\w])*[:=]|\b(?:bearer|basic)\s|(?:^|\s)-p\S|:\/\/|@/i;

const sealer = (key: Buffer): Change => {
  const known = new Map<string, string>();
  return word => {
    let sealed = known.get(word);
    if (!sealed) known.set(word, sealed = "#" + createHmac("sha256", key).update(word).digest("hex").slice(0, 16));
    return sealed;
  };
};

/** A fault that a person has to repair. The page and the command line show its message. */
export class KeyFault extends Error {}

const restart = (dir: string) => `Recording has stopped. Put the key back from a copy, or rename the folder ${dir} to start a new store.`;
// An empty or cut key still makes digests, and anyone can compute those of an empty one.
function keyOf(file: string, step: string) {
  const key = readFileSync(file);
  if (key.length !== 32) throw new KeyFault(`The key ${file} has ${key.length} bytes and needs 32. ${step}`);
  return key;
}
/** Tells if a store holds digests, so that a key was there when they were written. Any column of text can have one. */
export function sealed(db: DatabaseSync, name: "main" | "other") {
  const columns = db.prepare(`SELECT t.name home, c.name FROM ${name}.sqlite_master t JOIN pragma_table_info(t.name, ?) c WHERE t.type='table' AND c.type='TEXT'`)
    .all(name) as {home: string; name: string}[];
  return [...Map.groupBy(columns, c => c.home)].some(([home, list]) => db.prepare(`SELECT 1 FROM ${name}.${home}
    WHERE ${list.map(c => `${c.name} GLOB ?1`).join(" OR ")} LIMIT 1`).get("*#" + "[0-9a-f]".repeat(16) + "*"));
}
function filled(dir: string) {
  const file = join(dir, "sessions.sqlite");
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, {readOnly: true, timeout: 8000});
  try { return sealed(db, "main"); }
  finally { db.close(); }
}

/** The digest of a word with the key of this store, which is made at the first use and never a second time. */
export function seal(dir: string): Change {
  const file = join(dir, "own.key");
  if (!existsSync(file)) {
    // Another process can make the key and write rows between the two looks.
    if (filled(dir) && !existsSync(file)) throw new KeyFault(`The key ${file} is missing. ${restart(dir)}`);
    const made = join(dir, randomUUID());
    writeFileSync(made, randomBytes(32), {mode: 0o600, flag: "wx"});
    // A link appears whole or not at all, and the first of two processes wins.
    try { linkSync(made, file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; } finally { rmSync(made, {force: true}); }
  }
  return sealer(keyOf(file, restart(dir)));
}
/** For a row that is there already: what is sealed stays, and a word that an older version wrote is sealed. */
export const again = (change: Change): Change => word => ONE.test(word) ? word : change(word);

/** The words of a search pattern. */
export const searched = (change: Change, pattern: string) => pattern.length > 300 || SECRET.test(pattern) ? [change(pattern)]
  : (pattern.replace(/\\[a-zA-Z]/g, " ").match(WORDS) ?? []).map(change);
/** Each part of a path, so that the end of it still finds a file in another copy of the repository. */
export const path = (change: Change, text: string) => text.length > 1024 ? change(text)
  : text.split("/").map(part => /^(?:|~|\.\.?)$/.test(part) ? part : change(part)).join("/");
export const skill = (change: Change, text: string) => text.split(":").map(change).join(":");
/** A folder that a run worked in. What stands on this computer is plain, as it is in the names of its transcripts. */
export const folder = (change: Change, text: string) => text.length > 1024 ? change(text)
  : text.split("/").map((part, n, all) => !part || existsSync(all.slice(0, n + 1).join("/")) ? part : change(part)).join("/");

// What the harness itself writes has a known form. Anything else is sealed.
const FORMS = {
  id: /^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|(?:req|msg|toolu)_[A-Za-z\d]{20,32}|a[\da-f]{16})$/,
  tool: /^(?=.{2,80}$)(?:[A-Z][a-z]+){1,4}$|^(?=.{2,120}$)mcp__(?:[A-Za-z]+(?:[_-]{1,2}[A-Za-z]+)*|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?:_{1,2}[a-z]+)+)$/,
  model: /^claude(?:-(?:[a-z]{3,10}|\d{1,8})){1,6}(?:\[1m\])?$|^gpt-\d{1,2}(?:\.\d{1,2})?(?:-[a-z]{3,10}){0,3}$|^codex-auto-review$/,
  effort: /^(?:none|minimal|low|medium|high|xhigh|max)$/,
  version: /^\d{1,3}(?:\.\d{1,4}){2}$/,
  commit: /^[\da-f]{40}(?:[\da-f]{24})?$/,
  task: /^[A-Z]{1,4}-[\w.]{1,16}$/,
};
export const form = (change: Change, kind: keyof typeof FORMS, text: string) => !text || FORMS[kind].test(text) ? text : change(text);

/** Takes the key along that a copy of another store came with, so that its digests can be read here too. */
export function bring(dir: string, copy: string) {
  const file = copy.replace(/\.sqlite$/, ".key");
  if (file === copy || !existsSync(file)) return false;
  const key = keyOf(file, "Copy it again. Nothing of this store was added."), made = join(dir, randomUUID());
  writeFileSync(made, key, {mode: 0o600, flag: "wx"});
  renameSync(made, join(dir, digest(key).slice(0, 16) + ".key"));
  return true;
}
const sealers = (dir: string) => readdirSync(dir).filter(name => name.endsWith(".key"))
  .map(name => sealer(keyOf(join(dir, name), name === "own.key" ? restart(dir) : "Collect the copy that it came with again, with its key beside it.")));
/** The digests of a word under every key of the store, because the rows of another computer keep theirs. */
export const everywhere = (dir: string, word: string) => (seal(dir), sealers(dir).map(change => change(word)));

/** Finds a file of the repository by the longest end of a path in the store. */
export function finder(dir: string, files: Iterable<string>) {
  const own = again(seal(dir)), places = new Map<string, string>(), all = sealers(dir);
  for (const file of files) for (const change of all) places.set(path(change, file), file);
  return (value: string) => {
    for (let rest = path(own, value).replace(/^\.?\//, ""); rest; rest = rest.includes("/") ? rest.slice(rest.indexOf("/") + 1) : "") {
      const file = places.get(rest);
      if (file) return file;
    }
  };
}

/** Turns digests into words that stand in the tracked files of the repository. Files that hide by name stay out. */
export function reader(dir: string, root: string) {
  const words = new Set<string>();
  const learn = (text: string) => {
    for (const word of text.match(WORDS) ?? []) if (word.length <= 80) {
      words.add(word);
      if (word.includes("-")) for (const part of word.split("-")) words.add(part);
    }
  };
  const listed = execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", "ls-files", "-z"], {encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 10_000, stdio: ["ignore", "pipe", "pipe"]});
  for (const file of listed.split("\0")) {
    if (!file || hidden(file)) continue;
    for (const part of file.split("/")) words.add(part);
    learn(file);
    try {
      const stat = lstatSync(join(root, file));
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
      const text = readFileSync(join(root, file), "utf8");
      if (!text.includes("\0")) learn(text);
    } catch { /* Deleted, or not readable. Its words stay sealed. */ }
  }
  const plain = new Map<string, string>();
  for (const change of sealers(dir)) for (const word of words) plain.set(change(word), word);
  return {
    open: (value: string) => value.replace(SEALED, sealed => plain.get(sealed) ?? sealed),
    /** A title is written by a person or an agent. Only the words that the repository has are shown. */
    title: (text: string) => text.slice(0, 400).split(/\s+/).map(part => !/@|:\/\//.test(part) && (part.match(WORDS) ?? []).every(word => words.has(word)) ? part : "…").join(" "),
  };
}
