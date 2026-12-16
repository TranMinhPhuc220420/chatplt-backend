# Phase 1 hardening (before going public)

Scope: `chatplt-backend` plus the `/api/chat` proxy in `chatplt`
(`src/lib/chat/backend.ts`, `src/app/api/chat/route.ts`). Frontend work owned by
another session (SITE_URL, sign-in rate limit, "Ask about this project", 👍/👎 UI)
is out of scope.

Stacked on chatplt-backend#1 and chatplt#7 (both still open when this started).

| # | Item | Repo | Change | Test |
|---|------|------|--------|------|
| 1 | Fail closed in the proxy | chatplt | `resolveChatMode()` (pure): Cloudflare context + no `CHAT_BACKEND` → `misconfigured` → `console.error` + stream error `internal_error`. Mock only without a Cloudflare context or with `CHAT_MOCK=1`. No `NODE_ENV` (e2e runs a production build). PR previews set `CHAT_MOCK=1` so public preview URLs don't spend the production backend's quota. | `node --test` unit test for every branch |
| 2 | One rate-limit RPC | backend | Migration 0005 `hit_rate_limits(ip_hash, now, limits…)`: one transaction, one subrequest; windows derived in SQL; returns `ok` / `ip_10m` / `ip_day` / `global_day`; stops at the first refusing window, so a blocked IP never counts against the global window. `hit_rate_limit` stays for the deploy window (old Worker). | SQL asserts (incl. blocked IP doesn't touch global) + TS unit test (1 call, no raw IP) |
| 3 | `data-attachments` part | backend (+ type in chatplt) | `readAttachments` sets a machine `reason` (`too_large`, `total_too_large`, `unsupported_type`, `not_inline`, `unreadable`, `text_limit`); the stream emits `{ type: "data-attachments", id: "attachments", data: { skipped: [{ filename, mediaType, reason }] } }` when any file was skipped. UI rendering left to the frontend session. | attachments + chat stream tests |
| 4 | Follow-up threshold in tokens | backend | `estimateTokens(last) < 10` instead of `< 40` chars (a 22-char Japanese question was treated as a follow-up). | retrieve tests (en + ja) |
| 5 | `maxOutputTokens` by locale | backend | `{ en: 1024, ja: 1536 }`. | chat test reads the model call options |
| 6 | Embedding model/dims match | backend | `readConfig` rejects `EMBEDDING_DIMS` ≠ 768 (`vector(768)` stays fixed). Migration 0005 replaces `match_chunks` with a 6-arg version (`p_embedding_model` default null, so the old Worker keeps working) that raises on a model or dimension mismatch with the collection row. Ingest checks `collection_embedding()` before embedding anything. Stream errors are now logged server-side. | env, SQL, ingest, retrieve tests |
| 7 | Stop cancels the backend call | both | chatplt (`compatibility_date` 2026-11-01) gets `enable_request_signal`; backend (2026-12-01) already has it by default (since 2026-11-17), and workerd warns about a flag that is already default, so a test guards the date instead. | wrangler config tests in both repos |

Deploy order: apply migration 0005 → deploy backend → deploy chatplt.
