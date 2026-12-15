import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      // Pure logic, scripts and the chat handler with injected fakes: plain Node.
      { test: { name: "node", include: ["test/**/*.test.ts"], exclude: ["test/worker/**"] } },
      // Smoke tests inside workerd to prove the bundle runs on the Workers runtime.
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // The AI binding is remote-only; tests must not need a Cloudflare account.
            remoteBindings: false,
            miniflare: {
              bindings: {
                SUPABASE_URL: "http://supabase.test",
                SUPABASE_SERVICE_ROLE_KEY: "test",
                GEMINI_API_KEY: "test",
                RL_SALT: "test",
              },
            },
          }),
        ],
        test: { name: "worker", include: ["test/worker/**/*.test.ts"] },
      },
    ],
  },
});
