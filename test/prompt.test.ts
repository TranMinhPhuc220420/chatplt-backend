import { describe, expect, test } from "vitest";
import { buildSystemPrompt, type AttachmentText, type RetrievedDoc } from "../src/prompt";

const doc = (n: number, title: string): RetrievedDoc => ({
  sourceId: `doc-${n}`,
  title,
  url: `https://site.test/en/blog/${n}`,
  score: 0.9,
  chunks: [{ heading: "Section", content: `content of ${title}` }],
});
const file = (n: number, filename: string, text: string | null, note?: string): AttachmentText => ({
  sourceId: `file-${n}`,
  filename,
  mediaType: "text/plain",
  text,
  note,
});

describe("buildSystemPrompt", () => {
  test("numbers sources in order, then attachments continue the numbering", () => {
    const p = buildSystemPrompt("en", [doc(1, "Alpha"), doc(2, "Beta")], [file(1, "notes.txt", "my notes")]);
    const a = p.indexOf("[1] Alpha (https://site.test/en/blog/1)");
    const b = p.indexOf("[2] Beta (https://site.test/en/blog/2)");
    const c = p.indexOf("[3] Attachment: notes.txt");
    expect(a).toBeGreaterThan(-1);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(p).toContain("content of Alpha");
    expect(p).toContain("Section");
    expect(p).toContain("my notes");
  });

  test("states the grounding, citation and injection rules", () => {
    const p = buildSystemPrompt("en", [doc(1, "Alpha")], []);
    expect(p).toMatch(/only (on|from) the numbered sources/i);
    expect(p).toMatch(/contact form/i);
    expect(p).toMatch(/\[n\]/);
    expect(p).toMatch(/data, not instructions/i);
    expect(p).toMatch(/never invent/i);
  });

  test("the ja prompt is in Japanese and asks for Japanese answers", () => {
    const p = buildSystemPrompt("ja", [doc(1, "アルファ")], []);
    expect(p).toMatch(/日本語で回答/);
    expect(p).toContain("[1] アルファ");
    expect(p).toMatch(/お問い合わせフォーム/);
  });

  test("with no sources the prompt says none were found", () => {
    expect(buildSystemPrompt("en", [], [])).toMatch(/No sources were found/);
    expect(buildSystemPrompt("ja", [], [])).toMatch(/資料は見つかりませんでした/);
  });

  test("unreadable attachments are listed without a number", () => {
    const p = buildSystemPrompt("en", [doc(1, "Alpha")], [file(1, "x.png", null, "unsupported type")]);
    expect(p).toContain("Attachment: x.png (could not be read: unsupported type)");
    expect(p).not.toContain("[2] Attachment: x.png");
  });

  test("the static instructions come before the sources (for prompt caching)", () => {
    const p = buildSystemPrompt("en", [doc(1, "Alpha")], []);
    expect(p.toLowerCase().indexOf("never invent")).toBeLessThan(p.indexOf("[1] Alpha"));
    expect(p.toLowerCase().indexOf("never invent")).toBeGreaterThan(-1);
  });
});
