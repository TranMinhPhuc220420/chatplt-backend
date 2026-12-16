import { expect, test } from "vitest";
import worker from "../src/index";
import { testEnv } from "./helpers";

const ctx = {} as ExecutionContext;

test("GET /healthz is ok", async () => {
  const res = await worker.fetch(new Request("https://backend/healthz"), testEnv(), ctx);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
});

test("unknown routes are 404 and GET /chat is 405", async () => {
  expect((await worker.fetch(new Request("https://backend/nope"), testEnv(), ctx)).status).toBe(404);
  expect((await worker.fetch(new Request("https://backend/chat"), testEnv(), ctx)).status).toBe(405);
});
