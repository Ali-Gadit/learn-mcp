#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const promptsPath = path.join(__dirname, "prompts.json");
const prompts = JSON.parse(fs.readFileSync(promptsPath, "utf8"));

if (!Array.isArray(prompts) || prompts.length !== 25) {
  console.error(`Expected exactly 25 prompts in evals/prompts.json, found ${prompts.length}`);
  process.exit(1);
}

for (const item of prompts) {
  if (
    !item.id ||
    !item.prompt ||
    !item.expectedTool ||
    !["staff", "manager"].includes(item.role) ||
    !["read", "write"].includes(item.mode)
  ) {
    console.error(`Invalid eval entry: ${JSON.stringify(item)}`);
    process.exit(1);
  }
}

const byTool = new Map();
const widgets = new Set();
for (const p of prompts) {
  byTool.set(p.expectedTool, (byTool.get(p.expectedTool) ?? 0) + 1);
  if (p.expectedWidget) widgets.add(p.expectedWidget);
}

console.log(
  `Validated ${prompts.length} prompts (${prompts.filter((p) => p.role === "staff").length} staff, ${prompts.filter((p) => p.role === "manager").length} manager; ${byTool.size} unique tools; ${widgets.size} widgets).`,
);

if (process.argv.includes("--validate-only")) {
  console.log("--validate-only passed.");
  process.exit(0);
}

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
if (!ANTHROPIC_API_KEY) {
  console.log(
    "ANTHROPIC_API_KEY not set — offline schema validation passed; run cross-client evals manually in claude.ai and ChatGPT.",
  );
  process.exit(0);
}
