import { enableCompileCache } from "node:module";
enableCompileCache();
// `--hook` serves Codex, `--hook claude` serves Claude Code.
const incompatible = process.argv[2] === "--hook" && process.argv.slice(3).find(arg => /^--(?:map-batch|check|hint|known)(?:=|$)/.test(arg));
if (incompatible) {
  console.error(incompatible.split("=")[0] + " cannot be combined with --hook.");
  process.exitCode = 1;
} else {
  await import(process.argv[2] !== "--hook" ? "./cli.ts" : process.argv[3] === "claude" ? "./claude.ts" : "./codex.ts");
}
