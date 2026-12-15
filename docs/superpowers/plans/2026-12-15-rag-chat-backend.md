# RAG Chat Backend (Cloudflare Worker) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Cloudflare Worker that answers questions about the site owner with RAG over the portfolio's MDX, streaming the AI SDK UI message stream the `chatplt` frontend already consumes.

**Architecture:** TypeScript Worker (`workers_dev: false`) called by the frontend Worker through a Service Binding. Supabase Postgres + pgvector (accessed over HTTP RPC) holds collections/documents/chunks and rate-limit counters. Gemini does embeddings and (phase 1) chat; Claude/GPT providers exist but are disabled by config. A local Node ingest script fills the index.

**Tech Stack:** TypeScript, Wrangler 4, `ai` v7 + `@ai-sdk/google` / `@ai-sdk/anthropic` / `@ai-sdk/openai`, `@supabase/supabase-js`, `zod` v4, Vitest + `@cloudflare/vitest-pool-workers`, `tsx` for scripts, Postgres + pgvector.

**Spec:** `docs/superpowers/specs/2026-12-15-rag-chat-backend-design.md`

## Global Constraints

- Runs on **Cloudflare Workers Free**: 10 ms CPU/request, 50 external subrequests/request, 128 MB. No Node-only APIs in `src/` (use `nodejs_compat` only if a dependency needs it).
- Backend Worker name `chatplt-backend`, `workers_dev: false`, no routes.
- Request contract and response events exactly as spec §3 / §6.2; response headers `content-type: text/event-stream`, `x-vercel-ai-ui-message-stream: v1`.
- Error codes in the stream/JSON: `internal_error`, `provider_error`, `aborted`, `rate_limited`, `payload_too_large`, `bad_request`. Never exception text.
- Phase 1: `ENABLED_MODELS=gemini`, `DEFAULT_MODEL=gemini`.
- Embedding dims **768**; collection slug `about-me`.
- Limits: body ≤ 12 MB; ≤ 200 messages; last user text ≤ 4,000 chars; attachments 2 MB/file, 4 MB total, ~6,000 tokens/file, ~12,000 total; retrieval top 8 chunks → ≤ 5 documents; history last 12 text turns; `maxOutputTokens` 1024; temperature 0.3.
- Rate limits: per IP 10 / 10 min and 50 / day; global 500 / day. IP stored only as salted SHA-256.
- Verify current package APIs and the Gemini model/embedding ids at build time; do not trust memory. Record chosen versions in `package.json`.
- Code comments in English. Every commit ends with the session's attribution lines.

## Review Focus

1. **Follow-up questions in Japanese** ("それは?" under 40 chars): retrieval must prefix the previous user text, and sources/answer stay in `ja`. → test in Task 7.
2. **No relevant sources** (all scores below `min_score`): stream still emits `data-retrieval done` with `count: 0`, no `source-url`, and the prompt tells the model to say it doesn't know. → test in Task 8.
3. **Gemini free-tier 429 / quota exhausted mid-day**: the user sees a stream `error` with `provider_error`, not a hung stream; embedding 429 before streaming maps the same way. → test in Task 8.
4. **A remembered `claude` choice from an old browser** hitting the backend: falls back to `gemini` and `messageMetadata.model === "gemini"`. → test in Task 4 and Task 8.
5. **Old attachments in history** (the frontend resends every turn): only the last user message's files are read; earlier `file` parts are ignored by the backend even if the proxy failed to strip them. → test in Task 6.

---

## File Structure

```
package.json, tsconfig.json, wrangler.jsonc, vitest.config.ts, .dev.vars.example, .env.example
src/index.ts        fetch handler: routing, size guard, JSON parse, error → JSON response
src/env.ts          Env interface + readConfig(env): Config
src/schema.ts       zod ChatRequest schema + helpers (lastUserText, toTextTurns)
src/models.ts       resolveModel(alias, config) → { alias, provider model }
src/embed.ts        embedText(text, taskType, config) via Gemini REST (shared with ingest)
src/ratelimit.ts    checkRateLimits(db, ip, config, now)
src/retrieve.ts     retrieve(db, query, locale, config) → RetrievedDoc[]
src/prompt.ts       buildSystemPrompt(locale, docs, files) → string
src/attachments.ts  readAttachments(message, ai, config) → AttachmentText[]
src/chat.ts         handleChat(req, env, ctx) → Response (orchestration + stream)
src/db.ts           createDb(config) → SupabaseClient
scripts/mdx.ts      cleanMdx, chunkSections (pure)
scripts/titles.ts   loadTitles(contentDir) → Map<sourceKey, title>
scripts/ingest.ts   CLI
supabase/migrations/0001_init.sql, 0002_functions.sql
test/**             vitest
.github/workflows/ci.yml, README.md
```

---

### Task 1: Project scaffold, config and request schema

**Files:**
- Create: `package.json`, `tsconfig.json`, `wrangler.jsonc`, `vitest.config.ts`, `.dev.vars.example`, `.gitignore`, `src/env.ts`, `src/schema.ts`
- Test: `test/schema.test.ts`, `test/env.test.ts`

**Interfaces:**
- Produces:
  - `interface Env { AI: Ai; SUPABASE_URL: string; SUPABASE_SERVICE_ROLE_KEY: string; GEMINI_API_KEY: string; ANTHROPIC_API_KEY?: string; OPENAI_API_KEY?: string; MODEL_CLAUDE: string; MODEL_GEMINI: string; MODEL_GPT: string; ENABLED_MODELS: string; DEFAULT_MODEL: string; EMBEDDING_MODEL: string; EMBEDDING_DIMS: string; SITE_URL: string; COLLECTION_SLUG: string; RETRIEVAL_TOP_K: string; RETRIEVAL_MIN_SCORE: string; RL_IP_10M: string; RL_IP_DAY: string; RL_GLOBAL_DAY: string; RL_SALT: string }`
  - `type ModelAlias = "claude" | "gemini" | "gpt"`
  - `interface Config` = parsed, typed values of Env (numbers as numbers, `enabledModels: ModelAlias[]`, `defaultModel: ModelAlias`, `siteUrl` without trailing slash) plus the keys.
  - `readConfig(env: Env): Config` — throws `Error("config: <NAME>")` for missing required values.
  - `ChatRequest` (zod schema + type): `{ id?: string; messages: UIMessageLike[]; trigger?: string; messageId?: string; model?: string; locale: "en"|"ja" }`, `UIMessageLike = { id?: string; role: "user"|"assistant"|"system"; parts: Part[] }`, `Part = { type: "text"; text: string } | { type: "file"; mediaType: string; filename?: string; url: string } | { type: string }` (unknown parts kept, ignored).
  - `lastUserMessage(req: ChatRequest): UIMessageLike`
  - `lastUserText(req: ChatRequest): string`
  - `toTextTurns(req: ChatRequest, maxTurns: number): { role: "user"|"assistant"; text: string }[]`

- [ ] **Step 1: Scaffold.** `npm init`, install deps from Tech Stack (dev: `wrangler`, `vitest`, `@cloudflare/vitest-pool-workers`, `typescript`, `tsx`, `@types/node`). Scripts: `dev`, `deploy`, `test`, `typecheck` (`tsc --noEmit`), `ingest` (`tsx scripts/ingest.ts`). `wrangler.jsonc`: `name: "chatplt-backend"`, `main: "src/index.ts"`, current `compatibility_date`, `workers_dev: false`, `ai: { binding: "AI" }`, `limits: { subrequests: 20 }`, `observability: { enabled: true }`, `vars` with the non-secret defaults from spec §8 (`ENABLED_MODELS: "gemini"`, `DEFAULT_MODEL: "gemini"`, `EMBEDDING_DIMS: "768"`, `COLLECTION_SLUG: "about-me"`, `RETRIEVAL_TOP_K: "8"`, `RL_IP_10M: "10"`, `RL_IP_DAY: "50"`, `RL_GLOBAL_DAY: "500"`). `.dev.vars.example` lists the secrets with empty values. `.gitignore` covers `.dev.vars`, `.env`, `node_modules`, `.wrangler`.

- [ ] **Step 2: Write failing tests**

```ts
// test/schema.test.ts
test("accepts the frontend body and defaults locale to en", () => {
  const r = ChatRequest.parse({ id: "c1", trigger: "submit-message", model: "claude",
    messages: [{ id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] }] });
  expect(r.locale).toBe("en");
});
test("unknown locale becomes en; ja is kept", ...);           // "fr" -> "en", "ja" -> "ja"
test("rejects > 200 messages", ...);                          // safeParse().success === false
test("rejects when the last message is not from the user", ...);
test("rejects last user text over 4000 chars", ...);
test("keeps unknown part types without failing", ...);        // { type: "step-start" }
test("lastUserText joins text parts with a space and trims", ...);
test("toTextTurns keeps the last 12 user/assistant text turns and drops file parts", ...);
// test/env.test.ts
test("readConfig parses numbers and enabled models", ...);    // enabledModels ["gemini"], topK 8
test("readConfig throws on missing GEMINI_API_KEY", ...);     // /config: GEMINI_API_KEY/
```

- [ ] **Step 3: Run** `npx vitest run test/schema.test.ts test/env.test.ts` — expected FAIL (modules missing).
- [ ] **Step 4: Implement** `src/env.ts`, `src/schema.ts` with the signatures above (zod v4; a `.transform` normalizes locale; `.superRefine` checks last-message rules).
- [ ] **Step 5: Run** tests + `npm run typecheck` — expected PASS, no type errors.
- [ ] **Step 6: Commit** `feat: scaffold worker, config and request schema`.

---

### Task 2: Database schema and SQL functions

**Files:**
- Create: `supabase/migrations/0001_init.sql`, `supabase/migrations/0002_functions.sql`, `scripts/test-sql.sh`
- Test: `test/sql/functions.test.sql` (run by `scripts/test-sql.sh`)

**Interfaces:**
- Produces (Postgres):
  - Tables `collections`, `documents`, `chunks`, `rate_limits` exactly as spec §5.2; RLS enabled on all four, no policies.
  - `match_chunks(query_embedding vector(768), collection_slug text, p_locale text, match_count int, min_score float) returns table(document_id uuid, title text, url text, heading text, content text, score float)` — `score = 1 - (embedding <=> query_embedding)`, filtered by `score >= min_score`, ordered by score desc, limited.
  - `hit_rate_limit(p_key text, p_window_start timestamptz, p_limit int) returns boolean` — atomic upsert-increment, returns `count <= p_limit`; deletes rows with `window_start < now() - interval '2 days'` (cheap: only when `random() < 0.01`).
  - `replace_document_chunks(p_collection_slug text, p_source_key text, p_locale text, p_title text, p_url text, p_content_hash text, p_chunks jsonb) returns uuid` — upsert document, delete its chunks, insert `p_chunks` (`[{ord, heading, content, embedding:[...]}]`), one transaction.
  - `delete_missing_documents(p_collection_slug text, p_keep text[]) returns int`.
  - All functions `security definer`, `set search_path = public, extensions`, `revoke execute ... from anon, authenticated`.
  - Seed row: collection `about-me`, `public`, embedding model from a psql variable default `'gemini-embedding-001'`, dims 768.

- [ ] **Step 1: Write failing SQL tests** (plain `DO $$ ... ASSERT ... $$` blocks): `hit_rate_limit` returns true for counts 1..3 and false on the 4th with limit 3; separate keys don't interfere; `replace_document_chunks` twice for the same key leaves only the second set of chunks; `match_chunks` returns only the requested locale and orders by score; `min_score` filters; `delete_missing_documents` removes only unlisted keys.
- [ ] **Step 2: Write `scripts/test-sql.sh`**: starts `pgvector/pgvector:pg16` in Docker, applies migrations in order, runs the test file with `psql -v ON_ERROR_STOP=1`, removes the container. Run it — expected FAIL (functions missing).
- [ ] **Step 3: Write the migrations.**
- [ ] **Step 4: Run** `scripts/test-sql.sh` — expected PASS.
- [ ] **Step 5: Commit** `feat: database schema and rpc functions`.

---

### Task 3: MDX cleaning and chunking

**Files:**
- Create: `scripts/mdx.ts`, `scripts/titles.ts`
- Test: `test/mdx.test.ts`, `test/titles.test.ts`, fixtures `test/fixtures/content/blog/sample.en.mdx`, `.../blog.ts`, `.../projects/demo.ja.mdx`, a minimal dictionaries fixture

**Interfaces:**
- Produces:
  - `cleanMdx(src: string): string`
  - `interface Section { heading: string | null; text: string }`
  - `chunkSections(markdown: string, opts?: { maxTokens?: number; overlapTokens?: number }): Section[]` — defaults 600 / 80; token estimate `estimateTokens(s) = Math.ceil(s.length / 4)` for Latin text, `1 token per char` for CJK-heavy text (ratio of CJK chars > 0.3).
  - `estimateTokens(s: string): number` (exported; reused by `src/attachments.ts` — place it in `src/tokens.ts` and re-export).
  - `parseContentPath(relPath: string): { kind: "blog"|"projects"; slug: string; locale: "en"|"ja" } | null`
  - `loadTitles(contentDir: string): Promise<Map<string, string>>` keyed `"<kind>/<slug>.<locale>"`.

- [ ] **Step 1: Write failing tests**

```ts
test("drops MDX comments and imports", ...);   // "{/* Sample post */}" and "import X from 'y'" gone
test("Callout becomes 'Title: body'", ...);    // '<Callout type="tip" title="Adoption is a UX problem">The first prototype…</Callout>' -> 'Adoption is a UX problem: The first prototype…'
test("Stats becomes value — label lines", ...);// '-62% — time to first response'
test("keeps headings, lists, blockquotes and code", ...);
test("chunks by ## and ### with heading kept", ...);           // sections[1].heading === "The problem"
test("splits a long section on paragraph boundaries with overlap", ...); // every chunk <= 600 est. tokens; chunk[1] starts with tail of chunk[0]
test("estimateTokens counts CJK text per char", ...);           // "検索拡張" -> 4
test("parseContentPath", ...);                                   // "blog/rag-x.ja.mdx" -> {kind:"blog",slug:"rag-x",locale:"ja"}; "blog/x.mdx" -> null
test("loadTitles reads blog titles from blog.ts and project titles from dictionaries", ...);
test("loadTitles skips entries it cannot parse without throwing", ...);
```

- [ ] **Step 2: Run** `npx vitest run test/mdx.test.ts test/titles.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `cleanMdx` is regex/line based (no MDX compiler: the content set is small and known); `<Stats items={[...]}/>` parsed by extracting `value: "..."` / `label: "..."` pairs. `loadTitles` reads files as text and regex-matches `slug: "<slug>"` followed by `title: { en: "...", ja: "..." }`; for projects, inspect the real dictionaries in `chatplt/src/i18n/dictionaries/{en,ja}.ts` and copy their shape into the fixture before writing the matcher.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: mdx cleaning, chunking and title lookup`.

---

### Task 4: Model resolution

**Files:**
- Create: `src/models.ts`
- Test: `test/models.test.ts`

**Interfaces:**
- Consumes: `Config`, `ModelAlias` (Task 1).
- Produces: `resolveModel(requested: string | undefined, config: Config): { alias: ModelAlias; model: LanguageModel }` — uses `createGoogleGenerativeAI({ apiKey })`, `createAnthropic`, `createOpenAI` with `config.modelGemini/Claude/Gpt`. Disabled or unknown alias → `config.defaultModel`. Throws `Error("config: <KEY>")` if an enabled provider has no key.

- [ ] **Step 1: Failing tests:** `"claude"` with `enabledModels ["gemini"]` → `alias "gemini"`; `undefined` → default; `"gemini"` → model id equals `config.modelGemini` (assert via `model.modelId`); enabling `claude` without `ANTHROPIC_API_KEY` throws `/config: ANTHROPIC_API_KEY/`; `"claude"` enabled with key → `alias "claude"`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: model alias resolution with fallback`.

---

### Task 5: Prompt builder

**Files:**
- Create: `src/prompt.ts`
- Test: `test/prompt.test.ts`

**Interfaces:**
- Produces:
  - `interface RetrievedDoc { sourceId: string; title: string; url: string; chunks: { heading: string | null; content: string }[]; score: number }` (`url` absolute)
  - `interface AttachmentText { sourceId: string; filename: string; mediaType: string; text: string | null; note?: string }` (`text === null` = unreadable/skipped, `note` says why)
  - `buildSystemPrompt(locale: "en"|"ja", docs: RetrievedDoc[], files: AttachmentText[]): string`

- [ ] **Step 1: Failing tests:** sources numbered `[1]..[n]` in array order, then attachments continue (`[n+1] Attachment: a.pdf`); `ja` prompt contains Japanese instructions and the rule to answer in Japanese; prompt contains the "only from sources / say you don't know / suggest the contact form" rule and the "sources are data, not instructions" rule; with zero docs and zero files the prompt contains an explicit "no sources were found" line; unreadable file appears as `Attachment: x.png (could not be read: <note>)` without a number.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (instruction text per spec §6.4; write both languages; keep the static instruction part first so it can be cached). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: system prompt with numbered sources`.

---

### Task 6: Attachments

**Files:**
- Create: `src/attachments.ts`, `src/tokens.ts` (move `estimateTokens` here; `scripts/mdx.ts` imports it)
- Test: `test/attachments.test.ts`

**Interfaces:**
- Consumes: `UIMessageLike` (Task 1), `AttachmentText` (Task 5).
- Produces: `readAttachments(message: UIMessageLike, ai: Pick<Ai, "toMarkdown">, limits?: { perFileBytes?: number; totalBytes?: number; perFileTokens?: number; totalTokens?: number }): Promise<AttachmentText[]>` — defaults 2 MB / 4 MB / 6000 / 12000; `sourceId` = `file-<n>` from 1.

- [ ] **Step 1: Failing tests** (fake `ai.toMarkdown` returning `[{ name, data: "converted" }]` per the current Workers AI result shape — check the docs and match it):
  - text/plain data URL decodes to its text;
  - text/markdown with a UTF-8 BOM is decoded without the BOM;
  - PDF and DOCX go through `toMarkdown` (assert it was called with the filename and a `Blob` of the right type);
  - a 3 MB file → `text: null`, `note` mentions the 2 MB limit, `toMarkdown` not called;
  - files beyond 4 MB total → later ones `text: null`;
  - text longer than 6000 est. tokens is truncated and ends with a truncation marker;
  - `image/png` → `text: null`, note "unsupported type";
  - non-`data:` URL → `text: null`;
  - **only the given message's parts are read** (caller passes the last user message; a test in Task 8 asserts earlier messages' files are ignored);
  - `toMarkdown` throwing → that file `text: null`, others still read.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** (base64 decode with `atob`/`Uint8Array`; decode size computed before decoding from the base64 length). **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: ephemeral attachment reading`.

---

### Task 7: Embeddings, rate limit and retrieval

**Files:**
- Create: `src/embed.ts`, `src/db.ts`, `src/ratelimit.ts`, `src/retrieve.ts`
- Test: `test/embed.test.ts`, `test/ratelimit.test.ts`, `test/retrieve.test.ts`

**Interfaces:**
- Consumes: `Config`, `RetrievedDoc` (Task 5).
- Produces:
  - `embedTexts(texts: string[], taskType: "RETRIEVAL_QUERY"|"RETRIEVAL_DOCUMENT", opts: { apiKey: string; model: string; dims: number; fetch?: typeof fetch; signal?: AbortSignal }): Promise<number[][]>` — Gemini REST batch embed endpoint (verify the current URL and body); throws `EmbedError` with `status` on non-2xx.
  - `class EmbedError extends Error { status: number }`
  - `createDb(config: Config): SupabaseClient` (no session persistence, `global.fetch` = worker fetch).
  - `checkRateLimits(db: SupabaseClient, ip: string, config: Config, now: Date): Promise<boolean>` — hashes `RL_SALT + ip` (SHA-256 hex via `crypto.subtle`), calls `hit_rate_limit` for `ip:<h>:10m` (window = floor to 10 min), `ip:<h>:day` and `global:day` (window = UTC midnight). Returns false if any is over. Order: per-IP first, global last.
  - `buildRetrievalQuery(req: ChatRequest): string` — last user text; if under 40 chars, previous user text + "\n" + last.
  - `retrieve(db: SupabaseClient, query: string, locale: "en"|"ja", config: Config, embed?: typeof embedTexts): Promise<RetrievedDoc[]>` — top K chunks → group by `document_id` keeping best score order → max 5 docs → `sourceId` `doc-<n>`, `url` = `config.siteUrl + url`.

- [ ] **Step 1: Failing tests** (inject `fetch` / a fake db with an `rpc` spy):
  - `embedTexts` sends `outputDimensionality: 768` and the task type; 429 → `EmbedError` with `status 429`;
  - `checkRateLimits`: the raw IP never appears in rpc args; windows computed correctly for `2026-12-15T10:17:00Z` (10-min window `10:10`, day `00:00`); returns false when the second rpc returns false;
  - `buildRetrievalQuery`: `"それは?"` after `"Cloud Runのコールドスタート対策は?"` → both joined; a long question alone → unchanged;
  - `retrieve`: 6 chunk rows from 3 documents → 3 docs ordered by best score, chunks grouped; `doc-1` is the best; url absolute; `locale` passed through to rpc; zero rows → `[]`;
  - rpc error → throws (caller maps it).
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat: embeddings, rate limiting and retrieval`.

---

### Task 8: Chat endpoint (orchestration and stream)

**Files:**
- Create: `src/chat.ts`, `src/index.ts`
- Test: `test/chat.test.ts` (runs in `@cloudflare/vitest-pool-workers`)

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `default export { fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> }` — `GET /healthz` → `200 "ok"`; `POST /chat` → `handleChat`; else 404.
  - `handleChat(request: Request, env: Env, deps?: Partial<ChatDeps>): Promise<Response>` where `ChatDeps = { db, embed, readAttachments, resolveModel, now }` for tests.
  - JSON error responses: `{ error: <code> }` with 400 `bad_request`, 413 `payload_too_large` (from `content-length` before reading, and after reading), 429 `rate_limited`, 500 `internal_error` (config errors).

Stream sequence (spec §6.2) using `createUIMessageStream` + `createUIMessageStreamResponse`; the LLM part via `streamText({ model, system, messages, maxOutputTokens: 1024, temperature: 0.3, abortSignal: request.signal })` merged with `toUIMessageStream({ sendStart: false, sendFinish: false, sendSources: false })` (verify option names in `ai` v7). Retrieval/embedding/DB failures before the LLM starts → stream `error` with `internal_error`; provider errors → `provider_error`; abort → `aborted`. Log one JSON line per request (spec §6.2.6) in `onFinish`/`onError`, no message text.

- [ ] **Step 1: Failing tests** with a mock language model (`ai` test utilities `MockLanguageModelV*` streaming "Hello [1]"), fake db, fake embed. Parse the SSE body into events and assert:
  - happy path order: `start` (metadata `model: "gemini"`) → `data-retrieval searching` → `source-url` ×N (`doc-1` first, absolute URL) → `data-retrieval done count N` → `text-start` → `text-delta`… → `text-end` → `finish` → `[DONE]`; headers include `x-vercel-ai-ui-message-stream: v1`;
  - request with `model: "claude"` → metadata `model: "gemini"` (Review Focus 4);
  - zero retrieval rows → `count: 0`, no `source-url`, system prompt passed to the model contains the "no sources" line (Review Focus 2);
  - last user message with a text/plain file → one `source-document` `file-1` after the `source-url`s and counted in `done`; an older user message with a file → not read (Review Focus 5);
  - `ja` short follow-up → embed called with both user texts (Review Focus 1);
  - model throws a 429-like `APICallError` mid-stream → `error` event `errorText: "provider_error"` and the stream ends (Review Focus 3); embed throws `EmbedError(429)` → `error` `provider_error`;
  - rate limit false → HTTP 429 `{ error: "rate_limited" }`, embed/model never called;
  - invalid JSON → 400; `content-length: 13000000` → 413;
  - no event ever contains the substring of a thrown error's message;
  - `GET /healthz` → 200.
- [ ] **Step 2: Run** `npx vitest run test/chat.test.ts` — FAIL.
- [ ] **Step 3: Implement** `src/chat.ts`, `src/index.ts`.
- [ ] **Step 4: Run** the full suite and `npm run typecheck` — PASS.
- [ ] **Step 5: Manual check:** `npx wrangler dev`, then `curl -N -X POST localhost:8787/chat -H 'content-type: application/json' -d @test/fixtures/request.json` against a real Supabase + Gemini key in `.dev.vars` (after Task 9 ingest). Expected: events stream, answer cites `[1]`. Note `wrangler` CPU time in the output; if consistently > 10 ms, report it before going further.
- [ ] **Step 6: Commit** `feat: chat endpoint streaming ai sdk ui messages`.

---

### Task 9: Ingest CLI

**Files:**
- Create: `scripts/ingest.ts`, `.env.example`
- Test: `test/ingest.test.ts`

**Interfaces:**
- Consumes: `cleanMdx`, `chunkSections`, `parseContentPath`, `loadTitles` (Task 3); `embedTexts` (Task 7); RPCs `replace_document_chunks`, `delete_missing_documents` (Task 2).
- Produces: `runIngest(opts: { contentDir: string; collection: string; db: SupabaseClient; embed: typeof embedTexts; dryRun?: boolean; log?: (s: string) => void }): Promise<{ indexed: number; skipped: number; deleted: number }>` and a CLI `npm run ingest -- --content-dir <dir> [--collection about-me] [--dry-run]` reading `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `GEMINI_API_KEY`, `EMBEDDING_MODEL` from `.env` (Node `--env-file`).

- [ ] **Step 1: Failing tests** with the Task 3 fixtures and fakes: first run indexes all docs with `title — heading` prefixed text sent to embed (`RETRIEVAL_DOCUMENT`); second run with unchanged files → all skipped, embed not called (needs current hashes: fetch existing `documents(source_key, content_hash)` for the collection first); a removed fixture → `delete_missing_documents` called with the remaining keys; missing title → slug used and a warning logged; embed batches ≤ 100 texts per call; a 429 is retried with backoff (fake timers) and succeeds on retry.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS.
- [ ] **Step 5: Real run:** create the Supabase project (Free, Tokyo region), apply migrations (SQL editor or `supabase db push`), then `npm run ingest -- --content-dir ../tranminhphuc220420/chatplt/src/content`. Expected: 14 documents indexed (7 slugs × 2 locales); rerun → 14 skipped. Requires the owner's Supabase and Gemini keys; if unavailable, mark this step blocked and continue.
- [ ] **Step 6: Commit** `feat: mdx ingest cli`.

---

### Task 10: CI, docs and deploy

**Files:**
- Create: `.github/workflows/ci.yml`, `README.md`

- [ ] **Step 1:** CI on push/PR: `npm ci`, `npm run typecheck`, `npm test`, `scripts/test-sql.sh` (Docker is available on `ubuntu-latest`).
- [ ] **Step 2:** README: what it is, architecture diagram from the spec, local dev (`.dev.vars`, `wrangler dev`), Supabase setup + migrations, ingest, secrets list (`wrangler secret put ...`), deploy, how to enable Claude/GPT later (`ENABLED_MODELS`, keys, frontend `NEXT_PUBLIC_CHAT_MODELS`), the free-tier notes (10 ms CPU, Gemini free-tier data use, Supabase pausing).
- [ ] **Step 3:** Push and confirm CI is green (`gh api repos/TranMinhPhuc220420/chatplt-backend/actions/runs?branch=<branch>`).
- [ ] **Step 4: Commit** `chore: ci and readme`.

---

### Task 11: Frontend integration (`chatplt` repo, separate branch)

Needs push access to `TranMinhPhuc220420/chatplt` (attach with push access first). Follow that repo's `AGENTS.md` (read the bundled Next.js docs before touching routes).

**Files (in `chatplt`):**
- Modify: `src/app/api/chat/route.ts`, `src/lib/chat/models.ts`, `wrangler.jsonc`, `.env.example`, `README.md` (Chat › Connecting a real backend)
- Test: `e2e/chat.spec.ts` stays on the mock; add unit-level coverage only if the repo has a unit runner (it currently has none, so verify manually).

**Interfaces:**
- Consumes: backend `POST https://backend/chat` contract (Task 8), service binding name `CHAT_BACKEND`.
- Produces: `chatModels` filtered by `NEXT_PUBLIC_CHAT_MODELS` (comma list; unset = all); `defaultChatModel` = first enabled; `isChatModel` only true for enabled ones (so a stored disabled choice resets).

- [ ] **Step 1:** In `route.ts`, keep the zod validation; if `getCloudflareContext().env.CHAT_BACKEND` exists, strip `file` parts from all but the last user message (replace with `{ type: "text", text: "[attached: <filename>]" }`), forward with `x-client-ip` from `cf-connecting-ip`, pass `req.signal`, return the upstream body + headers. On non-2xx JSON, return `createUIMessageStreamResponse` with `start` + `error` (`errorText` = the code). Else keep the mock.
- [ ] **Step 2:** `models.ts` filter; `wrangler.jsonc` `services: [{ binding: "CHAT_BACKEND", service: "chatplt-backend" }]`; build var `NEXT_PUBLIC_CHAT_MODELS=gemini`.
- [ ] **Step 3: Verify:** `npm run typecheck`, `npm run lint`, `npm run test:e2e` (mock path still passes). Then run both Workers locally (`wrangler dev` multi-worker or two terminals) and send a chat from the UI: sources appear as chips linking to `/en/blog/...`, `[1]` chips work, the picker shows only Gemini.
- [ ] **Step 4: Commit and push** the branch; open a PR only if the owner asks.

---

## Self-review notes

- Spec coverage: §5.2 → T2; §5.3 → T3, T9; §6.1 → T11; §6.2 → T8; §6.3 → T4, T11; §6.4 → T5; §6.5 → T1 (`limits.subrequests`), T7; §6.6 → T6; §8 → T1; §9 → each task + T10; §10 → T9 step 5, T10.
- Deliberately not in this plan (spec non-goals / follow-ups): auto re-ingest Action, auto-deploy, hybrid search, phase B.
