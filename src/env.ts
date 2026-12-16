/** Bindings and variables of the Worker (wrangler.jsonc vars + secrets). */
export interface Env {
  AI: Ai;
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  GEMINI_API_KEY: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  MODEL_CLAUDE: string;
  MODEL_GEMINI: string;
  MODEL_GPT: string;
  ENABLED_MODELS: string;
  DEFAULT_MODEL: string;
  EMBEDDING_MODEL: string;
  EMBEDDING_DIMS: string;
  SITE_URL: string;
  COLLECTION_SLUG: string;
  RETRIEVAL_TOP_K: string;
  RETRIEVAL_MIN_SCORE: string;
  RL_IP_10M: string;
  RL_IP_DAY: string;
  RL_GLOBAL_DAY: string;
  RL_SALT: string;
}

/** `chunks.embedding` is `vector(768)` (migration 0001). Another size needs a schema migration. */
export const SCHEMA_EMBEDDING_DIMS = 768;

export const MODEL_ALIASES = ["claude", "gemini", "gpt"] as const;
export type ModelAlias = (typeof MODEL_ALIASES)[number];

export function isModelAlias(value: unknown): value is ModelAlias {
  return MODEL_ALIASES.includes(value as ModelAlias);
}

export interface Config {
  supabaseUrl: string;
  supabaseServiceRoleKey: string;
  geminiApiKey: string;
  anthropicApiKey?: string;
  openaiApiKey?: string;
  modelClaude: string;
  modelGemini: string;
  modelGpt: string;
  enabledModels: ModelAlias[];
  defaultModel: ModelAlias;
  embeddingModel: string;
  embeddingDims: number;
  siteUrl: string;
  collectionSlug: string;
  retrievalTopK: number;
  retrievalMinScore: number;
  rlIp10m: number;
  rlIpDay: number;
  rlGlobalDay: number;
  rlSalt: string;
}

function required(env: Env, name: keyof Env): string {
  const value = env[name];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`config: ${name}`);
  return value.trim();
}

function number(env: Env, name: keyof Env): number {
  const value = Number(required(env, name));
  if (!Number.isFinite(value)) throw new Error(`config: ${name}`);
  return value;
}

/** Parses and validates the Worker environment. Throws `config: <NAME>` on bad values. */
export function readConfig(env: Env): Config {
  const enabledModels = required(env, "ENABLED_MODELS")
    .split(",")
    .map((s) => s.trim())
    .filter(isModelAlias);
  const defaultModel = required(env, "DEFAULT_MODEL");
  if (!isModelAlias(defaultModel) || !enabledModels.includes(defaultModel)) throw new Error("config: DEFAULT_MODEL");
  const embeddingDims = number(env, "EMBEDDING_DIMS");
  if (embeddingDims !== SCHEMA_EMBEDDING_DIMS) throw new Error("config: EMBEDDING_DIMS");

  return {
    supabaseUrl: required(env, "SUPABASE_URL"),
    supabaseServiceRoleKey: required(env, "SUPABASE_SERVICE_ROLE_KEY"),
    geminiApiKey: required(env, "GEMINI_API_KEY"),
    anthropicApiKey: env.ANTHROPIC_API_KEY?.trim() || undefined,
    openaiApiKey: env.OPENAI_API_KEY?.trim() || undefined,
    modelClaude: required(env, "MODEL_CLAUDE"),
    modelGemini: required(env, "MODEL_GEMINI"),
    modelGpt: required(env, "MODEL_GPT"),
    enabledModels,
    defaultModel,
    embeddingModel: required(env, "EMBEDDING_MODEL"),
    embeddingDims,
    siteUrl: required(env, "SITE_URL").replace(/\/+$/, ""),
    collectionSlug: required(env, "COLLECTION_SLUG"),
    retrievalTopK: number(env, "RETRIEVAL_TOP_K"),
    retrievalMinScore: number(env, "RETRIEVAL_MIN_SCORE"),
    rlIp10m: number(env, "RL_IP_10M"),
    rlIpDay: number(env, "RL_IP_DAY"),
    rlGlobalDay: number(env, "RL_GLOBAL_DAY"),
    rlSalt: required(env, "RL_SALT"),
  };
}
