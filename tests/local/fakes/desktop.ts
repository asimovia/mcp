// Simulated application ancestry only in the test harness, never in shipped clients.
import { serveStdio } from "../../../src/local/mcp/server.js";
const codex = process.env.MESHKORE_KIND === "codex";
await serveStdio({channel: process.env.MESHKORE_CHANNEL === "1", host: codex ? [
  {exe:"/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",args:"codex app-server"},
  {exe:"/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",args:"ChatGPT"}
] : [
  {exe:"/support/claude.app/Contents/MacOS/claude",args:"claude"},
  {exe:"/Applications/Claude.app/Contents/MacOS/Claude",args:"Claude"}
] });
