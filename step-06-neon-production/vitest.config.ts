import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Load CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from git-ignored .dev.vars
// into process.env so @cloudflare/vitest-plugin binds Hyperdrive cleanly to step-06-dev.
const devVarsPath = resolve(process.cwd(), ".dev.vars");
if (
  existsSync(devVarsPath) &&
  !process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
) {
  for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key === "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE") {
      process.env[key] = trimmed.slice(eq + 1).trim();
    }
  }
}

const externalBuiltins = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  "pg-native",
  "cloudflare:sockets",
  "cloudflare:workers",
];

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    testTimeout: 60000,
    hookTimeout: 60000,
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          rolldownOptions: {
            external: externalBuiltins,
          },
        },
      },
    },
  },
});
