import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        outboundService: "oauth-upstream",
        workers: [{
          name: "oauth-upstream",
          modules: true,
          scriptPath: "./test/oauth-upstream.js",
        }],
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
