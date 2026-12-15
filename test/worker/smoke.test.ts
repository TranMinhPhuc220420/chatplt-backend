import { env, exports } from "cloudflare:workers";
import { expect, test } from "vitest";

// Runs inside workerd with the real bundle: proves the Worker and its dependencies
// load on the Workers runtime. Network-facing paths are covered by the Node tests.
test("healthz responds on the Workers runtime", async () => {
  const res = await exports.default.fetch("https://backend/healthz");
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
});

test("an invalid chat body is rejected before any network call", async () => {
  const res = await exports.default.fetch("https://backend/chat", { method: "POST", body: "{nope" });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "bad_request" });
});

test("wrangler vars are loaded", () => {
  expect((env as unknown as Record<string, string>).ENABLED_MODELS).toBe("gemini");
});
