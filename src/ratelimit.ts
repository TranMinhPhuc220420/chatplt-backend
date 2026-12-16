import { callRpc, type Db } from "./db";
import type { Config } from "./env";

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function floorTo(now: Date, ms: number): string {
  return new Date(Math.floor(now.getTime() / ms) * ms).toISOString();
}

/**
 * Counts this request against the per-IP (10 min, day) and global (day) windows.
 * Returns false as soon as one window is over its limit. The IP is stored only as a
 * salted SHA-256.
 */
export async function checkRateLimits(db: Db, ip: string, config: Config, now: Date): Promise<boolean> {
  const h = await sha256Hex(`${config.rlSalt}:${ip}`);
  const day = floorTo(now, 24 * 60 * 60 * 1000);
  const windows = [
    { p_key: `ip:${h}:10m`, p_window_start: floorTo(now, 10 * 60 * 1000), p_limit: config.rlIp10m },
    { p_key: `ip:${h}:day`, p_window_start: day, p_limit: config.rlIpDay },
    { p_key: "global:day", p_window_start: day, p_limit: config.rlGlobalDay },
  ];
  for (const w of windows) {
    if (!(await callRpc<boolean>(db, "hit_rate_limit", w))) return false;
  }
  return true;
}
