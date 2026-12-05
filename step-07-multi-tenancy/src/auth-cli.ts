import { createBetterAuth } from "./auth-config";

// D1-shaped empty stub for `npx auth generate` so Kysely's D1SqliteIntrospector
// sees an empty database and emits the complete CREATE TABLE migration SQL.
const emptyStmt = {
  bind: () => emptyStmt,
  all: async () => ({ results: [], success: true, meta: {} }),
  raw: async () => [],
  run: async () => ({ results: [], success: true, meta: { changes: 0 } }),
  first: async () => null,
};

const dummyD1 = {
  prepare: () => emptyStmt,
  batch: async () => [],
  exec: async () => ({ count: 0, duration: 0 }),
  dump: async () => new ArrayBuffer(0),
} as unknown as D1Database;

export const auth = createBetterAuth({
  database: dummyD1,
  secret: "cli-schema-generation-placeholder-secret-32chars",
  baseURL: "https://learn-mcp-step-07.codeverseinnovation.workers.dev",
});
