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
  "https://learn-mcp-step-20.aligadit4.workers.dev/mcp";
const EVAL_MCP_TOKEN = process.env.EVAL_MCP_TOKEN || devVars.EVAL_MCP_TOKEN || "";
const MODEL = process.env.EVAL_MODEL || "claude-sonnet-4-20250514";

const promptsPath = path.join(__dirname, "dashboard-prompts.json");
const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8"));

if (!Array.isArray(prompts) || prompts.length !== 20) {
  console.error(`Expected 20 prompts in evals/dashboard-prompts.json, found ${prompts.length}`);
  process.exit(1);
}

const widgetsCovered = new Set(prompts.map((p) => p.expectedWidget).filter(Boolean));
console.log(
  `Validated ${prompts.length} dashboard intent prompts covering widgets: ${[...widgetsCovered].join(", ")}`,
);

if (process.argv.includes("--validate-only") || !ANTHROPIC_API_KEY || !EVAL_MCP_TOKEN) {
  console.log(
    "Dashboard eval structural validation complete (provide ANTHROPIC_API_KEY + EVAL_MCP_TOKEN to run automated Claude choice checks, or run manual pass in claude.ai and ChatGPT).",
  );
  process.exit(0);
}

const toolsRes = await fetch(EVAL_MCP_URL, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${EVAL_MCP_TOKEN}`,
  },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
});
const raw = await toolsRes.text();
const ct = toolsRes.headers.get("content-type") || "";
const parsed = ct.includes("text/event-stream")
  ? JSON.parse(raw.split(/\r?\n/).find((l) => l.startsWith("data: ")).slice(6))
  : JSON.parse(raw);

const tools = parsed.result.tools.map((t) => ({
  name: t.name,
  description: t.description || t.title || t.name,
  input_schema: t.inputSchema || { type: "object", properties: {} },
}));

const results = [];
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
      system:
        "You are Stockroom's generative-UI sales assistant. Pick the single best tool (and associated MCP App widget) for the user's intent.",
      tools,
      messages: [{ role: "user", content: item.prompt }],
    }),
  });
  const data = await res.json();
  const block = Array.isArray(data.content)
    ? data.content.find((b) => b.type === "tool_use")
    : null;
  const chosenTool = block ? block.name : null;
  results.push({
    id: item.id,
    intent: item.intent,
    expectedTool: item.expectedTool,
    expectedWidget: item.expectedWidget,
    chosenTool,
    pass: chosenTool === item.expectedTool,
  });
}

const passed = results.filter((r) => r.pass).length;
console.log(`Dashboard 20-prompt eval: ${passed}/${results.length} passed`);
fs.writeFileSync(
  path.join(__dirname, "dashboard-results-latest.json"),
  JSON.stringify({ model: MODEL, url: EVAL_MCP_URL, passed, total: results.length, results }, null, 2),
);
