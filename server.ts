import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus } from "node:os";
import { dashboardMaps, fileEntry, top } from "./index.ts";
import { comparisons, runs } from "./metrics.ts";
import { finished, loads, sessions, titles, trail } from "./sessions.ts";
import { KeyFault, reader } from "./safe.ts";
import { directory } from "./store.ts";
import { cells } from "./territory.ts";
import { landed } from "./work.ts";

const PAGES: Record<string, string> = {"/": "dashboard.html", "/map": "map.html", "/compare": "compare.html", "/sessions": "sessions.html", "/territory": "territory.html"};

export function serve(repo: string, port = 8766) {
  const root = top(repo), dir = directory(root);
  const cpu = cpus()[0]?.model || process.arch;
  const maps = dashboardMaps(root);
  // The words of a large repository take seconds to read, so they serve for five minutes.
  let words: {at: number; reader: ReturnType<typeof reader>} | undefined;
  const read = () => (words = words && Date.now() - words.at < 300e3 ? words : {at: Date.now(), reader: reader(directory("sessions"), root)}).reader;
  const server = createServer((req, res) => {
    const host = "127.0.0.1:" + req.socket.localPort;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    // A page of another site can send a request here and cannot read the answer. It still made the server scan.
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host) || req.headers["sec-fetch-site"] === "cross-site")
      return res.writeHead(403).end();
    if (req.method !== "GET") return res.writeHead(405).end();
    try {
      const url = new URL(req.url ?? "/", "http://" + host);
      const json = (body: unknown) => res.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify(body));
      if (url.pathname === "/api/runs") return json({cpu, runs: runs(dir), comparisons: comparisons(dir)});
      if (url.pathname === "/api/sessions") {
        const days = Number(url.searchParams.get("days") ?? 2), kind = url.searchParams.get("kind") ?? "";
        if (!(days > 0 && days <= 3650)) return res.writeHead(400).end();
        const chosen = {since: Date.now() - days * 86400e3, kind, under: url.searchParams.get("under") ?? ""}, found = sessions({...chosen, limit: 1000}), names = titles(found.runs.map(r => r.id), read().title);
        const {steps, rest, ends} = finished(chosen), git = landed(steps.flatMap(s => s.commits.map(c => ({...c, at: s.at}))));
        return json({...found, loads: loads(chosen), runs: found.runs.map(r => ({...r, title: names.get(r.id) ?? "", commits: ends.get(r.id)})),
          finished: {steps: steps.map(s => ({...s, commits: s.commits.map(c => ({...c, ...git.get(c.id)}))})), rest}});
      }
      if (url.pathname === "/api/trail") return json(trail(url.searchParams.get("run") ?? "", read().open));
      if (url.pathname === "/api/map") {
        const path = url.searchParams.get("initial"), result = maps.open(path);
        return json(path === null ? result.map : result);
      }
      if (url.pathname === "/api/territory") {
        const days = Number(url.searchParams.get("days") ?? 7);
        if (!(days > 0 && days <= 3650)) return res.writeHead(400).end();
        const {map: {name, groups, files}, rows} = maps.territory(days);
        return json({name, cells: cells(dir, files), groups: groups.map(({name, dir}) => ({name, dir})), files: files.map(f => ({...rows.get(f.path), group: f.group, test: f.test, usedBy: f.usedBy}))});
      }
      if (url.pathname === "/api/file") {
        const entry = fileEntry(root, url.searchParams.get("path") ?? "");
        return entry ? json(entry) : res.writeHead(404).end();
      }
      const page = PAGES[url.pathname];
      if (!page) return res.writeHead(404).end();
      res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"}).end(readFileSync(new URL("./" + page, import.meta.url)));
    } catch (e) {
      // Only this fault has a step for the person who looks. The text of another error can hold anything.
      if (e instanceof KeyFault) res.writeHead(503, {"Content-Type": "application/json"}).end(JSON.stringify({error: e.message}));
      else res.writeHead(503).end();
    }
  });
  return server.listen(port, "127.0.0.1");
}
