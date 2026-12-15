import path from "node:path";
import { expect, test } from "vitest";
import { loadTitles } from "../scripts/titles";

const contentDir = path.join(import.meta.dirname, "fixtures/src/content");

test("loadTitles reads blog titles from blog.ts and project titles from dictionaries", async () => {
  const titles = await loadTitles(contentDir);
  expect(titles.get("blog/rag-gemini-claude-workspace.en")).toBe("Shipping RAG inside Google Workspace with Gemini and Claude");
  expect(titles.get("blog/rag-gemini-claude-workspace.ja")).toBe("Gemini と Claude で Google Workspace に RAG を組み込む");
  expect(titles.get("projects/ai-support-copilot.en")).toBe("AI Support Copilot");
  expect(titles.get("projects/ai-support-copilot.ja")).toBe("AI サポートコパイロット");
});

test("loadTitles unescapes quoted strings", async () => {
  const titles = await loadTitles(contentDir);
  expect(titles.get("blog/escaped-title.en")).toBe('It\'s "quoted"');
});

test("loadTitles returns an empty map when files are missing", async () => {
  const titles = await loadTitles("/nonexistent/content");
  expect(titles.size).toBe(0);
});
