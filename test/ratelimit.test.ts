import { expect, test, vi } from "vitest";
import { readConfig } from "../src/env";
import { checkRateLimits } from "../src/ratelimit";
import { testEnv } from "./helpers";

function fakeDb(result: unknown = "ok") {
  const rpc = vi.fn(async (_fn: string, _args: Record<string, unknown>) => ({ data: result, error: null }));
  return { db: { rpc }, rpc };
}

const config = readConfig(testEnv());
const now = new Date("2026-12-15T10:17:42Z");

test("one RPC carries every window's limit and the hashed IP", async () => {
  const { db, rpc } = fakeDb("ok");
  expect(await checkRateLimits(db, "203.0.113.7", config, now)).toBe("ok");
  expect(rpc).toHaveBeenCalledTimes(1);
  const [fn, args] = rpc.mock.calls[0]!;
  expect(fn).toBe("hit_rate_limits");
  expect(args).toMatchObject({ p_now: "2026-12-15T10:17:42.000Z", p_ip_10m_limit: 10, p_ip_day_limit: 50, p_global_day_limit: 500 });
  expect(args.p_ip_hash).toMatch(/^[0-9a-f]{64}$/);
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
  expect(a.rpc.mock.calls[0]![1].p_ip_hash).not.toBe(b.rpc.mock.calls[0]![1].p_ip_hash);
});

test.each(["ip_10m", "ip_day", "global_day"] as const)("returns the refusing window %s", async (window) => {
  expect(await checkRateLimits(fakeDb(window).db, "1.1.1.1", config, now)).toBe(window);
});

test("an unexpected value throws instead of letting the request through", async () => {
  await expect(checkRateLimits(fakeDb(true).db, "1.1.1.1", config, now)).rejects.toThrow(/unexpected/);
  await expect(checkRateLimits(fakeDb(null).db, "1.1.1.1", config, now)).rejects.toThrow(/unexpected/);
});

test("an rpc error throws", async () => {
  const db = { rpc: vi.fn(async () => ({ data: null, error: { message: "down" } })) };
  await expect(checkRateLimits(db, "1.1.1.1", config, now)).rejects.toThrow();
});
