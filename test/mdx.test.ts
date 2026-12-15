import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { chunkSections, cleanMdx, parseContentPath } from "../scripts/mdx";
import { estimateTokens } from "../src/tokens";

const sample = readFileSync(path.join(import.meta.dirname, "fixtures/src/content/blog/rag-gemini-claude-workspace.en.mdx"), "utf8");

describe("cleanMdx", () => {
  const out = cleanMdx(sample);

  test("drops MDX comments and imports", () => {
    expect(out).not.toContain("Sample post");
    expect(out).not.toContain("import Something");
  });

  test("Callout becomes 'Title: body'", () => {
    expect(out).toContain("Adoption is a UX problem: The first prototype was a separate web app.");
    expect(out).not.toContain("<Callout");
    expect(out).not.toContain("</Callout>");
  });

  test("Stats becomes value — label lines", () => {
    expect(out).toContain("-62% — time to first response");
    expect(out).toContain("38% — drafts sent without edits");
    expect(out).not.toContain("<Stats");
  });

  test("keeps headings, lists, blockquotes and code", () => {
    const md = cleanMdx("## H\n\n- item\n\n> quote\n\n```ts\nconst a = <T,>(x: T) => x;\n```\n");
    expect(md).toContain("## H");
    expect(md).toContain("- item");
    expect(md).toContain("> quote");
    expect(md).toContain("const a = <T,>(x: T) => x;");
  });
});

describe("chunkSections", () => {
  test("chunks by ## and ### with the heading kept", () => {
    const sections = chunkSections(cleanMdx(sample));
    expect(sections.map((s) => s.heading)).toEqual([null, "The problem", "Japanese text needs its own care"]);
    expect(sections[0]!.text).toContain("Intro paragraph");
    expect(sections[1]!.text).toContain("400 customer emails");
    expect(sections[1]!.text).not.toContain("## The problem");
  });

  test("drops empty sections", () => {
    expect(chunkSections("## Empty\n\n## Full\n\ntext")).toEqual([{ heading: "Full", text: "text" }]);
  });

  test("splits a long section on paragraph boundaries with overlap", () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} ` + "word ".repeat(100));
    const sections = chunkSections(`## Long\n\n${paragraphs.join("\n\n")}`, { maxTokens: 600, overlapTokens: 80 });
    expect(sections.length).toBeGreaterThan(1);
    for (const s of sections) {
      expect(s.heading).toBe("Long");
      expect(estimateTokens(s.text)).toBeLessThanOrEqual(600);
    }
    // The second chunk starts with text from the end of the first chunk (overlap).
    const overlap = sections[1]!.text.split("\n\n")[0]!;
    expect(overlap.length).toBeGreaterThan(0);
    expect(estimateTokens(overlap)).toBeLessThanOrEqual(80);
    expect(sections[0]!.text.endsWith(overlap)).toBe(true);
    // Every paragraph appears somewhere.
    for (let i = 0; i < 12; i++) expect(sections.some((s) => s.text.includes(`Paragraph ${i} `))).toBe(true);
  });

  test("a single paragraph longer than the limit is split by sentences or hard-cut", () => {
    const sections = chunkSections("## X\n\n" + "a".repeat(10_000), { maxTokens: 600, overlapTokens: 80 });
    for (const s of sections) expect(estimateTokens(s.text)).toBeLessThanOrEqual(600);
    expect(sections.map((s) => s.text).join("").length).toBeGreaterThanOrEqual(10_000);
  });
});

describe("estimateTokens", () => {
  test("counts CJK text per char", () => {
    expect(estimateTokens("検索拡張")).toBe(4);
  });
  test("counts Latin text at about 4 chars per token", () => {
    expect(estimateTokens("abcdefgh")).toBe(2);
  });
});

describe("parseContentPath", () => {
  test("parses blog and project paths", () => {
    expect(parseContentPath("blog/rag-x.ja.mdx")).toEqual({ kind: "blog", slug: "rag-x", locale: "ja" });
    expect(parseContentPath("projects/booking-saas.en.mdx")).toEqual({ kind: "projects", slug: "booking-saas", locale: "en" });
  });
  test("rejects other paths", () => {
    expect(parseContentPath("blog/x.mdx")).toBeNull();
    expect(parseContentPath("blog/x.fr.mdx")).toBeNull();
    expect(parseContentPath("other/x.en.mdx")).toBeNull();
  });
});
