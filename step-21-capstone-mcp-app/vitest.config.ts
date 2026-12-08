import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Load both Hyperdrive local connection strings from git-ignored .dev.vars into process.env.
const devVarsPath = resolve(process.cwd(), ".dev.vars");
if (existsSync(devVarsPath)) {
  for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    if (
      key.startsWith("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_") &&
      !process.env[key]
    ) {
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

const builtinSet = new Set(externalBuiltins);

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  test: {
    fileParallelism: false,
    testTimeout: 120000,
    hookTimeout: 60000,
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["pg"],
          esbuildOptions: {
            plugins: [
              {
                name: "external-node-builtins",
                setup(build) {
                  build.onResolve({ filter: /.*/ }, (args) => {
                    if (builtinSet.has(args.path)) {
                      return { path: args.path, external: true };
                    }
                    return undefined;
                  });
                },
              },
            ],
          },
        },
      },
    },
  },
});
