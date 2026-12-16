import type { AttachmentSkipReason, AttachmentText } from "./prompt";
import { isFilePart, type UIMessageLike } from "./schema";
import { charsForTokens, estimateTokens } from "./tokens";

const MB = 1024 * 1024;
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const TEXT_TYPES = new Set(["text/plain", "text/markdown", "text/x-markdown"]);
const CONVERT_TYPES = new Set(["application/pdf", DOCX]);
const TRUNCATED = "\n[…truncated]";

/** The part of the Workers AI binding this module uses (single-file toMarkdown). */
export interface MarkdownConverter {
  toMarkdown(
    file: { name: string; blob: Blob },
    options?: { conversionOptions?: Record<string, unknown> },
  ): Promise<{ format: string; data?: string; error?: string }>;
}

export interface AttachmentLimits {
  perFileBytes: number;
  totalBytes: number;
  perFileTokens: number;
  totalTokens: number;
}

const DEFAULT_LIMITS: AttachmentLimits = { perFileBytes: 2 * MB, totalBytes: 4 * MB, perFileTokens: 6000, totalTokens: 12_000 };

// Embedded images would be described by a Workers AI model, which spends the free
// Neurons allowance. Text is all the prompt needs.
const CONVERSION_OPTIONS = {
  conversionOptions: { pdf: { images: { convert: false }, metadata: false }, docx: { images: { convert: false } } },
};

function parseDataUrl(url: string): { base64: boolean; payload: string } | null {
  const m = /^data:[^,]*?(;base64)?,(.*)$/s.exec(url);
  return m ? { base64: Boolean(m[1]), payload: m[2]! } : null;
}

/** Decoded size computed from the base64 length, before decoding anything. */
function decodedSize(d: { base64: boolean; payload: string }): number {
  if (!d.base64) return d.payload.length;
  const padding = d.payload.endsWith("==") ? 2 : d.payload.endsWith("=") ? 1 : 0;
  return Math.floor((d.payload.length * 3) / 4) - padding;
}

function decode(d: { base64: boolean; payload: string }): Uint8Array {
  if (!d.base64) return new TextEncoder().encode(decodeURIComponent(d.payload));
  const bin = atob(d.payload);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function truncate(text: string, tokens: number): { text: string; cut: boolean } {
  if (estimateTokens(text) <= tokens) return { text, cut: false };
  return { text: text.slice(0, Math.max(0, charsForTokens(text, tokens) - TRUNCATED.length)) + TRUNCATED, cut: true };
}

function skip(result: AttachmentText, reason: AttachmentSkipReason, note: string): void {
  result.skipReason = reason;
  result.note = note;
}

/** Files that were not read, with a machine-readable reason, for the `data-attachments` part. */
export function skippedAttachments(files: AttachmentText[]): { filename: string; mediaType: string; reason: AttachmentSkipReason }[] {
  return files.flatMap((f) => (f.text === null && f.skipReason ? [{ filename: f.filename, mediaType: f.mediaType, reason: f.skipReason }] : []));
}

/**
 * Reads the files attached to one message (the latest user message) for this turn
 * only. Nothing is stored. Unreadable or oversized files come back with `text: null`,
 * a `note` (so the prompt can mention them without citing them) and a `skipReason`
 * (for the client).
 */
export async function readAttachments(
  message: UIMessageLike,
  ai: MarkdownConverter,
  limits: Partial<AttachmentLimits> = {},
): Promise<AttachmentText[]> {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const out: AttachmentText[] = [];
  let bytesUsed = 0;
  let tokensUsed = 0;

  const files = message.parts.filter(isFilePart);
  for (const [i, part] of files.entries()) {
    const sourceId = `file-${i + 1}`;
    const filename = part.filename?.trim() || sourceId;
    const mediaType = part.mediaType.toLowerCase();
    const result: AttachmentText = { sourceId, filename, mediaType, text: null };
    out.push(result);

    if (!TEXT_TYPES.has(mediaType) && !CONVERT_TYPES.has(mediaType)) {
      skip(result, "unsupported_type", "unsupported type");
      continue;
    }
    const data = parseDataUrl(part.url);
    if (!data) {
      skip(result, "not_inline", "not an inline file");
      continue;
    }
    const size = decodedSize(data);
    if (size > lim.perFileBytes) {
      skip(result, "too_large", `larger than the ${lim.perFileBytes / MB} MB limit`);
      continue;
    }
    if (bytesUsed + size > lim.totalBytes) {
      skip(result, "total_too_large", `over the ${lim.totalBytes / MB} MB total limit`);
      continue;
    }
    bytesUsed += size;

    let text: string;
    try {
      const bytes = decode(data);
      if (TEXT_TYPES.has(mediaType)) {
        text = new TextDecoder("utf-8").decode(bytes).replace(/^﻿/, "");
      } else {
        const converted = await ai.toMarkdown({ name: filename, blob: new Blob([bytes], { type: mediaType }) }, CONVERSION_OPTIONS);
        if (converted.format === "error" || typeof converted.data !== "string") throw new Error("conversion error");
        text = converted.data;
      }
    } catch {
      skip(result, "unreadable", "conversion failed");
      continue;
    }

    const remaining = lim.totalTokens - tokensUsed;
    if (remaining <= 0) {
      skip(result, "text_limit", "skipped: attachment text limit reached");
      continue;
    }
    const cut = truncate(text.trim(), Math.min(lim.perFileTokens, remaining));
    result.text = cut.text;
    if (cut.cut) result.note = "truncated";
    tokensUsed += estimateTokens(cut.text);
  }
  return out;
}
