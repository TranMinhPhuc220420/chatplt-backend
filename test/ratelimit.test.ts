import { expect, test, vi } from "vitest";
import { readConfig } from "../src/env";
import { checkRateLimits } from "../src/ratelimit";
import { testEnv } from "./helpers";

function fakeDb(results: boolean[]) {
  const rpc = vi.fn(async (_fn: string, _args: Record<string, unknown>) => ({ data: results.shift() ?? true, error: null }));
  return { db: { rpc }, rpc };
}

const config = readConfig(testEnv());
const now = new Date("2026-12-15T10:17:42Z");

test("checks the per-IP windows then the global window", async () => {
  const { db, rpc } = fakeDb([true, true, true]);
  expect(await checkRateLimits(db, "203.0.113.7", config, now)).toBe(true);
  const calls = rpc.mock.calls.map(([fn, args]) => ({ fn, ...args }) as { fn: string } & Record<string, unknown>);
  expect(calls.map((c) => c.fn)).toEqual(["hit_rate_limit", "hit_rate_limit", "hit_rate_limit"]);
  expect(calls[0]).toMatchObject({ p_window_start: "2026-12-15T10:10:00.000Z", p_limit: 10 });
  expect(calls[0]!.p_key).toMatch(/^ip:[0-9a-f]{64}:10m$/);
  expect(calls[1]).toMatchObject({ p_window_start: "2026-12-15T00:00:00.000Z", p_limit: 50 });
  expect(calls[1]!.p_key).toMatch(/^ip:[0-9a-f]{64}:day$/);
  expect(calls[2]).toMatchObject({ p_key: "global:day", p_window_start: "2026-12-15T00:00:00.000Z", p_limit: 500 });
});

test("never sends the raw IP", async () => {
  const { db, rpc } = fakeDb([]);
  await checkRateLimits(db, "203.0.113.7", config, now);
  expect(JSON.stringify(rpc.mock.calls)).not.toContain("203.0.113.7");
});

test("the hash depends on the salt", async () => {
  const a = fakeDb([]);
  const b = fakeDb([]);
  await checkRateLimits(a.db, "1.1.1.1", config, now);
  await checkRateLimits(b.db, "1.1.1.1", readConfig(testEnv({ RL_SALT: "other" })), now);
  expect(a.rpc.mock.calls[0]![1].p_key).not.toBe(b.rpc.mock.calls[0]![1].p_key);
});

test("stops at the first window that refuses", async () => {
  const { db, rpc } = fakeDb([true, false]);
  expect(await checkRateLimits(db, "1.1.1.1", config, now)).toBe(false);
  expect(rpc).toHaveBeenCalledTimes(2);
});

test("an rpc error throws", async () => {
  const db = { rpc: vi.fn(async () => ({ data: null, error: { message: "down" } })) };
  await expect(checkRateLimits(db, "1.1.1.1", config, now)).rejects.toThrow();
});
