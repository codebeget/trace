import { enableCompileCache } from "node:module";
enableCompileCache();
// `--hook` serves Codex, `--hook claude` serves Claude Code.
await import(process.argv[2] !== "--hook" ? "./cli.ts" : process.argv[3] === "claude" ? "./claude.ts" : "./codex.ts");
