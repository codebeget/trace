import { spawnSync } from "node:child_process";
import { testFile } from "./graph.ts";

const LONGEST = 6_000;
const DECLARES = String.raw`(?:function\s*\*?|class|interface|enum|const|let|var|def|func|fn|struct|trait|type(?=\s+[\w$]+\s*[=<]))\s+`;
// Words about the code and generated lists of versions answer another question.
const SKIP = ["*.md", "*.txt", "*.csv", "*.svg", "*.lock", "*-lock.*", "*.jsonl"].map(glob => ":(exclude)" + glob);

/** Every tracked file that holds a name as a whole word: also a setting, a quoted event name, or a caller behind
 * `export * as`, which the graph cannot follow. It reads text, so another thing with the same name is listed too. */
export function uses(repo: string, name: string, folder = ".") {
  const {status, stdout, stderr} = spawnSync("git", ["-C", repo, "grep", "--full-name", "-nIwFz", "-e", name, "--", folder, ...SKIP], {encoding: "utf8", maxBuffer: 1 << 28});
  if (status !== 0 && status !== 1) throw Error(stderr.trim() || "git grep failed");
  const declares = new RegExp(DECLARES + name.replace(/[^\w]/g, "\\$&") + String.raw`(?![\w$])`);
  const files = new Map<string, {line: string; places: number}>(), declared: string[] = [];
  for (const row of stdout.split("\n")) {
    const [path, line, text] = row.split("\0");
    if (text === undefined) continue;
    const seen = files.get(path!);
    if (seen) seen.places++; else files.set(path!, {line: line!, places: 1});
    if (!testFile(path!) && declares.test(text)) declared.push(`${path}:${line}`);
  }
  if (!files.size) return `No tracked code or settings file holds the word ${name}.`;
  const more = declared.length > 5 ? ` and ${declared.length - 5} more` : "";
  let answer = `${files.size} files use ${name}.${declared.length ? ` Declared at ${declared.slice(0, 5).join(", ")}${more}` : ""}`;
  let left = files.size, home = "", inTests = false;
  // Tests come last, so they are the first to be left out.
  for (const [path, {line, places}] of [...files].sort(([a], [b]) => Number(testFile(a)) - Number(testFile(b)) || (a < b ? -1 : 1))) {
    const [, dir, rest] = /^((?:apps|packages|libs|crates|services)\/[^/]+|[^/]+)\/(.+)$/.exec(path) ?? ["", "(top)", path];
    const heading: string = testFile(path) && !inTests ? "\ntests" : "";
    const part = (heading || dir !== home ? `${heading}\n${dir}: ` : ", ") + `${rest}:${line}${places > 1 ? ` (${places})` : ""}`;
    if (answer.length + part.length > LONGEST - 90) break;
    answer += part; left--; home = dir!; inTests ||= heading !== "";
  }
  return left ? `${answer}\n${left} files left out. Name a folder to see fewer: --uses NAME FOLDER` : answer;
}
