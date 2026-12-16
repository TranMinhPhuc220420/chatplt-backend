import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import { isModelAlias, type Config, type ModelAlias } from "./env";

export interface ResolvedModel {
  /** The alias actually used (reported to the client as `messageMetadata.model`). */
  alias: ModelAlias;
  model: LanguageModel;
}

function requireKey(key: string | undefined, name: string): string {
  if (!key) throw new Error(`config: ${name}`);
  return key;
}

/**
 * Maps the picker alias to a provider model. A disabled or unknown alias falls back
 * to the default model, so a choice remembered by an old browser still works.
 */
export function resolveModel(requested: string | undefined, config: Config): ResolvedModel {
  const alias: ModelAlias =
    isModelAlias(requested) && config.enabledModels.includes(requested) ? requested : config.defaultModel;

  switch (alias) {
    case "gemini":
      return { alias, model: createGoogleGenerativeAI({ apiKey: config.geminiApiKey })(config.modelGemini) };
    case "claude":
      return {
        alias,
        model: createAnthropic({ apiKey: requireKey(config.anthropicApiKey, "ANTHROPIC_API_KEY") })(config.modelClaude),
      };
    case "gpt":
      return { alias, model: createOpenAI({ apiKey: requireKey(config.openaiApiKey, "OPENAI_API_KEY") })(config.modelGpt) };
  }
}
