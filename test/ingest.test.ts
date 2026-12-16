import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Db } from "../src/db";
import { EmbedError } from "../src/embed";
import { runIngest } from "../scripts/ingest";

const FIXTURE = path.join(import.meta.dirname, "fixtures/src");
let root: string;
let contentDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ingest-"));
  await cp(FIXTURE, root, { recursive: true });
  contentDir = path.join(root, "content");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** In-memory stand-in for the ingest RPCs. */
function memoryDb(collection: { embedding_model: string; embedding_dims: number } | null = { embedding_model: "gemini-embedding-001", embedding_dims: 768 }) {
  const docs = new Map<string, { hash: string; title: string; url: string; locale: string; chunks: { ord: number; heading: string | null; content: string; embedding: number[] }[] }>();
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
    switch (fn) {
      case "collection_embedding":
        return { data: collection ? [collection] : [], error: null };
      case "list_document_hashes":
        return { data: [...docs].map(([source_key, d]) => ({ source_key, content_hash: d.hash })), error: null };
      case "replace_document_chunks":
        docs.set(args.p_source_key as string, {
          hash: args.p_content_hash as string,
          title: args.p_title as string,
          url: args.p_url as string,
          locale: args.p_locale as string,
          chunks: args.p_chunks as never,
        });
        return { data: "id", error: null };
      case "delete_missing_documents": {
        const keep = new Set(args.p_keep as string[]);
        let n = 0;
        for (const key of [...docs.keys()]) if (!keep.has(key)) (docs.delete(key), n++);
        return { data: n, error: null };
      }
      default:
        return { data: null, error: { message: `unexpected ${fn}` } };
    }
  });
  return { db: { rpc } as Db, rpc, docs };
}

const fakeEmbed = () => vi.fn(async (texts: string[], _taskType: string, _opts: unknown) => texts.map((_, i) => [i + 1, 0.5]));
const embedOptions = { apiKey: "k", model: "gemini-embedding-001", dims: 768 };
const base = { collection: "about-me", embedOptions, sleep: async () => {} };

describe("runIngest", () => {
  test("indexes every document with title-prefixed text and site URLs", async () => {
    const { db, docs } = memoryDb();
    const embed = fakeEmbed();
    const log = vi.fn();
    const result = await runIngest({ ...base, contentDir, db, embed, log });
    expect(result).toEqual({ indexed: 3, skipped: 0, deleted: 0 });

    const blog = docs.get("blog/rag-gemini-claude-workspace.en")!;
    expect(blog).toMatchObject({ title: "Shipping RAG inside Google Workspace with Gemini and Claude", url: "/en/blog/rag-gemini-claude-workspace", locale: "en" });
    expect(blog.chunks.map((c) => c.heading)).toEqual([null, "The problem", "Japanese text needs its own care"]);
    expect(blog.chunks[1]!.content).toContain("400 customer emails");
    expect(blog.chunks[1]!.embedding).toHaveLength(2);
    expect(docs.get("projects/ai-support-copilot.ja")).toMatchObject({ title: "AI サポートコパイロット", url: "/ja/projects/ai-support-copilot" });

    const sent = embed.mock.calls.flatMap(([texts]) => texts as string[]);
    expect(sent).toContainEqual(expect.stringMatching(/^Shipping RAG inside Google Workspace with Gemini and Claude — The problem\n\nThe team answered around 400 customer emails a day\./));
    expect(embed.mock.calls[0]![1]).toBe("RETRIEVAL_DOCUMENT");
    expect(embed.mock.calls[0]![2]).toMatchObject(embedOptions);
  });

  test("a missing title falls back to the slug with a warning", async () => {
    const { db, docs } = memoryDb();
    const log = vi.fn();
    await runIngest({ ...base, contentDir, db, embed: fakeEmbed(), log });
    expect(docs.get("projects/untitled-project.en")!.title).toBe("untitled-project");
    expect(log.mock.calls.flat().join("\n")).toMatch(/no title for projects\/untitled-project\.en/);
  });

  test("a second run with unchanged files skips everything", async () => {
    const { db } = memoryDb();
    await runIngest({ ...base, contentDir, db, embed: fakeEmbed(), log: () => {} });
    const embed = fakeEmbed();
    const result = await runIngest({ ...base, contentDir, db, embed, log: () => {} });
    expect(result).toEqual({ indexed: 0, skipped: 3, deleted: 0 });
    expect(embed).not.toHaveBeenCalled();
  });

  test("a content dir with no posts fails instead of wiping the index", async () => {
    const { db, docs } = memoryDb();
    await runIngest({ ...base, contentDir, db, embed: fakeEmbed(), log: () => {} });
    const wrongDir = path.dirname(contentDir); // e.g. ../chatplt/src instead of ../chatplt/src/content
    await expect(runIngest({ ...base, contentDir: wrongDir, db, embed: fakeEmbed(), log: () => {} })).rejects.toThrow(/no \.mdx files/);
    expect(docs.size).toBe(3);
  });

  test("a removed file is deleted from the index", async () => {
    const { db, docs, rpc } = memoryDb();
    await runIngest({ ...base, contentDir, db, embed: fakeEmbed(), log: () => {} });
    await rm(path.join(contentDir, "projects/untitled-project.en.mdx"));
    const result = await runIngest({ ...base, contentDir, db, embed: fakeEmbed(), log: () => {} });
    expect(result.deleted).toBe(1);
    expect(docs.has("projects/untitled-project.en")).toBe(false);
    const lastDelete = rpc.mock.calls.filter(([fn]) => fn === "delete_missing_documents").at(-1)!;
    expect((lastDelete[1].p_keep as string[]).sort()).toEqual(["blog/rag-gemini-claude-workspace.en", "projects/ai-support-copilot.ja"]);
  });

  test("embeds in batches of at most 100 texts", async () => {
    const { db } = memoryDb();
    const embed = fakeEmbed();
    await runIngest({ ...base, contentDir, db, embed, log: () => {}, batchSize: 2 });
    for (const [texts] of embed.mock.calls) expect((texts as string[]).length).toBeLessThanOrEqual(2);
  });

  test("a 429 is retried with backoff and then succeeds", async () => {
    const { db } = memoryDb();
    let calls = 0;
    const embed = vi.fn(async (texts: string[]) => {
      calls += 1;
      if (calls === 1) throw new EmbedError("quota", 429);
      return texts.map(() => [1]);
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const result = await runIngest({ ...base, contentDir, db, embed, log: () => {}, sleep });
    expect(result.indexed).toBe(3);
    expect(sleep).toHaveBeenCalledWith(expect.any(Number));
    expect(sleep.mock.calls[0]![0]).toBeGreaterThan(0);
  });

  test("a 400 is not retried", async () => {
    const { db } = memoryDb();
    const embed = vi.fn(async () => Promise.reject(new EmbedError("bad", 400)));
    await expect(runIngest({ ...base, contentDir, db, embed, log: () => {} })).rejects.toThrow(/bad|400/);
    expect(embed).toHaveBeenCalledTimes(1);
  });

  test("dry run writes nothing and embeds nothing", async () => {
    const { db, rpc } = memoryDb();
    const embed = fakeEmbed();
    const result = await runIngest({ ...base, contentDir, db, embed, log: () => {}, dryRun: true });
    expect(result).toEqual({ indexed: 3, skipped: 0, deleted: 0 });
    expect(embed).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(([fn]) => fn)).toEqual(["collection_embedding", "list_document_hashes"]);
  });

  test("refuses before embedding when the collection was built with another model", async () => {
    const { db, rpc } = memoryDb({ embedding_model: "text-embedding-3-small", embedding_dims: 768 });
    const embed = fakeEmbed();
    await expect(runIngest({ ...base, contentDir, db, embed })).rejects.toThrow(/text-embedding-3-small\/768.*gemini-embedding-001\/768/);
    expect(embed).not.toHaveBeenCalled();
    expect(rpc.mock.calls.map(([fn]) => fn)).toEqual(["collection_embedding"]);
  });

  test("refuses an EMBEDDING_DIMS other than the vector(768) schema, without calling the database", async () => {
    const { db, rpc } = memoryDb();
    const embed = fakeEmbed();
    await expect(runIngest({ ...base, embedOptions: { ...embedOptions, dims: 1536 }, contentDir, db, embed })).rejects.toThrow(/vector\(768\)/);
    expect(rpc).not.toHaveBeenCalled();
  });

  test("refuses an unknown collection", async () => {
    const { db } = memoryDb(null);
    await expect(runIngest({ ...base, contentDir, db, embed: fakeEmbed() })).rejects.toThrow(/unknown collection about-me/);
  });

  test("dry run checks the collection too", async () => {
    const { db } = memoryDb({ embedding_model: "gemini-embedding-001", embedding_dims: 1536 });
    await expect(runIngest({ ...base, contentDir, db, embed: fakeEmbed(), dryRun: true })).rejects.toThrow(/must match/);
  });
});
