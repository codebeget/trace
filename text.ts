/** Words that say nothing about where code lives. */
const COMMON = new Set(
  "the and for that this with from not its are was has have who whom which when what where into than then them they their each every one two three test show tests say only never must may can nothing nobody before after more also same other without still there here does out own see all any but use used first new file page real run name make over under while".split(" "),
);

/** The words of a text, with `camelCase` taken apart and common endings removed, so that `approvals` meets `approve`. */
export const words = (text: string): ReadonlyArray<string> =>
  (text.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z]{3,}/g) ?? [])
    .filter((word) => !COMMON.has(word))
    .map((word) => word.replace(/(ies|ing|ed|es|s|e)$/, ""))
    .filter((word) => word.length > 2);

/** How often each word occurs. Counted once for each version of a file, because counting is the slow part. */
export interface WordCount {
  readonly times: ReadonlyMap<string, number>;
  readonly length: number;
}

export const countWords = (text: string): WordCount => {
  const all = words(text);
  const times = new Map<string, number>();
  for (const word of all) times.set(word, (times.get(word) ?? 0) + 1);
  return { times, length: all.length };
};

/** Scales the highest value to 1, so that signals of different kinds can be added. */
export const scaled = (values: ReadonlyArray<number>): ReadonlyArray<number> => {
  const top = values.reduce((most, value) => Math.max(most, value), 0) || 1;
  return values.map((value) => value / top);
};

const REPEATS = 1.2;
const LENGTH = 0.75;

/** BM25: a rare word counts for more, a repeated word for less each time, and a long text does not win by its length. */
export const match = (query: ReadonlySet<string>, texts: ReadonlyArray<WordCount>): ReadonlyArray<number> => {
  const mean = texts.reduce((sum, { length }) => sum + length, 0) / texts.length || 1;
  const scores = texts.map(() => 0);
  // Keep index and frequency pairs for one term so the scoring pass visits only its matches.
  const hits: number[] = [];
  for (const word of query) {
    hits.length = 0;
    texts.forEach(({ times }, at) => {
      const n = times.get(word);
      if (n !== undefined) hits.push(at, n);
    });
    const having = hits.length / 2;
    if (having === 0) continue;
    const rarity = Math.log(1 + (texts.length - having + 0.5) / (having + 0.5));
    for (let i = 0; i < hits.length; i += 2) {
      const at = hits[i]!, n = hits[i + 1]!, length = texts[at]!.length;
      scores[at]! += (rarity * n * (REPEATS + 1)) / (n + REPEATS * (1 - LENGTH + (LENGTH * length) / mean));
    }
  }
  return scaled(scores);
};
