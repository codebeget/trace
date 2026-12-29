import type { PastChange, SourceFile } from "./history.ts";
import { match, scaled, words } from "./text.ts";

/**
 * Why a file is on the list: the task's words in its path or its text, its place in past changes that read like the task,
 * or its history of changing together with the best files. Each runs from 0 to 1.
 */
export type Signal = "path" | "text" | "past" | "together";

export interface Candidate {
  readonly path: string;
  readonly score: number;
  readonly signals: Readonly<Record<Signal, number>>;
}

export type Weights = Readonly<Record<Signal, number>>;

export const WEIGHTS: Weights = { path: 0.5, text: 1, past: 0.8, together: 0.5 };

const SIMILAR_CHANGES = 12;
const SEEDS = 6;

const best = (scores: ReadonlyArray<number>, count: number): ReadonlyArray<number> =>
  scores.map((score, at) => ({ score, at })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score || a.at - b.at).slice(0, count).map(({ at }) => at);

/** The files of the past changes that read most like the task. */
const fromPast = (query: ReadonlySet<string>, past: ReadonlyArray<{ readonly message: PastChange["message"]; readonly changed: ReadonlyArray<number> }>, count: number) => {
  const scores = Array.from({ length: count }, () => 0);
  const similar = match(query, past.map(({ message }) => message));
  for (const at of best(similar, SIMILAR_CHANGES)) {
    const { changed } = past[at]!;
    for (const file of changed) scores[file]! += similar[at]! / Math.sqrt(changed.length);
  }
  return scaled(scores);
};

/** The files that were changed in the same commits as the seeds. */
const changedTogether = (seeds: ReadonlyArray<number>, past: ReadonlyArray<{ readonly changed: ReadonlyArray<number> }>, count: number) => {
  const scores = Array.from({ length: count }, () => 0);
  for (const seed of seeds) {
    const shared = past.filter(({ changed }) => changed.includes(seed));
    for (const { changed } of shared) for (const file of changed) if (file !== seed) scores[file]! += 1 / (shared.length + 2);
  }
  return scaled(scores);
};

/** Every file of the repository, the likeliest to change for this task first. */
export const predict = (task: string, files: ReadonlyArray<SourceFile>, past: ReadonlyArray<PastChange>, weights: Weights = WEIGHTS): ReadonlyArray<Candidate> => {
  const query = new Set(words(task));
  const position = new Map(files.map(({ path }, at) => [path, at]));
  const changes = past.map(({ message, changed }) => ({ message, changed: changed.flatMap((path) => position.get(path) ?? []) })).filter(({ changed }) => changed.length > 0);
  const path = match(query, files.map(({ pathWords }) => pathWords));
  const text = match(query, files.map((file) => file.text));
  const similar = fromPast(query, changes, files.length);
  const first = files.map((_, at) => weights.path * path[at]! + weights.text * text[at]! + weights.past * similar[at]!);
  const together = changedTogether(best(first, SEEDS), changes, files.length);
  return files
    .map((file, at) => ({ path: file.path, score: first[at]! + weights.together * together[at]!, signals: { path: path[at]!, text: text[at]!, past: similar[at]!, together: together[at]! } }))
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
};
