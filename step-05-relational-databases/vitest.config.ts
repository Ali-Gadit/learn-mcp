import { builtinModules } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
