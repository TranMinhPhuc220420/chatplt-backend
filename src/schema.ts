import { z } from "zod";

/** Max characters in the user's latest message. */
export const MAX_QUESTION_CHARS = 4000;
export const MAX_MESSAGES = 200;

const TextPart = z.object({ type: z.literal("text"), text: z.string() });
const FilePart = z.object({
  type: z.literal("file"),
  mediaType: z.string(),
  filename: z.string().optional(),
  url: z.string(),
});
// Other UI parts (reasoning, step-start, sources, data-*) are kept but ignored.
const OtherPart = z.looseObject({ type: z.string() });
const Part = z.union([TextPart, FilePart, OtherPart]);

const Message = z.object({
  id: z.string().optional(),
  role: z.enum(["user", "assistant", "system"]),
  parts: z.array(Part),
});

export type UIMessageLike = z.infer<typeof Message>;
export type TextPartT = z.infer<typeof TextPart>;
export type FilePartT = z.infer<typeof FilePart>;

export function isTextPart(p: { type: string }): p is TextPartT {
  return p.type === "text" && typeof (p as TextPartT).text === "string";
}

export function isFilePart(p: { type: string }): p is FilePartT {
  return p.type === "file" && typeof (p as FilePartT).url === "string";
}

function messageText(m: UIMessageLike): string {
  return m.parts
    .filter(isTextPart)
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join(" ")
    .trim();
}

/**
 * A message's text for the LLM and for retrieval. A message with files but no
 * text (the composer allows that) becomes "[attached: a.pdf, b.docx]", so the
 * turn is never silently dropped.
 */
export function turnText(m: UIMessageLike): string {
  const text = messageText(m);
  if (text) return text;
  const files = m.parts.filter((p) => p.type === "file").map((p) => (p as { filename?: string }).filename || "file");
  return files.length ? `[attached: ${files.join(", ")}]` : "";
}

/** The body the frontend's DefaultChatTransport sends, plus `model` and `locale`. */
export const ChatRequest = z
  .object({
    id: z.string().max(100).optional(),
    messages: z.array(Message).min(1).max(MAX_MESSAGES),
    trigger: z.string().optional(),
    messageId: z.string().optional(),
    model: z.string().optional(),
    locale: z
      .string()
      .optional()
      .transform((l): "en" | "ja" => (l === "ja" ? "ja" : "en")),
  })
  .superRefine((req, ctx) => {
    const last = req.messages.at(-1);
    if (!last || last.role !== "user") {
      ctx.addIssue({ code: "custom", message: "last message must be from the user", path: ["messages"] });
      return;
    }
    if (!turnText(last)) {
      ctx.addIssue({ code: "custom", message: "last message has no text or files", path: ["messages"] });
      return;
    }
    if (messageText(last).length > MAX_QUESTION_CHARS) {
      ctx.addIssue({ code: "custom", message: "question too long", path: ["messages"] });
    }
  });

export type ChatRequest = z.infer<typeof ChatRequest>;

export function lastUserMessage(req: ChatRequest): UIMessageLike {
  // The schema guarantees the last message exists and is from the user.
  return req.messages.at(-1)!;
}

export function lastUserText(req: ChatRequest): string {
  return messageText(lastUserMessage(req));
}

/** The last `maxTurns` user/assistant messages as plain text, for the LLM. */
export function toTextTurns(req: ChatRequest, maxTurns: number): { role: "user" | "assistant"; text: string }[] {
  const turns: { role: "user" | "assistant"; text: string }[] = [];
  for (const m of req.messages) {
    if (m.role === "system") continue;
    const text = turnText(m);
    if (text) turns.push({ role: m.role, text });
  }
  return turns.slice(-maxTurns);
}
