import type { Env } from "../src/env";

export function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    AI: {} as Ai,
    SUPABASE_URL: "http://supabase.test",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    GEMINI_API_KEY: "gem",
    MODEL_CLAUDE: "claude-x",
    MODEL_GEMINI: "gemini-x",
    MODEL_GPT: "gpt-x",
    ENABLED_MODELS: "gemini",
    DEFAULT_MODEL: "gemini",
    EMBEDDING_MODEL: "gemini-embedding-001",
    EMBEDDING_DIMS: "768",
    SITE_URL: "https://site.test/",
    COLLECTION_SLUG: "about-me",
    RETRIEVAL_TOP_K: "8",
    RETRIEVAL_MIN_SCORE: "0.5",
    RL_IP_10M: "10",
    RL_IP_DAY: "50",
    RL_GLOBAL_DAY: "500",
    RL_SALT: "salt",
    ...overrides,
  };
}
