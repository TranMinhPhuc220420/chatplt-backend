import { describe, expect, test } from "vitest";
import { readConfig } from "../src/env";
import { resolveModel } from "../src/models";
import { testEnv } from "./helpers";

const modelId = (m: unknown) => (m as { modelId: string }).modelId;
const provider = (m: unknown) => (m as { provider: string }).provider;

describe("resolveModel", () => {
  test("a disabled alias falls back to the default model", () => {
    const r = resolveModel("claude", readConfig(testEnv()));
    expect(r.alias).toBe("gemini");
    expect(modelId(r.model)).toBe("gemini-x");
  });

  test("undefined and unknown aliases use the default", () => {
    const config = readConfig(testEnv());
    expect(resolveModel(undefined, config).alias).toBe("gemini");
    expect(resolveModel("llama", config).alias).toBe("gemini");
  });

  test("gemini maps to MODEL_GEMINI on the Google provider", () => {
    const r = resolveModel("gemini", readConfig(testEnv()));
    expect(modelId(r.model)).toBe("gemini-x");
    expect(provider(r.model)).toMatch(/google/);
  });

  test("enabling claude without ANTHROPIC_API_KEY throws", () => {
    const config = readConfig(testEnv({ ENABLED_MODELS: "gemini,claude" }));
    expect(() => resolveModel("claude", config)).toThrow(/config: ANTHROPIC_API_KEY/);
  });

  test("enabled claude with a key resolves to Anthropic", () => {
    const r = resolveModel("claude", readConfig(testEnv({ ENABLED_MODELS: "gemini,claude", ANTHROPIC_API_KEY: "k" })));
    expect(r.alias).toBe("claude");
    expect(modelId(r.model)).toBe("claude-x");
    expect(provider(r.model)).toMatch(/anthropic/);
  });

  test("enabled gpt with a key resolves to OpenAI", () => {
    const r = resolveModel("gpt", readConfig(testEnv({ ENABLED_MODELS: "gemini,gpt", OPENAI_API_KEY: "k" })));
    expect(r.alias).toBe("gpt");
    expect(modelId(r.model)).toBe("gpt-x");
    expect(provider(r.model)).toMatch(/openai/);
  });
});
