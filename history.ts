import { execFileSync } from "node:child_process";
import { eligible, testFile } from "./graph.ts";
import { countWords, type WordCount } from "./text.ts";

export interface SourceFile {
  readonly path: string;
  readonly pathWords: WordCount;
  readonly text: WordCount;
}

export interface PastChange {
  readonly message: WordCount;
  readonly changed: readonly string[];
}

export function past(root: string, revision: string): readonly PastChange[] {
  // NUL framing keeps filenames with spaces or newlines intact. The whole message contributes terms: it is written in
  // the words of the task, and the code is not. On 134 replayed tasks that put a changed file into 5 more hints.
  const log = execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", "log",
    "--no-merges", "--no-renames", "--no-ext-diff", "--no-textconv", "--no-show-signature",
    "--name-only", "-z", "--format=%x00@%s%n%b", "-n", "1500", "--end-of-options", revision, "--"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, killSignal: "SIGKILL" });
  return ("\0" + log).split("\0\0@").slice(1).flatMap(entry => {
    const [message, ...paths] = entry.split("\0");
    if (paths[0]) paths[0] = paths[0].replace(/^\n+/, "");
    const changed = paths.filter(p => eligible(p) && !testFile(p));
    // Skip mass changes, which would link unrelated files.
    return changed.length && changed.length <= 60 ? [{message: countWords(message!), changed}] : [];
  });
}
