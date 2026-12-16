import { describe, expect, test, vi } from "vitest";
import { readAttachments, skippedAttachments, type MarkdownConverter } from "../src/attachments";
import type { UIMessageLike } from "../src/schema";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const dataUrl = (mediaType: string, body: string) => `data:${mediaType};base64,${b64(body)}`;
const fileOfSize = (bytes: number) => `data:application/pdf;base64,${Buffer.alloc(bytes, 1).toString("base64")}`;

const msg = (...files: { mediaType: string; filename?: string; url: string }[]): UIMessageLike => ({
  role: "user",
  parts: [{ type: "text", text: "see files" }, ...files.map((f) => ({ type: "file" as const, ...f }))],
});

function fakeAi(data = "converted") {
  const toMarkdown = vi.fn(async (file: { name: string; blob: Blob }) => ({
    id: "1",
    name: file.name,
    mimeType: file.blob.type,
    format: "markdown" as const,
    tokens: 1,
    data,
  }));
  return { ai: { toMarkdown } as unknown as MarkdownConverter, toMarkdown };
}

describe("readAttachments", () => {
  test("decodes text/plain data URLs", async () => {
    const { ai } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "text/plain", filename: "a.txt", url: dataUrl("text/plain", "hello こんにちは") }), ai);
    expect(a).toMatchObject({ sourceId: "file-1", filename: "a.txt", mediaType: "text/plain", text: "hello こんにちは" });
  });

  test("decodes markdown and strips a UTF-8 BOM", async () => {
    const { ai } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "text/markdown", filename: "a.md", url: dataUrl("text/markdown", "﻿# Title") }), ai);
    expect(a!.text).toBe("# Title");
  });

  test("PDF and DOCX go through toMarkdown with image conversion off", async () => {
    const { ai, toMarkdown } = fakeAi("pdf text");
    const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    const out = await readAttachments(
      msg({ mediaType: "application/pdf", filename: "a.pdf", url: fileOfSize(10) }, { mediaType: docx, filename: "b.docx", url: `data:${docx};base64,${b64("x")}` }),
      ai,
    );
    expect(out.map((a) => a.text)).toEqual(["pdf text", "pdf text"]);
    expect(out.map((a) => a.sourceId)).toEqual(["file-1", "file-2"]);
    const [file, options] = toMarkdown.mock.calls[0]! as unknown as [{ name: string; blob: Blob }, { conversionOptions: { pdf: { images: { convert: boolean } } } }];
    expect(file.name).toBe("a.pdf");
    expect(file.blob.type).toBe("application/pdf");
    expect(file.blob.size).toBe(10);
    expect(options.conversionOptions.pdf.images.convert).toBe(false);
  });

  test("a file over 2 MB is skipped without calling toMarkdown", async () => {
    const { ai, toMarkdown } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "application/pdf", filename: "big.pdf", url: fileOfSize(3 * 1024 * 1024) }), ai);
    expect(a!.text).toBeNull();
    expect(a!.note).toMatch(/2 MB/);
    expect(a!.skipReason).toBe("too_large");
    expect(toMarkdown).not.toHaveBeenCalled();
  });

  test("files beyond 4 MB in total are skipped", async () => {
    const { ai } = fakeAi();
    const f = { mediaType: "application/pdf", url: fileOfSize(1.5 * 1024 * 1024) };
    const out = await readAttachments(msg({ ...f, filename: "1.pdf" }, { ...f, filename: "2.pdf" }, { ...f, filename: "3.pdf" }), ai);
    expect(out.map((a) => a.text === null)).toEqual([false, false, true]);
    expect(out[2]!.note).toMatch(/4 MB/);
    expect(out[2]!.skipReason).toBe("total_too_large");
  });

  test("long text is truncated to about 6000 tokens with a marker", async () => {
    const { ai } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "text/plain", filename: "long.txt", url: dataUrl("text/plain", "word ".repeat(10_000)) }), ai);
    expect(a!.text!.length).toBeLessThanOrEqual(6000 * 4 + 50);
    expect(a!.text!.endsWith("[…truncated]")).toBe(true);
    expect(a!.note).toMatch(/truncated/);
    expect(a!.skipReason).toBeUndefined();
  });

  test("total extracted text is capped at about 12000 tokens", async () => {
    const { ai } = fakeAi();
    const f = (n: number) => ({ mediaType: "text/plain", filename: `${n}.txt`, url: dataUrl("text/plain", "word ".repeat(5_000)) });
    const out = await readAttachments(msg(f(1), f(2), f(3), f(4)), ai);
    const total = out.reduce((sum, a) => sum + (a.text?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(12_000 * 4 + 100);
    expect(out.at(-1)).toMatchObject({ text: null, skipReason: "text_limit" });
  });

  test("unsupported types are not read", async () => {
    const { ai, toMarkdown } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "image/png", filename: "x.png", url: "data:image/png;base64,AAAA" }), ai);
    expect(a).toMatchObject({ text: null, note: "unsupported type", skipReason: "unsupported_type" });
    expect(toMarkdown).not.toHaveBeenCalled();
  });

  test("non-data URLs are not fetched", async () => {
    const { ai } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "text/plain", filename: "x.txt", url: "https://evil.test/x.txt" }), ai);
    expect(a).toMatchObject({ text: null, skipReason: "not_inline" });
  });

  test("a failing conversion only affects that file", async () => {
    const toMarkdown = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ format: "markdown", data: "ok", name: "b.pdf" });
    const ai = { toMarkdown } as unknown as MarkdownConverter;
    const f = { mediaType: "application/pdf", url: fileOfSize(5) };
    const out = await readAttachments(msg({ ...f, filename: "a.pdf" }, { ...f, filename: "b.pdf" }), ai);
    expect(out[0]).toMatchObject({ text: null, note: "conversion failed", skipReason: "unreadable" });
    expect(out[1]!.text).toBe("ok");
  });

  test("a conversion error response is reported as unreadable", async () => {
    const ai = { toMarkdown: vi.fn().mockResolvedValue({ format: "error", error: "bad pdf", name: "a.pdf" }) } as unknown as MarkdownConverter;
    const [a] = await readAttachments(msg({ mediaType: "application/pdf", filename: "a.pdf", url: fileOfSize(5) }), ai);
    expect(a).toMatchObject({ text: null, note: "conversion failed", skipReason: "unreadable" });
  });

  test("missing filename gets a default name", async () => {
    const { ai } = fakeAi();
    const [a] = await readAttachments(msg({ mediaType: "text/plain", url: dataUrl("text/plain", "x") }), ai);
    expect(a!.filename).toBe("file-1");
  });

  test("a message without files returns an empty list", async () => {
    const { ai } = fakeAi();
    expect(await readAttachments({ role: "user", parts: [{ type: "text", text: "hi" }] }, ai)).toEqual([]);
  });
});

describe("skippedAttachments", () => {
  test("lists only the files that were not read, with their reason", async () => {
    const { ai } = fakeAi();
    const out = await readAttachments(
      msg(
        { mediaType: "text/plain", filename: "ok.txt", url: dataUrl("text/plain", "fine") },
        { mediaType: "application/pdf", filename: "big.pdf", url: fileOfSize(3 * 1024 * 1024) },
        { mediaType: "text/plain", filename: "remote.txt", url: "https://x.test/remote.txt" },
        { mediaType: "image/png", filename: "pic.png", url: "data:image/png;base64,AAAA" },
      ),
      ai,
    );
    expect(skippedAttachments(out)).toEqual([
      { filename: "big.pdf", mediaType: "application/pdf", reason: "too_large" },
      { filename: "remote.txt", mediaType: "text/plain", reason: "not_inline" },
      { filename: "pic.png", mediaType: "image/png", reason: "unsupported_type" },
    ]);
  });

  test("is empty when every file was read", () => {
    expect(skippedAttachments([{ sourceId: "file-1", filename: "a.txt", mediaType: "text/plain", text: "x" }])).toEqual([]);
  });
});
