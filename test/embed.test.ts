import { expect, test, vi } from "vitest";
import { EmbedError, embedTexts } from "../src/embed";

const opts = (fetch: typeof globalThis.fetch) => ({ apiKey: "key", model: "gemini-embedding-001", dims: 768, fetch });

test("sends the task type, dimensionality and key, and returns vectors in order", async () => {
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ embeddings: [{ values: [1, 2] }, { values: [3, 4] }] }),
  );
  const out = await embedTexts(["a", "b"], "RETRIEVAL_QUERY", opts(fetch as unknown as typeof globalThis.fetch));
  expect(out).toEqual([[1, 2], [3, 4]]);
  const [url, init] = fetch.mock.calls[0]!;
  expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:batchEmbedContents");
  expect((init!.headers as Record<string, string>)["x-goog-api-key"]).toBe("key");
  const body = JSON.parse(init!.body as string);
  expect(body.requests).toHaveLength(2);
  expect(body.requests[0]).toEqual({
    model: "models/gemini-embedding-001",
    content: { parts: [{ text: "a" }] },
    taskType: "RETRIEVAL_QUERY",
    outputDimensionality: 768,
  });
});

test("a 429 becomes an EmbedError with status 429", async () => {
  const fetch = vi.fn(async () => new Response("quota", { status: 429 }));
  const err = await embedTexts(["a"], "RETRIEVAL_QUERY", opts(fetch as unknown as typeof globalThis.fetch)).catch((e) => e);
  expect(err).toBeInstanceOf(EmbedError);
  expect(err.status).toBe(429);
  expect(err.message).not.toContain("key");
});

test("a response with the wrong number of vectors is an error", async () => {
  const fetch = vi.fn(async () => Response.json({ embeddings: [{ values: [1] }] }));
  await expect(embedTexts(["a", "b"], "RETRIEVAL_DOCUMENT", opts(fetch as unknown as typeof globalThis.fetch))).rejects.toBeInstanceOf(EmbedError);
});

test("an empty input makes no request", async () => {
  const fetch = vi.fn();
  expect(await embedTexts([], "RETRIEVAL_QUERY", opts(fetch as unknown as typeof globalThis.fetch))).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
