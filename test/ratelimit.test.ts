import { expect, test, vi } from "vitest";
import { readConfig } from "../src/env";
import { checkRateLimits } from "../src/ratelimit";
import { testEnv } from "./helpers";

function fakeDb(result: boolean = true) {
  const rpc = vi.fn(async (_fn: string, _args: Record<string, unknown>) => ({ data: result, error: null }));
  return { db: { rpc }, rpc };
}

type Window = { key: string; window_start: string; limit: number };
const windowsOf = (rpc: ReturnType<typeof fakeDb>["rpc"]) => rpc.mock.calls[0]![1].p_windows as Window[];

const config = readConfig(testEnv());
const now = new Date("2026-12-15T10:17:42Z");

test("checks all windows in one rpc: per-IP 10 min, per-IP day, then global", async () => {
  const { db, rpc } = fakeDb(true);
  expect(await checkRateLimits(db, "203.0.113.7", config, now)).toBe(true);
  expect(rpc).toHaveBeenCalledTimes(1);
  expect(rpc.mock.calls[0]![0]).toBe("hit_rate_limits");
  const w = windowsOf(rpc);
  expect(w).toHaveLength(3);
  expect(w[0]).toMatchObject({ window_start: "2026-12-15T10:10:00.000Z", limit: 10 });
  expect(w[0]!.key).toMatch(/^ip:[0-9a-f]{64}:10m$/);
  expect(w[1]).toMatchObject({ window_start: "2026-12-15T00:00:00.000Z", limit: 50 });
  expect(w[1]!.key).toMatch(/^ip:[0-9a-f]{64}:day$/);
  expect(w[2]).toEqual({ key: "global:day", window_start: "2026-12-15T00:00:00.000Z", limit: 500 });
});

test("a refusal from the rpc means rate limited", async () => {
  const { db } = fakeDb(false);
  expect(await checkRateLimits(db, "1.1.1.1", config, now)).toBe(false);
});

test("never sends the raw IP", async () => {
  const { db, rpc } = fakeDb();
  await checkRateLimits(db, "203.0.113.7", config, now);
  expect(JSON.stringify(rpc.mock.calls)).not.toContain("203.0.113.7");
});

test("the hash depends on the salt", async () => {
  const a = fakeDb();
  const b = fakeDb();
  await checkRateLimits(a.db, "1.1.1.1", config, now);
  await checkRateLimits(b.db, "1.1.1.1", readConfig(testEnv({ RL_SALT: "other" })), now);
  expect(windowsOf(a.rpc)[0]!.key).not.toBe(windowsOf(b.rpc)[0]!.key);
});

test("an rpc error throws", async () => {
  const db = { rpc: vi.fn(async () => ({ data: null, error: { message: "down" } })) };
  await expect(checkRateLimits(db, "1.1.1.1", config, now)).rejects.toThrow();
});
