import { describe, expect, test, vi } from "vitest";
import { readConfig } from "../src/env";
import { buildRetrievalQuery, retrieve } from "../src/retrieve";
import { ChatRequest } from "../src/schema";
import { testEnv } from "./helpers";

const config = readConfig(testEnv());
const row = (document_id: string, score: number, content = `c-${document_id}-${score}`) => ({
  document_id,
  title: `T ${document_id}`,
  url: `/en/blog/${document_id}`,
  heading: "H",
  content,
  score,
});

function fakeDb(data: unknown[] | null, error: unknown = null) {
  const rpc = vi.fn(async (_fn: string, _args: Record<string, unknown>) => ({ data, error }));
  return { db: { rpc }, rpc };
}
const fakeEmbed = vi.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2]));

describe("buildRetrievalQuery", () => {
  const user = (text: string) => ({ role: "user", parts: [{ type: "text", text }] });
  const assistant = (text: string) => ({ role: "assistant", parts: [{ type: "text", text }] });

  test("a short Japanese follow-up is joined with the previous question", () => {
    const req = ChatRequest.parse({ locale: "ja", messages: [user("Cloud Runのコールドスタート対策は?"), assistant("…"), user("それは?")] });
    expect(buildRetrievalQuery(req)).toBe("Cloud Runのコールドスタート対策は?\nそれは?");
  });

  test("a file-only first turn searches by the attachment names", () => {
    const req = ChatRequest.parse({ messages: [{ role: "user", parts: [{ type: "file", mediaType: "application/pdf", filename: "cv.pdf", url: "data:,x" }] }] });
    expect(buildRetrievalQuery(req)).toBe("[attached: cv.pdf]");
  });

  test("a long question is used alone", () => {
    const q = "How did the support copilot handle Japanese keyword search?";
    const req = ChatRequest.parse({ messages: [user("earlier question"), assistant("…"), user(q)] });
    expect(buildRetrievalQuery(req)).toBe(q);
  });

  test("a whole Japanese question is not treated as a follow-up, though it is under 40 characters", () => {
    const q = "Cloud Runのコールドスタート対策は?";
    const req = ChatRequest.parse({ locale: "ja", messages: [user("前の質問です"), assistant("…"), user(q)] });
    expect(q.length).toBeLessThan(40);
    expect(buildRetrievalQuery(req)).toBe(q);
  });

  test("the threshold is in estimated tokens: a short English follow-up is joined", () => {
    const req = ChatRequest.parse({ messages: [user("How do you handle cold starts on Cloud Run?"), assistant("…"), user("And the cost?")] });
    expect(buildRetrievalQuery(req)).toBe("How do you handle cold starts on Cloud Run?\nAnd the cost?");
  });

  test("an English question of 10+ estimated tokens is used alone", () => {
    const q = "What did you build for the logistics client?"; // 44 chars, 11 tokens
    const req = ChatRequest.parse({ messages: [user("earlier question"), assistant("…"), user(q)] });
    expect(buildRetrievalQuery(req)).toBe(q);
  });

  test("a short first question is used alone", () => {
    expect(buildRetrievalQuery(ChatRequest.parse({ messages: [user("Skills?")] }))).toBe("Skills?");
  });
});

describe("retrieve", () => {
  test("groups chunks by document in best-score order with absolute URLs", async () => {
    const { db, rpc } = fakeDb([row("b", 0.9), row("a", 0.85), row("b", 0.8), row("c", 0.7), row("a", 0.6), row("c", 0.55)]);
    const docs = await retrieve(db, "q", "ja", config, fakeEmbed);
    expect(docs.map((d) => d.sourceId)).toEqual(["doc-1", "doc-2", "doc-3"]);
    expect(docs.map((d) => d.title)).toEqual(["T b", "T a", "T c"]);
    expect(docs[0]!.url).toBe("https://site.test/en/blog/b");
    expect(docs[0]!.score).toBe(0.9);
    expect(docs[0]!.chunks.map((c) => c.content)).toEqual(["c-b-0.9", "c-b-0.8"]);
    expect(rpc).toHaveBeenCalledWith("match_chunks", {
      query_embedding: [0.1, 0.2],
      collection_slug: "about-me",
      p_locale: "ja",
      match_count: 8,
      min_score: 0.5,
      p_embedding_model: "gemini-embedding-001",
    });
    expect(fakeEmbed).toHaveBeenCalledWith(["q"], "RETRIEVAL_QUERY", expect.objectContaining({ apiKey: "gem", model: "gemini-embedding-001", dims: 768 }));
  });

  test("keeps at most 5 documents", async () => {
    const { db } = fakeDb(["a", "b", "c", "d", "e", "f", "g"].map((id, i) => row(id, 0.9 - i * 0.01)));
    expect(await retrieve(db, "q", "en", config, fakeEmbed)).toHaveLength(5);
  });

  test("no rows gives no documents", async () => {
    const { db } = fakeDb([]);
    expect(await retrieve(db, "q", "en", config, fakeEmbed)).toEqual([]);
  });

  test("an rpc error throws", async () => {
    const { db } = fakeDb(null, { message: "boom" });
    await expect(retrieve(db, "q", "en", config, fakeEmbed)).rejects.toThrow();
  });
});
