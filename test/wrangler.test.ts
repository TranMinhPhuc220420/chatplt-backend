import { readFile } from "node:fs/promises";
import path from "node:path";
import { expect, test } from "vitest";

const raw = await readFile(path.join(import.meta.dirname, "../wrangler.jsonc"), "utf8");
// Line comments only (the file uses no block comments and no "//" inside strings).
const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, "")) as { compatibility_date: string; compatibility_flags?: string[] };

// The Stop button aborts the frontend's fetch to this Worker; handleChat passes
// request.signal to the embedding call and streamText. request.signal only fires on a
// client disconnect with enable_request_signal, which is the default from 2026-11-17
// (workerd warns when the flag is set on a later date, so it is not listed).
test("request.signal fires on client disconnect (Stop cancels the LLM call)", () => {
  expect(config.compatibility_date >= "2026-11-17" || config.compatibility_flags?.includes("enable_request_signal")).toBe(true);
  expect(config.compatibility_flags ?? []).not.toContain("disable_request_signal");
});

test("EMBEDDING_DIMS matches the vector(768) schema", async () => {
  const vars = (config as unknown as { vars: Record<string, string> }).vars;
  expect(vars.EMBEDDING_DIMS).toBe("768");
});
