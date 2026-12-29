// One row per invocation, on a shared millisecond clock. Reported work may differ from the interval between observed events.
export type ToolTiming = {at: number | null; finished: number | null; ms: number | null};
export type TimeWindow = {since: number; until: number};

const millis = (n: number | null): n is number => n !== null && Number.isSafeInteger(n) && n >= 0;
function add(total: number, value: number) {
  if (!Number.isSafeInteger(total + value)) throw new RangeError("Tool time exceeds exact millisecond precision");
  return total + value;
}

// Half-open intervals. Clip only observed time, since a reported duration has no known distribution inside its interval.
export function toolTime(rows: Iterable<ToolTiming>, {since, until}: TimeWindow) {
  if (!millis(since) || !millis(until) || until <= since) throw new RangeError("Expected a nonempty millisecond window");
  const events: {at: number; delta: number}[] = [];
  let calls = 0, reported = 0, reportedMs = 0, elapsedMs = 0;
  let missing = 0, invalid = 0, zero = 0, outside = 0, clipped = 0;
  for (const {at, finished, ms} of rows) {
    if (++calls > 100_000) throw new RangeError("Tool timing covers at most 100,000 calls. Select fewer runs.");
    if (millis(ms)) { reported++; reportedMs = add(reportedMs, ms); }
    if (at === null || finished === null) { missing++; continue; }
    if (!millis(at) || !millis(finished) || finished < at) { invalid++; continue; }
    if (at === finished) { zero++; continue; }
    const start = Math.max(at, since), end = Math.min(finished, until);
    if (end <= start) { outside++; continue; }
    if (start !== at || end !== finished) clipped++;
    elapsedMs = add(elapsedMs, end - start);
    events.push({at: start, delta: 1}, {at: end, delta: -1});
  }
  events.sort((a,b) => a.at - b.at || a.delta - b.delta);
  let occupied = 0, active = 0, peak = 0, last = since;
  for (const {at, delta} of events) {
    if (active > 0) occupied += at - last;
    active += delta;
    peak = Math.max(peak, active);
    last = at;
  }
  const known = !calls || missing + invalid < calls;
  return {calls, reported, reportedMs, elapsedMs, occupiedMs: known ? occupied : null, peak: known ? peak : null,
    missing, invalid, zero, outside, clipped, positive: events.length / 2};
}
