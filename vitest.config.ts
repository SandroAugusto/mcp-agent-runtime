import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        // Node, with a fake Worker Loader. Fast; covers protocol, auth and host logic.
        test: { name: "unit", include: ["test/*.test.ts"] },
      },
      {
        // workerd through wrangler, with real isolates.
        test: {
          name: "runtime",
          include: ["test/runtime/**/*.test.ts"],
          testTimeout: 20_000,
          hookTimeout: 60_000,
          env: { CLOUDFLARE_CF_FETCH_ENABLED: "false", WRANGLER_SEND_METRICS: "false" },
        },
      },
    ],
  },
});
