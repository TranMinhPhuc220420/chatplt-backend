import { expect, test } from "vitest";
import { readConfig } from "../src/env";
import { testEnv } from "./helpers";


test("readConfig parses numbers and enabled models", () => {
  const c = readConfig(testEnv({ ENABLED_MODELS: "gemini, claude,bogus" }));
  expect(c.enabledModels).toEqual(["gemini", "claude"]);
  expect(c.retrievalTopK).toBe(8);
  expect(c.retrievalMinScore).toBe(0.5);
  expect(c.embeddingDims).toBe(768);
  expect(c.rlIp10m).toBe(10);
  expect(c.siteUrl).toBe("https://site.test");
});

test("readConfig throws on missing GEMINI_API_KEY", () => {
  expect(() => readConfig(testEnv({ GEMINI_API_KEY: "" }))).toThrow(/config: GEMINI_API_KEY/);
});

test("readConfig throws when DEFAULT_MODEL is not enabled", () => {
  expect(() => readConfig(testEnv({ DEFAULT_MODEL: "claude" }))).toThrow(/config: DEFAULT_MODEL/);
});

test("readConfig rejects an EMBEDDING_DIMS other than the vector(768) schema", () => {
  expect(() => readConfig(testEnv({ EMBEDDING_DIMS: "1536" }))).toThrow(/config: EMBEDDING_DIMS/);
  expect(() => readConfig(testEnv({ EMBEDDING_DIMS: "abc" }))).toThrow(/config: EMBEDDING_DIMS/);
});
