import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { cpus } from "node:os";
import { top } from "./index.ts";
import { comparisons, runs } from "./metrics.ts";
import { directory } from "./store.ts";

export function serve(repo: string, port = 8766) {
  const dir = directory(top(repo));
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
      if (req.url === "/api/runs") {
        const body = JSON.stringify({cpu, runs: runs(dir), comparisons: comparisons(dir)});
        return res.writeHead(200, {"Content-Type": "application/json"}).end(body);
      }
      if (req.url === "/") {
        const body = readFileSync(new URL("./dashboard.html", import.meta.url));
        return res.writeHead(200, {"Content-Type": "text/html; charset=utf-8"}).end(body);
      }
      res.writeHead(404).end();
    } catch { res.writeHead(503).end(); }
  });
  return server.listen(port, "127.0.0.1");
}
