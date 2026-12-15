import { describe, expect, test } from "vitest";
import { ChatRequest, lastUserText, toTextTurns } from "../src/schema";

const user = (text: string, extra: object[] = []) => ({ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }, ...extra] });
const assistant = (text: string) => ({ id: crypto.randomUUID(), role: "assistant", parts: [{ type: "text", text }] });

describe("ChatRequest", () => {
  test("accepts the frontend body and defaults locale to en", () => {
    const r = ChatRequest.parse({ id: "c1", trigger: "submit-message", model: "claude", messages: [user("hi")] });
    expect(r.locale).toBe("en");
    expect(r.model).toBe("claude");
  });

  test("unknown locale becomes en; ja is kept", () => {
    expect(ChatRequest.parse({ messages: [user("hi")], locale: "fr" }).locale).toBe("en");
    expect(ChatRequest.parse({ messages: [user("hi")], locale: "ja" }).locale).toBe("ja");
  });

  test("rejects more than 200 messages", () => {
    const messages = Array.from({ length: 201 }, (_, i) => (i % 2 === 0 ? user("q") : assistant("a")));
    expect(ChatRequest.safeParse({ messages }).success).toBe(false);
  });

  test("rejects a last user message with neither text nor files", () => {
    expect(ChatRequest.safeParse({ messages: [{ id: "1", role: "user", parts: [{ type: "text", text: "  " }] }] }).success).toBe(false);
  });

  test("a file-only user message becomes an [attached: …] turn", () => {
    const file = (filename: string) => ({ type: "file", mediaType: "application/pdf", filename, url: "data:application/pdf;base64,AA==" });
    const r = ChatRequest.parse({ messages: [user("q"), assistant("a"), { id: "3", role: "user", parts: [file("cv.pdf"), file("b.pdf")] }] });
    expect(toTextTurns(r, 12).at(-1)).toEqual({ role: "user", text: "[attached: cv.pdf, b.pdf]" });
  });

  test("rejects when the last message is not from the user", () => {
    expect(ChatRequest.safeParse({ messages: [user("q"), assistant("a")] }).success).toBe(false);
  });

  test("rejects last user text over 4000 chars", () => {
    expect(ChatRequest.safeParse({ messages: [user("x".repeat(4001))] }).success).toBe(false);
    expect(ChatRequest.safeParse({ messages: [user("x".repeat(4000))] }).success).toBe(true);
  });

  test("keeps unknown part types without failing", () => {
    const r = ChatRequest.parse({ messages: [user("hi", [{ type: "step-start" }])] });
    expect(r.messages[0]!.parts).toHaveLength(2);
  });
});

describe("helpers", () => {
  test("lastUserText joins text parts with a space and trims", () => {
    const r = ChatRequest.parse({ messages: [{ role: "user", parts: [{ type: "text", text: " a " }, { type: "file", mediaType: "text/plain", url: "data:," }, { type: "text", text: "b " }] }] });
    expect(lastUserText(r)).toBe("a b");
  });

  test("toTextTurns keeps the last 12 user/assistant text turns and drops file parts", () => {
    const messages = [];
    for (let i = 0; i < 10; i++) messages.push(user(`q${i}`), assistant(`a${i}`));
    messages.push(user("last", [{ type: "file", mediaType: "text/plain", filename: "f.txt", url: "data:,x" }]));
    const turns = toTextTurns(ChatRequest.parse({ messages }), 12);
    expect(turns).toHaveLength(12);
    expect(turns.at(-1)).toEqual({ role: "user", text: "last" });
    expect(turns[0]).toEqual({ role: "assistant", text: "a4" });
  });

  test("toTextTurns skips messages that have no text", () => {
    const r = ChatRequest.parse({ messages: [{ role: "assistant", parts: [{ type: "step-start" }] }, user("q")] });
    expect(toTextTurns(r, 12)).toEqual([{ role: "user", text: "q" }]);
  });
});
