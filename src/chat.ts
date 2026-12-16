import {
  APICallError,
  RetryError,
  createUIMessageStream,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
  type LanguageModelUsage,
} from "ai";
import { readAttachments, skippedAttachments, type MarkdownConverter } from "./attachments";
import { createDb, type Db } from "./db";
import { EmbedError, embedTexts } from "./embed";
import { readConfig, type Config, type Env } from "./env";
import { resolveModel, type ResolvedModel } from "./models";
import { buildSystemPrompt } from "./prompt";
import { checkRateLimits } from "./ratelimit";
import { buildRetrievalQuery, retrieve } from "./retrieve";
import { ChatRequest, lastUserMessage, toTextTurns } from "./schema";

export const MAX_BODY_BYTES = 12 * 1024 * 1024;
const HISTORY_TURNS = 12;
// Japanese needs about one token per character, so the same answer costs more tokens.
export const MAX_OUTPUT_TOKENS = { en: 1024, ja: 1536 } as const;
const TEMPERATURE = 0.3;

export type ErrorCode = "bad_request" | "payload_too_large" | "rate_limited" | "internal_error" | "provider_error" | "aborted";

/** Injectable dependencies (tests replace the network-facing ones). */
export interface ChatDeps {
  db: Db | undefined;
  embed: typeof embedTexts;
  readAttachments: typeof readAttachments | undefined;
  resolveModel: (requested: string | undefined, config: Config) => ResolvedModel;
  now: () => Date;
  log: (line: Record<string, unknown>) => void;
}

const defaultDeps: ChatDeps = {
  db: undefined,
  embed: embedTexts,
  readAttachments: undefined,
  resolveModel,
  now: () => new Date(),
  log: (line) => console.log(JSON.stringify(line)),
};

function jsonError(code: ErrorCode, status: number): Response {
  return Response.json({ error: code }, { status });
}

/** Maps any failure to a code the client understands. Never exposes the message. */
export function errorCode(error: unknown, signal?: AbortSignal): ErrorCode {
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) return "aborted";
  if (error instanceof EmbedError) return error.status === 429 || error.status >= 500 ? "provider_error" : "internal_error";
  if (APICallError.isInstance(error) || RetryError.isInstance(error)) return "provider_error";
  return "internal_error";
}

/** Like `errorCode`, and logs the real error server-side (the client only gets the code). */
function reportError(error: unknown, signal: AbortSignal): ErrorCode {
  const code = errorCode(error, signal);
  if (code !== "aborted") console.error(`[chat] stream failed (${code}):`, error instanceof Error ? error.message : error);
  return code;
}

function clientIp(request: Request): string {
  return request.headers.get("x-client-ip") || request.headers.get("cf-connecting-ip") || "unknown";
}

/** POST /chat: rate limit → retrieve → attachments → stream the answer (AI SDK UI message stream v1). */
export async function handleChat(request: Request, env: Env, overrides: Partial<ChatDeps> = {}): Promise<Response> {
  const deps = { ...defaultDeps, ...overrides };
  const started = Date.now();

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return jsonError("payload_too_large", 413);

  let body: unknown;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY_BYTES) return jsonError("payload_too_large", 413);
    body = JSON.parse(raw);
  } catch {
    return jsonError("bad_request", 400);
  }
  const parsed = ChatRequest.safeParse(body);
  if (!parsed.success) return jsonError("bad_request", 400);
  const req = parsed.data;

  let config: Config;
  let resolved: ResolvedModel;
  let db: Db;
  try {
    config = readConfig(env);
    resolved = deps.resolveModel(req.model, config);
    db = deps.db ?? createDb(config);
  } catch (error) {
    console.error("[chat] configuration error:", error instanceof Error ? error.message : error);
    return jsonError("internal_error", 500);
  }

  try {
    const limit = await checkRateLimits(db, clientIp(request), config, deps.now());
    if (limit !== "ok") {
      deps.log({ event: "rate_limited", window: limit });
      return jsonError("rate_limited", 429);
    }
  } catch (error) {
    console.error("[chat] rate limit check failed:", error instanceof Error ? error.message : error);
    return jsonError("internal_error", 500);
  }

  const signal = request.signal;
  const query = buildRetrievalQuery(req);
  const stats = { sources: 0, files: 0, skippedFiles: 0, topScore: 0, firstTokenMs: null as number | null, usage: null as LanguageModelUsage | null };
  const read = deps.readAttachments ?? readAttachments;

  const stream = createUIMessageStream({
    async execute({ writer }) {
      writer.write({ type: "start", messageMetadata: { model: resolved.alias, createdAt: Date.now() } });
      writer.write({ type: "data-retrieval", id: "retrieval", data: { status: "searching", query } });

      const docs = await retrieve(db, query, req.locale, config, deps.embed, signal);
      for (const doc of docs) writer.write({ type: "source-url", sourceId: doc.sourceId, url: doc.url, title: doc.title });

      // Files are read from the latest user message only; earlier ones were already answered.
      const files = await read(lastUserMessage(req), env.AI as unknown as MarkdownConverter);
      const readable = files.filter((f) => f.text !== null);
      for (const f of readable) {
        writer.write({ type: "source-document", sourceId: f.sourceId, mediaType: f.mediaType, title: f.filename, filename: f.filename });
      }
      // Lets the UI say which files were ignored and why (the model is told in the prompt).
      const skipped = skippedAttachments(files);
      if (skipped.length > 0) writer.write({ type: "data-attachments", id: "attachments", data: { skipped } });

      stats.sources = docs.length;
      stats.files = readable.length;
      stats.skippedFiles = skipped.length;
      stats.topScore = docs[0]?.score ?? 0;
      writer.write({
        type: "data-retrieval",
        id: "retrieval",
        data: { status: "done", query, count: docs.length + readable.length },
      });

      const result = streamText({
        model: resolved.model,
        system: buildSystemPrompt(req.locale, docs, files),
        messages: toTextTurns(req, HISTORY_TURNS).map((t) => ({ role: t.role, content: t.text })),
        maxOutputTokens: MAX_OUTPUT_TOKENS[req.locale],
        temperature: TEMPERATURE,
        maxRetries: 1,
        abortSignal: signal,
        onChunk: () => {
          stats.firstTokenMs ??= Date.now() - started;
        },
        onEnd: (event) => {
          stats.usage = event.totalUsage;
        },
      });
      writer.merge(
        toUIMessageStream({
          stream: result.stream,
          sendStart: false,
          sendSources: false,
          sendReasoning: false,
          onError: (error) => reportError(error, signal),
          onEnd: ({ outcome }) => writer.setOutcome(outcome),
        }),
      );
    },
    onError: (error) => reportError(error, signal),
    onEnd: ({ outcome }) => {
      deps.log({
        event: "chat",
        model: resolved.alias,
        locale: req.locale,
        sources: stats.sources,
        files: stats.files,
        skippedFiles: stats.skippedFiles,
        topScore: Number(stats.topScore.toFixed(3)),
        inputTokens: stats.usage?.inputTokens ?? null,
        outputTokens: stats.usage?.outputTokens ?? null,
        firstTokenMs: stats.firstTokenMs,
        totalMs: Date.now() - started,
        outcome: outcome.status,
      });
    },
  });

  return createUIMessageStreamResponse({ stream });
}
