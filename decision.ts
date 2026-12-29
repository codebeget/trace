import { posix } from "node:path";
import { testFile, type Graph } from "./graph.ts";
import { words } from "./text.ts";

export interface CheckRequest {
  changed: readonly string[];
  /** Existing source paths from the plan. No paths are inferred from task prose. */
  planned?: readonly string[];
  /** Test paths already considered by the caller, not proof that those tests passed. */
  known?: readonly string[];
  task?: string;
  limit?: number;
}

type Link = {source: string; via?: string};
type Check = {path: string; evidence: Link[]};
type Abstention = "no-changes" | "source-unavailable" | "already-known" | "no-linked-checks";
export type CheckDecision = (
  | {action: "check"; reason: "selected" | "partial"; checks: Check[]}
  | {action: "abstain"; reason: Abstention; checks: []}
) & {
  /** Planned paths the caller did not list as changed. This does not imply a missing edit. */
  plannedOnly: string[];
  /** Input sources not reached by this selection, regardless of earlier activity. */
  uncovered: string[];
};

const suite = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:go|py)|(?:^|\/)test_[^/]+\.py)$/i;

function reverseImports(graph: Graph) {
  const users = new Map<string, string[]>();
  for (const file of graph) {
    for (const {path, via, typeOnly} of file.imports) {
      if (via !== "import" || typeOnly || path === file.path) continue;
      const paths = users.get(path) ?? [];
      paths.push(file.path);
      users.set(path, paths);
    }
  }
  return users;
}

/** One lazy reverse index per snapshot. Nothing executes and no task text is recorded. */
export function testSelector(graph: Graph, present: (path: string) => boolean) {
  let users: ReturnType<typeof reverseImports> | undefined;
  return function decide(request: CheckRequest, include: (path: string) => boolean = () => true): CheckDecision {
    const {changed, planned = [], known = [], task = "", limit = 3} = request;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new RangeError("Expected a test limit of 1 to 10");
    if (typeof task !== "string" || [changed,planned,known].some(paths =>
      !Array.isArray(paths) || paths.some(path => typeof path !== "string"))) throw new TypeError("Invalid check request");
    if (known.some(path => !path || path.startsWith("/") || path.split("/").some(part => !part || part === "." || part === "..")))
      throw new TypeError("Expected root-relative known test paths");
    const edited = new Set(changed);
    const sources = [...new Set([...changed, ...planned])].sort();
    const plannedOnly = sources.filter(source => !edited.has(source));
    const abstain = (reason: Abstention): CheckDecision =>
      ({action:"abstain", reason, checks:[], plannedOnly, uncovered:sources});
    if (!sources.length) return abstain("no-changes");
    if (sources.some(p => !present(p) || testFile(p) || !include(p))) return abstain("source-unavailable");

    users ??= reverseImports(graph);
    const links = new Map<string, Map<string, Link>>();
    function offer(path: string, link: Link) {
      if (!suite.test(path) || !include(path)) return;
      const edges = links.get(path) ?? new Map<string, Link>();
      const prior = edges.get(link.source);
      // Prefer a direct import, otherwise keep a stable witness for each changed file.
      if (!prior || (prior.via && (!link.via || link.via < prior.via))) edges.set(link.source, link);
      links.set(path, edges);
    }
    for (const source of sources) {
      for (const path of users.get(source) ?? []) {
        if (testFile(path)) offer(path, {source});
        else if (include(path)) {
          for (const check of users.get(path) ?? []) offer(check, {source,via:path});
        }
      }
    }
    // Only fall back to test helpers if ordinary evidence is absent, even before excluding known tests.
    if (!links.size) {
      for (const source of sources) {
        for (const helper of users.get(source) ?? []) {
          if (!testFile(helper) || suite.test(helper) || !include(helper)) continue;
          for (const check of users.get(helper) ?? []) offer(check, {source, via:helper});
        }
      }
    }
    if (!links.size) return abstain("no-linked-checks");
    const seen = new Set(known), terms = new Set(words(task.slice(0,8192)));
    const options = [...links].filter(([path]) => !seen.has(path)).map(([path,edges]) => ({
      path, evidence:[...edges.values()],
      overlap:terms.size ? [...new Set(words(posix.basename(path)))].filter(word => terms.has(word)).length : 0,
    })).sort((a,b) => b.overlap - a.overlap || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (!options.length) return abstain("already-known");

    // Spend each slot on new sources. Compare direct reach first, then total reach.
    // Equal candidates keep the task and path order above. Words alone never create a link.
    function choose(remaining: ReadonlySet<string>) {
      if (!remaining.size) return;
      let best: Check | undefined, bestDirect = 0, bestReach = 0;
      for (const option of options) {
        let direct = 0, reach = 0;
        for (const link of option.evidence) if (remaining.has(link.source)) {
          reach++;
          if (!link.via) direct++;
        }
        if (direct > bestDirect || (direct === bestDirect && reach > bestReach)) {
          best = option;
          bestDirect = direct;
          bestReach = reach;
        }
      }
      return best;
    }
    const pending = new Set(plannedOnly), remaining = new Set(sources), checks: Check[] = [];
    while (remaining.size && checks.length < limit) {
      const best = choose(pending) ?? choose(remaining);
      if (!best) break;
      checks.push({path:best.path,evidence:best.evidence});
      for (const {source} of best.evidence) {
        remaining.delete(source);
        pending.delete(source);
      }
    }
    return {action:"check", reason:remaining.size ? "partial" : "selected", checks, plannedOnly, uncovered:[...remaining]};
  };
}
