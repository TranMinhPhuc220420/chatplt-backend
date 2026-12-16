import { callRpc, type Db } from "./db";
import type { Config } from "./env";

/** `ok`, or the window that refused the request. */
export type RateLimitResult = "ok" | "ip_10m" | "ip_day" | "global_day";
const RESULTS: readonly string[] = ["ok", "ip_10m", "ip_day", "global_day"];

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Counts this request against the per-IP (10 min, UTC day) and global (UTC day)
 * windows in one RPC (`hit_rate_limits`, migration 0005): one subrequest, one
 * transaction. A request refused by an IP window is not counted globally. The IP is
 * sent only as a salted SHA-256.
 */
export async function checkRateLimits(db: Db, ip: string, config: Config, now: Date): Promise<RateLimitResult> {
  const result = await callRpc<unknown>(db, "hit_rate_limits", {
    p_ip_hash: await sha256Hex(`${config.rlSalt}:${ip}`),
    p_now: now.toISOString(),
    p_ip_10m_limit: config.rlIp10m,
    p_ip_day_limit: config.rlIpDay,
    p_global_day_limit: config.rlGlobalDay,
  });
  if (typeof result !== "string" || !RESULTS.includes(result)) throw new Error("rpc hit_rate_limits returned an unexpected value");
  return result as RateLimitResult;
}
