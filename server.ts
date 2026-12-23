import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus } from "node:os";
import { atlas, fileEntry, top } from "./index.ts";
import { comparisons, runs } from "./metrics.ts";
import { directory } from "./store.ts";

const PAGES: Record<string, string> = {"/": "dashboard.html", "/map": "map.html", "/compare": "compare.html"};

export function serve(repo: string, port = 8766) {
  const root = top(repo), dir = directory(root);
  const cpu = cpus()[0]?.model || process.arch;
  const server = createServer((req, res) => {
    const host = "127.0.0.1:" + req.socket.localPort;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host))
      return res.writeHead(403).end();
    if (req.method !== "GET") return res.writeHead(405).end();
    try {
      const url = new URL(req.url ?? "/", "http://" + host);
      const json = (body: unknown) => res.writeHead(200, {"Content-Type": "application/json"}).end(JSON.stringify(body));
      if (url.pathname === "/api/runs") return json({cpu, runs: runs(dir), comparisons: comparisons(dir)});
      if (url.pathname === "/api/map") return json(atlas(root));
      if (url.pathname === "/api/file") {
        const entry = fileEntry(root, url.searchParams.get("path") ?? "");
        return entry ? json(entry) : res.writeHead(404).end();
      }
      const page = PAGES[url.pathname];
      if (!page) return res.writeHead(404).end();
      res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"}).end(readFileSync(new URL("./" + page, import.meta.url)));
    } catch { res.writeHead(503).end(); }
  });
  return server.listen(port, "127.0.0.1");
}
