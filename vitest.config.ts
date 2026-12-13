import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Every test runs inside workerd, with the bindings from wrangler.jsonc.
// The Worker Loader is real, so `execute` runs in real isolates.
export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { AUTH_TOKEN: "test-token-not-a-real-secret" } },
    }),
  ],
});
