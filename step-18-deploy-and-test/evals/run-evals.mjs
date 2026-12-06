#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function loadDotEnv(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    vars[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return vars;
}

const devVars = loadDotEnv(path.join(rootDir, ".dev.vars"));
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || devVars.ANTHROPIC_API_KEY || "";
const EVAL_MCP_URL =
  process.env.EVAL_MCP_URL ||
  devVars.EVAL_MCP_URL ||
  "https://learn-mcp-step-18.aligadit4.workers.dev/mcp";
const EVAL_MCP_TOKEN = process.env.EVAL_MCP_TOKEN || devVars.EVAL_MCP_TOKEN || "";
const MODEL = process.env.EVAL_MODEL || "claude-sonnet-4-20250514";

const promptsPath = path.join(__dirname, "prompts.json");
const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8"));

if (!Array.isArray(prompts) || prompts.length !== 30) {
  console.error(`Expected exactly 30 prompts in evals/prompts.json, found ${prompts.length}`);
  process.exit(1);
}

for (const item of prompts) {
  if (!item.id || !item.prompt || !item.expectedTool || !["read", "write"].includes(item.mode)) {
    console.error(`Invalid eval entry: ${JSON.stringify(item)}`);
    process.exit(1);
  }
}

console.log(`Validated ${prompts.length} prompts in evals/prompts.json (${prompts.filter((p) => p.mode === "read").length} read, ${prompts.filter((p) => p.mode === "write").length} write).`);

// Check potential overlapping tools in prompts to help review tool descriptions
const byTool = new Map();
for (const p of prompts) {
  byTool.set(p.expectedTool, (byTool.get(p.expectedTool) ?? 0) + 1);
}
console.log(`Unique expected tools covered: ${byTool.size}`);

if (process.argv.includes("--validate-only")) {
  console.log("--validate-only passed.");
  process.exit(0);
}

if (!ANTHROPIC_API_KEY) {
  console.log(
    "ANTHROPIC_API_KEY not found in environment or .dev.vars. Skipping live Claude API evals (use the manual client pass in claude.ai and ChatGPT per docs/quratulain-zero-cost-ai-workflow.md).",
  );
  process.exit(0);
}

async function fetchToolsList() {
  if (!EVAL_MCP_TOKEN) {
    throw new Error("Set EVAL_MCP_TOKEN in .dev.vars or env to fetch tools/list from your staging/live MCP server.");
  }
  const res = await fetch(EVAL_MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${EVAL_MCP_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!res.ok) {
    throw new Error(`tools/list HTTP ${res.status}: ${await res.text()}`);
  }
  const ct = res.headers.get("content-type") || "";
  const body = await res.text();
  const payload = ct.includes("text/event-stream")
    ? JSON.parse(body.split(/\r?\n/).find((l) => l.startsWith("data: ")).slice(6))
    : JSON.parse(body);
  return payload.result.tools.map((t) => ({
    name: t.name,
    description: t.description || t.title || t.name,
    input_schema: t.inputSchema || { type: "object", properties: {} },
  }));
}

async function runChoiceOnlyEval(tools) {
  const rows = [];
  for (const item of prompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 512,
        system: "You are Stockroom's AI back-office assistant. Pick the single best Stockroom MCP tool for the user's request.",
        tools,
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    const data = await res.json();
    const toolUse = Array.isArray(data.content)
      ? data.content.find((b) => b.type === "tool_use")
      : null;
    const chosen = toolUse ? toolUse.name : null;
    const pass = chosen === item.expectedTool;
    rows.push({
      id: item.id,
      expectedTool: item.expectedTool,
      chosenTool: chosen,
      args: toolUse?.input ?? null,
      pass,
    });
  }
  return rows;
}

async function runReadOnlyConnectorEval() {
  if (!EVAL_MCP_TOKEN) return [];
  const readPrompts = prompts.filter((p) => p.mode === "read").slice(0, 6);
  const rows = [];
  for (const item of readPrompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-04-04",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 768,
        mcp_servers: [
          {
            type: "url",
            url: EVAL_MCP_URL,
            name: "stockroom",
            authorization_token: EVAL_MCP_TOKEN,
          },
        ],
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    const data = await res.json();
    const toolBlocks = Array.isArray(data.content)
      ? data.content.filter((b) => b.type === "mcp_tool_use" || b.type === "tool_use")
      : [];
    const chosen = toolBlocks.map((b) => b.name);
    rows.push({
      id: item.id,
      expectedTool: item.expectedTool,
      chosenTools: chosen,
      pass: chosen.includes(item.expectedTool),
    });
  }
  return rows;
}

const tools = await fetchToolsList();
console.log(`Loaded ${tools.length} live tools from ${EVAL_MCP_URL}`);
const choiceResults = await runChoiceOnlyEval(tools);
const passedChoice = choiceResults.filter((r) => r.pass).length;
console.log(`Part 1 (choice-only across 30 prompts): ${passedChoice}/${choiceResults.length} passed`);

const connectorResults = await runReadOnlyConnectorEval();
if (connectorResults.length > 0) {
  const passedConn = connectorResults.filter((r) => r.pass).length;
  console.log(`Part 2 (read-only live MCP connector pass): ${passedConn}/${connectorResults.length} passed`);
}

fs.writeFileSync(
  path.join(__dirname, "results-latest.json"),
  JSON.stringify({ model: MODEL, url: EVAL_MCP_URL, choiceResults, connectorResults }, null, 2),
);
