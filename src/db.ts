import { createClient } from "@supabase/supabase-js";
import type { Config } from "./env";

/** The slice of the Supabase client this Worker uses: RPC calls only. */
export interface Db {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>;
}

export function createDb(config: Config): Db {
  return createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  }) as unknown as Db;
}

/** Throws a plain Error (no PostgREST details reach the client). */
export async function callRpc<T>(db: Db, fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await db.rpc(fn, args);
  if (error) throw new Error(`rpc ${fn} failed: ${(error as { message?: string }).message ?? "unknown"}`);
  return data as T;
}
