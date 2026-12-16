import { APICallError, simulateReadableStream, type LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, test, vi } from "vitest";
import { handleChat, type ChatDeps } from "../src/chat";
import type { Db } from "../src/db";
import { EmbedError } from "../src/embed";
import { resolveModel } from "../src/models";
import { testEnv } from "./helpers";

type Event = Record<string, unknown> & { type: string };
const SECRET_ERROR = "sk-secret-detail-xyz";

function textModel(text = "Hello [1]") {
  const calls: { prompt: unknown; maxOutputTokens: number | undefined }[] = [];
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      calls.push({ prompt: options.prompt, maxOutputTokens: options.maxOutputTokens });
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start", id: "t" },
            ...text.split(" ").map((w, i) => ({ type: "text-delta" as const, id: "t", delta: i ? ` ${w}` : w })),
            { type: "text-end", id: "t" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: undefined },
              usage: {
                inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
                outputTokens: { total: 2, text: 2, reasoning: undefined },
              },
            },
          ],
        }),
      };
    },
  });
  return { model: model as unknown as LanguageModel, calls };
}

function failingModel(error: Error) {
  return new MockLanguageModelV4({
    doStream: async () => {
      throw error;
    },
  }) as unknown as LanguageModel;
}

const rows = [
  { document_id: "a", title: "Cold starts", url: "/en/blog/cold", heading: "Fix", content: "min instances", score: 0.9 },
  { document_id: "b", title: "RAG", url: "/en/blog/rag", heading: null, content: "hybrid search", score: 0.8 },
];

function deps(over: Partial<ChatDeps> & { matchRows?: unknown[]; limit?: string; model?: LanguageModel } = {}) {
  const { model } = over.model ? { model: over.model } : textModel();
  const rpc = vi.fn(async (fn: string, _args: Record<string, unknown>) => {
    if (fn === "hit_rate_limits") return { data: over.limit ?? "ok", error: null };
    if (fn === "match_chunks") return { data: over.matchRows ?? rows, error: null };
    return { data: null, error: { message: "unknown rpc" } };
  });
  const embed = vi.fn(async (texts: string[]) => texts.map(() => [0.1]));
  const base: ChatDeps = {
    db: { rpc } as Db,
    embed,
    readAttachments: undefined,
    resolveModel: (alias, config) => ({ ...resolveModel(alias, config), model }),
    now: () => new Date("2026-12-15T10:00:00Z"),
    log: () => {},
  };
  return { deps: { ...base, ...over }, rpc, embed };
}

const user = (text: string, files: object[] = []) => ({ role: "user", parts: [{ type: "text", text }, ...files] });
const assistant = (text: string) => ({ role: "assistant", parts: [{ type: "text", text }] });

function chatRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://backend/chat", {
    method: "POST",
    headers: { "content-type": "application/json", "x-client-ip": "203.0.113.9", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function events(res: Response): Promise<(Event | "[DONE]")[]> {
  const text = await res.text();
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data: "))
    .map((block) => {
      const data = block.slice("data: ".length);
      return data === "[DONE]" ? "[DONE]" : (JSON.parse(data) as Event);
    });
}
const types = (evs: (Event | "[DONE]")[]) => evs.map((e) => (e === "[DONE]" ? e : e.type));
const ofType = (evs: (Event | "[DONE]")[], type: string) => evs.filter((e): e is Event => e !== "[DONE]" && e.type === type);

describe("POST /chat", () => {
  test("happy path streams the events the frontend expects, in order", async () => {
    const { deps: d } = deps();
    const res = await handleChat(chatRequest({ messages: [user("How do you handle cold starts?")], model: "gemini" }), testEnv(), d);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");

    const evs = await events(res);
    const t = types(evs);
    expect(t[0]).toBe("start");
    expect(t.slice(1, 5)).toEqual(["data-retrieval", "source-url", "source-url", "data-retrieval"]);
    expect(t).toContain("text-delta");
    expect(t.indexOf("text-start")).toBeGreaterThan(4);
    expect(t.at(-2)).toBe("finish");
    expect(t.at(-1)).toBe("[DONE]");

    const start = ofType(evs, "start")[0]!;
    expect(start.messageMetadata).toMatchObject({ model: "gemini" });
    const [searching, done] = ofType(evs, "data-retrieval");
    expect(searching).toMatchObject({ id: "retrieval", data: { status: "searching", query: "How do you handle cold starts?" } });
    expect(done).toMatchObject({ id: "retrieval", data: { status: "done", count: 2 } });
    expect(ofType(evs, "source-url")).toEqual([
      { type: "source-url", sourceId: "doc-1", url: "https://site.test/en/blog/cold", title: "Cold starts" },
      { type: "source-url", sourceId: "doc-2", url: "https://site.test/en/blog/rag", title: "RAG" },
    ]);
    expect(ofType(evs, "text-delta").map((e) => e.delta).join("")).toBe("Hello [1]");
    expect(ofType(evs, "start")).toHaveLength(1);
  });

  test("a disabled model falls back to gemini and reports it", async () => {
    const { deps: d } = deps();
    const evs = await events(await handleChat(chatRequest({ messages: [user("hi there, what do you do?")], model: "claude" }), testEnv(), d));
    expect(ofType(evs, "start")[0]!.messageMetadata).toMatchObject({ model: "gemini" });
  });

  test("no sources: count 0, no source parts, and the prompt says so", async () => {
    const { model, calls } = textModel("I don't know.");
    const { deps: d } = deps({ matchRows: [], model });
    const evs = await events(await handleChat(chatRequest({ messages: [user("What is your favourite colour?")] }), testEnv(), d));
    expect(ofType(evs, "source-url")).toHaveLength(0);
    expect(ofType(evs, "data-retrieval")[1]).toMatchObject({ data: { status: "done", count: 0 } });
    expect(JSON.stringify(calls[0]!.prompt)).toContain("No sources were found");
  });

  test("only the last user message's files are read and cited after the KB sources", async () => {
    const { model, calls } = textModel();
    const { deps: d } = deps({ model });
    const file = (name: string, body: string) => ({
      type: "file",
      mediaType: "text/plain",
      filename: name,
      url: `data:text/plain;base64,${Buffer.from(body).toString("base64")}`,
    });
    const body = {
      messages: [user("first question with a file", [file("old.txt", "OLD-CONTENT")]), assistant("ok"), user("and now this one?", [file("new.txt", "NEW-CONTENT")])],
    };
    const evs = await events(await handleChat(chatRequest(body), testEnv({ AI: { toMarkdown: vi.fn() } as unknown as Ai }), d));
    const docs = ofType(evs, "source-document");
    expect(docs).toEqual([{ type: "source-document", sourceId: "file-1", mediaType: "text/plain", title: "new.txt", filename: "new.txt" }]);
    const t = types(evs);
    expect(t.indexOf("source-document")).toBeGreaterThan(t.lastIndexOf("source-url"));
    expect(ofType(evs, "data-retrieval")[1]).toMatchObject({ data: { count: 3 } });
    const prompt = JSON.stringify(calls[0]!.prompt);
    expect(prompt).toContain("NEW-CONTENT");
    expect(prompt).not.toContain("OLD-CONTENT");
  });

  test("a file-only first message still answers, with the file as the user turn", async () => {
    const { model, calls } = textModel();
    const { deps: d } = deps({ model });
    const body = {
      messages: [{ id: "1", role: "user", parts: [{ type: "file", mediaType: "text/plain", filename: "cv.txt", url: `data:text/plain;base64,${Buffer.from("CV-BODY").toString("base64")}` }] }],
    };
    const evs = await events(await handleChat(chatRequest(body), testEnv({ AI: { toMarkdown: vi.fn() } as unknown as Ai }), d));
    expect(types(evs)).not.toContain("error");
    expect(types(evs)).toContain("text-delta");
    const prompt = JSON.stringify(calls[0]!.prompt);
    expect(prompt).toContain("[attached: cv.txt]");
    expect(prompt).toContain("CV-BODY");
  });

  test("a short Japanese follow-up embeds both questions and searches ja", async () => {
    const { deps: d, embed, rpc } = deps();
    const body = { locale: "ja", messages: [user("Cloud Runのコールドスタート対策は?"), assistant("…"), user("それは?")] };
    await events(await handleChat(chatRequest(body), testEnv(), d));
    expect(embed.mock.calls[0]![0]).toEqual(["Cloud Runのコールドスタート対策は?\nそれは?"]);
    expect(rpc.mock.calls.find(([fn]) => fn === "match_chunks")![1]).toMatchObject({ p_locale: "ja" });
  });

  test("a provider 429 ends the stream with provider_error", async () => {
    const err = new APICallError({ message: SECRET_ERROR, url: "https://x", requestBodyValues: {}, statusCode: 429, isRetryable: false });
    const { deps: d } = deps({ model: failingModel(err) });
    const res = await handleChat(chatRequest({ messages: [user("hello, tell me about you")] }), testEnv(), d);
    const raw = await res.clone().text();
    const evs = await events(res);
    expect(ofType(evs, "error").map((e) => e.errorText)).toContain("provider_error");
    expect(raw).not.toContain(SECRET_ERROR);
  });

  test("an embedding 429 before generation ends the stream with provider_error", async () => {
    const { deps: d } = deps({ embed: vi.fn(async () => Promise.reject(new EmbedError(SECRET_ERROR, 429))) });
    const res = await handleChat(chatRequest({ messages: [user("hello, tell me about you")] }), testEnv(), d);
    const raw = await res.clone().text();
    const evs = await events(res);
    expect(ofType(evs, "error").map((e) => e.errorText)).toEqual(["provider_error"]);
    expect(raw).not.toContain(SECRET_ERROR);
  });

  test("a database failure ends the stream with internal_error", async () => {
    const rpc = vi.fn(async (fn: string) => (fn === "hit_rate_limits" ? { data: "ok", error: null } : { data: null, error: { message: SECRET_ERROR } }));
    const { deps: d } = deps({ db: { rpc } as Db });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await handleChat(chatRequest({ messages: [user("hello, tell me about you")] }), testEnv(), d);
      const raw = await res.clone().text();
      expect(ofType(await events(res), "error").map((e) => e.errorText)).toEqual(["internal_error"]);
      expect(raw).not.toContain(SECRET_ERROR);
      // The real cause (e.g. an embedding model mismatch raised by match_chunks) is logged server-side.
      expect(JSON.stringify(consoleError.mock.calls)).toContain(SECRET_ERROR);
    } finally {
      consoleError.mockRestore();
    }
  });

  test("rate limited: 429 JSON, no embedding or model call, the window is logged", async () => {
    const { model, calls } = textModel();
    const log = vi.fn();
    const { deps: d, embed, rpc } = deps({ limit: "ip_day", model, log });
    const res = await handleChat(chatRequest({ messages: [user("hi")] }), testEnv(), d);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "rate_limited" });
    expect(embed).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
    expect(rpc.mock.calls.filter(([fn]) => fn === "hit_rate_limits")).toHaveLength(1);
    expect(log).toHaveBeenCalledWith({ event: "rate_limited", window: "ip_day" });
  });

  test("maxOutputTokens follows the locale", async () => {
    const en = textModel();
    await events(await handleChat(chatRequest({ messages: [user("hello, tell me about you")] }), testEnv(), deps({ model: en.model }).deps));
    expect(en.calls[0]!.maxOutputTokens).toBe(1024);
    const ja = textModel();
    await events(await handleChat(chatRequest({ locale: "ja", messages: [user("あなたの仕事について教えてください")] }), testEnv(), deps({ model: ja.model }).deps));
    expect(ja.calls[0]!.maxOutputTokens).toBe(1536);
  });

  test("skipped files are listed in a data-attachments part with their reason", async () => {
    const { deps: d } = deps();
    const big = `data:application/pdf;base64,${Buffer.alloc(3 * 1024 * 1024, 1).toString("base64")}`;
    const body = {
      messages: [
        user("what is in these?", [
          { type: "file", mediaType: "text/plain", filename: "ok.txt", url: `data:text/plain;base64,${Buffer.from("fine").toString("base64")}` },
          { type: "file", mediaType: "application/pdf", filename: "big.pdf", url: big },
          { type: "file", mediaType: "text/plain", filename: "remote.txt", url: "https://x.test/remote.txt" },
        ]),
      ],
    };
    const evs = await events(await handleChat(chatRequest(body), testEnv({ AI: { toMarkdown: vi.fn() } as unknown as Ai }), d));
    expect(ofType(evs, "data-attachments")).toEqual([
      {
        type: "data-attachments",
        id: "attachments",
        data: {
          skipped: [
            { filename: "big.pdf", mediaType: "application/pdf", reason: "too_large" },
            { filename: "remote.txt", mediaType: "text/plain", reason: "not_inline" },
          ],
        },
      },
    ]);
    const t = types(evs);
    // Sent with the sources, before the answer.
    expect(t.indexOf("data-attachments")).toBeGreaterThan(t.indexOf("source-document"));
    expect(t.indexOf("data-attachments")).toBeLessThan(t.indexOf("text-start"));
    expect(ofType(evs, "source-document").map((e) => e.filename)).toEqual(["ok.txt"]);
  });

  test("no data-attachments part when every file was read or none was sent", async () => {
    const { deps: d } = deps();
    const evs = await events(await handleChat(chatRequest({ messages: [user("hello, tell me about you")] }), testEnv(), d));
    expect(ofType(evs, "data-attachments")).toHaveLength(0);
  });

  test("invalid JSON and invalid bodies are 400", async () => {
    const { deps: d } = deps();
    const bad = await handleChat(chatRequest("{nope"), testEnv(), d);
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "bad_request" });
    expect((await handleChat(chatRequest({ messages: [] }), testEnv(), d)).status).toBe(400);
  });

  test("an oversized body is 413", async () => {
    const { deps: d } = deps();
    const res = await handleChat(chatRequest({ messages: [user("hi")] }, { "content-length": "13000000" }), testEnv(), d);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "payload_too_large" });
  });

  test("a body larger than declared is still caught after reading", async () => {
    const { deps: d } = deps();
    const big = JSON.stringify({ messages: [user("x".repeat(13_000_000))] });
    const res = await handleChat(new Request("https://backend/chat", { method: "POST", body: big }), testEnv(), d);
    expect(res.status).toBe(413);
  });

  test("bad configuration is a 500 without details", async () => {
    const { deps: d } = deps();
    const res = await handleChat(chatRequest({ messages: [user("hi")] }), testEnv({ GEMINI_API_KEY: "" }), d);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error" });
  });

  test("logs one line without message text", async () => {
    const log = vi.fn();
    const { deps: d } = deps({ log });
    await events(await handleChat(chatRequest({ messages: [user("PRIVATE-QUESTION about you")] }), testEnv(), d));
    await new Promise((r) => setTimeout(r, 0));
    expect(log).toHaveBeenCalledTimes(1);
    const line = JSON.stringify(log.mock.calls[0]![0]);
    expect(line).not.toContain("PRIVATE-QUESTION");
    expect(log.mock.calls[0]![0]).toMatchObject({ model: "gemini", sources: 2, outcome: "completed" });
  });
});
