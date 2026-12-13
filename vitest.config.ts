import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Every test runs inside workerd. The `isolate` environment from wrangler.jsonc
// provides a real Worker Loader; the QuickJS backend needs no bindings.
export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc", environment: "isolate" },
      miniflare: { bindings: { AUTH_TOKEN: "test-token-not-a-real-secret" } },
    }),
  ],
});
