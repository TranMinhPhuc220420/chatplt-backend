# chatplt-backend

RAG chat backend for the [chatplt](https://github.com/TranMinhPhuc220420/chatplt) portfolio. It answers
questions about the site owner from the site's own blog posts and case studies, and streams the
[AI SDK UI message stream](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) the frontend already renders
(text, `source-url` citations, a `data-retrieval` status part, and a `data-attachments` part listing
files it could not read).

It is a TypeScript **Cloudflare Worker** with no public URL. The frontend Worker calls it through a
[Service Binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/).

```
Browser ──POST /api/chat──▶ chatplt (Next.js on Worker)
                               │ validate, strip old attachments,
                               │ env.CHAT_BACKEND.fetch(...)   ← Service Binding
                               ▼
                         chatplt-backend Worker (workers_dev: false)
                               │──▶ Supabase (HTTP: RPC rate limit, vector match)
                               │──▶ Gemini embeddings (fetch)
                               │──▶ Workers AI toMarkdown (attachments)
                               │──▶ Claude | Gemini | GPT (stream)
                               ▼
                    SSE: AI SDK UI message stream v1 (passed through)
```

Design: [`docs/superpowers/specs/2026-12-15-rag-chat-backend-design.md`](docs/superpowers/specs/2026-12-15-rag-chat-backend-design.md).

## Endpoints

| Method | Path       | Notes |
|--------|------------|-------|
| GET    | `/healthz` | `ok` |
| POST   | `/chat`    | Body `{ messages, model?, locale? }` (AI SDK `UIMessage[]`). Pass the visitor IP in `x-client-ip`. |

Errors before streaming are JSON `{ "error": code }` with codes `bad_request` (400), `payload_too_large` (413),
`rate_limited` (429), `internal_error` (500). Errors during the stream are an `error` part carrying
`provider_error`, `aborted` or `internal_error`. Exception text is never sent to the client; it is logged
(`console.error`) for Workers Logs.

When attached files were skipped, the stream carries, before the answer:

```json
{ "type": "data-attachments", "id": "attachments",
  "data": { "skipped": [{ "filename": "big.pdf", "mediaType": "application/pdf", "reason": "too_large" }] } }
```

`reason` is one of `too_large` (over 2 MB), `total_too_large` (over 4 MB for the message), `unsupported_type`,
`not_inline` (not a `data:` URL), `unreadable` (conversion failed) or `text_limit` (the message's text budget
was used by earlier files).

The Stop button cancels the backend's work: the frontend aborts its Service Binding fetch, and
`request.signal` (on by default from `compatibility_date` 2026-11-17) aborts the embedding call and the
LLM stream.

## Setup

Requirements: Node 22.19+, a Cloudflare account (Workers Free is enough), a Supabase project, a Gemini API key.

```bash
npm install
```

### 1. Supabase

Apply the migrations in order (`supabase db push`, or paste each file into the SQL editor):

- `supabase/migrations/0001_init.sql`: pgvector, tables, RLS on, `about-me` collection
- `supabase/migrations/0002_functions.sql`: `match_chunks`, `hit_rate_limit`, write RPCs
- `supabase/migrations/0003_list_document_hashes.sql`: used by ingest to skip unchanged posts
- `supabase/migrations/0004_guard_empty_prune.sql`: refuses to prune when ingest found nothing (a wrong `--content-dir`)
- `supabase/migrations/0005_rate_limits_and_embedding_guard.sql`: `hit_rate_limits` (every window in one
  atomic call; a request refused by an IP window is not counted globally), and `match_chunks` /
  `collection_embedding` refuse a query or an ingest whose embedding model or size differs from the
  `collections` row. Apply it **before** deploying the Worker that calls it; older Workers keep working.

Every function is executable by `service_role` only. RLS is on with no policies, so the anon key reads nothing.

### 2. Index the site content

```bash
cp .env.example .env   # fill SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY
npm run ingest -- --content-dir ../chatplt/src/content --dry-run
npm run ingest -- --content-dir ../chatplt/src/content
```

Ingest reads `blog/*.{en,ja}.mdx` and `projects/*.{en,ja}.mdx`, plus titles from `content/blog.ts` and
`i18n/dictionaries/{en,ja}.ts`. It re-embeds only changed documents and deletes documents whose file is gone.
Run it again after publishing a post.

### 3. Local development

```bash
cp .dev.vars.example .dev.vars   # same keys + RL_SALT (any long random string)
npm run dev                      # wrangler dev on http://localhost:8787
```

```bash
curl -N http://localhost:8787/chat -H 'content-type: application/json' \
  -d '{"messages":[{"id":"1","role":"user","parts":[{"type":"text","text":"What has the site owner built with RAG?"}]}]}'
```

### 4. Deploy

```bash
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put RL_SALT
npm run deploy
```

Set `SITE_URL` in `wrangler.jsonc` to the real site origin first: citation links are built from it.
Then add the service binding in the frontend's `wrangler.jsonc`:

```jsonc
"services": [{ "binding": "CHAT_BACKEND", "service": "chatplt-backend" }]
```

## Configuration

Non-secret settings live in `wrangler.jsonc` `vars`:

| Var | Default | Meaning |
|-----|---------|---------|
| `ENABLED_MODELS` / `DEFAULT_MODEL` | `gemini` | Comma list of `claude,gemini,gpt`; requests for a disabled model fall back to the default |
| `MODEL_GEMINI` / `MODEL_CLAUDE` / `MODEL_GPT` | see file | Provider model ids |
| `EMBEDDING_MODEL` / `EMBEDDING_DIMS` | `gemini-embedding-001` / `768` | Must match the `collections` row and the ingest `.env`. `EMBEDDING_DIMS` must be `768` (`chunks.embedding` is `vector(768)`); the Worker, the database and the ingest script all refuse a mismatch |
| `RETRIEVAL_TOP_K` / `RETRIEVAL_MIN_SCORE` | `8` / `0.5` | Chunks fetched / cosine similarity floor |
| `RL_IP_10M` / `RL_IP_DAY` / `RL_GLOBAL_DAY` | `10` / `50` / `500` | Rate limits, UTC windows (IP kept only as salted SHA-256). Refusals are logged as `{"event":"rate_limited","window":…}` |

Answers are capped at 1024 output tokens in English and 1536 in Japanese (about one token per character).

### Enabling Claude or GPT later

1. `npx wrangler secret put ANTHROPIC_API_KEY` (or `OPENAI_API_KEY`).
2. Set `ENABLED_MODELS` to e.g. `gemini,claude` and deploy.
3. In the frontend, set `NEXT_PUBLIC_CHAT_MODELS` to the same list so the model picker shows them.

## Free-tier notes

- **Workers Free** allows 10 ms CPU per request. Waiting on the network does not count, so streaming fits.
  PDF/DOCX conversion runs on Workers AI `toMarkdown`, not in the Worker.
- **Gemini free tier**: Google may use free-tier prompts to improve its products. Do not send anything private.
  When the daily quota runs out, users get a `provider_error` until it resets.
- **Supabase free** projects pause after a week without activity. Chat then fails with `internal_error`
  until you restore the project from the dashboard.

## Tests

```bash
npm run typecheck
npm test            # Node unit tests + a workerd smoke test of the real bundle
npm run test:sql    # migrations + SQL functions on Postgres 16 + pgvector
```

`test:sql` uses `$DATABASE_URL` when set (CI uses a `pgvector/pgvector:pg16` service); otherwise it starts a
temporary local cluster and needs PostgreSQL 16 with the pgvector package installed.
