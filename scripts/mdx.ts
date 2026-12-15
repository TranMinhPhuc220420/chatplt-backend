import { charsForTokens, estimateTokens } from "../src/tokens";

export interface Section {
  heading: string | null;
  text: string;
}

export type ContentKind = "blog" | "projects";

/** `blog/<slug>.<locale>.mdx` → parts, or null for anything else. */
export function parseContentPath(relPath: string): { kind: ContentKind; slug: string; locale: "en" | "ja" } | null {
  const m = /^(blog|projects)\/([a-z0-9][a-z0-9-]*)\.(en|ja)\.mdx$/.exec(relPath.replaceAll("\\", "/"));
  if (!m) return null;
  return { kind: m[1] as ContentKind, slug: m[2]!, locale: m[3] as "en" | "ja" };
}

const FENCE = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;

function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|\\{\\s*["'\`]([^"'\`]*)["'\`]\\s*\\})`).exec(attrs);
  return m ? (m[1] ?? m[2] ?? m[3] ?? null) : null;
}

function cleanProse(src: string): string {
  let s = src;
  // MDX comments, possibly multi-line.
  s = s.replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
  // ESM import/export lines.
  s = s.replace(/^(?:import|export)\s.*$/gm, "");
  // <Stats items={[{ value: "…", label: "…" }, …]} /> → "value — label" lines.
  s = s.replace(/<Stats\b[\s\S]*?\/>/g, (block) => {
    const lines: string[] = [];
    const re = /value:\s*["'`]([^"'`]*)["'`]\s*,\s*label:\s*["'`]([^"'`]*)["'`]/g;
    for (let m = re.exec(block); m; m = re.exec(block)) lines.push(`${m[1]} — ${m[2]}`);
    return lines.join("\n");
  });
  // <Callout title="X">body</Callout> → "X: body".
  s = s.replace(/<Callout\b([^>]*)>([\s\S]*?)<\/Callout>/g, (_, attrs: string, body: string) => {
    const title = attr(attrs, "title");
    const text = body.trim().replace(/\s*\n\s*/g, " ");
    return title ? `${title}: ${text}` : text;
  });
  // Any other self-closing component is dropped; other tags are unwrapped.
  s = s.replace(/<[A-Z][\w.]*\b[^>]*\/>/g, "");
  s = s.replace(/<\/?[A-Z][\w.]*\b[^>]*>/g, "");
  return s;
}

/** MDX → plain Markdown suitable for embedding. Code blocks are kept verbatim. */
export function cleanMdx(src: string): string {
  const parts = src.replace(/\r\n/g, "\n").split(FENCE);
  const out = parts.map((part, i) => (i % 2 === 1 ? part : cleanProse(part))).join("");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Splits text longer than `maxTokens` by sentence, hard-cutting sentences that are still too long. */
function splitLong(text: string, maxTokens: number): string[] {
  const sentences = text.split(/(?<=[.!?。！？])\s+/);
  const pieces: string[] = [];
  for (const sentence of sentences) {
    if (estimateTokens(sentence) <= maxTokens) {
      pieces.push(sentence);
      continue;
    }
    const size = charsForTokens(sentence, maxTokens);
    for (let i = 0; i < sentence.length; i += size) pieces.push(sentence.slice(i, i + size));
  }
  return pieces;
}

/** The end of `text` that fits in `tokens`, cut at a word boundary when possible. */
function tail(text: string, tokens: number): string {
  if (estimateTokens(text) <= tokens) return text;
  const cut = text.slice(text.length - charsForTokens(text, tokens));
  const space = cut.indexOf(" ");
  return (space > 0 && space < cut.length / 2 ? cut.slice(space + 1) : cut).trim();
}

function pack(heading: string | null, body: string, maxTokens: number, overlapTokens: number): Section[] {
  const units = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .flatMap((p) => (estimateTokens(p) > maxTokens ? splitLong(p, maxTokens) : [p]));

  const sections: Section[] = [];
  let current: string[] = [];
  let hasNew = false; // whether `current` holds anything beyond the carried overlap
  const size = (parts: string[]) => estimateTokens(parts.join("\n\n"));

  for (const unit of units) {
    if (current.length > 0 && size([...current, unit]) > maxTokens) {
      if (hasNew) sections.push({ heading, text: current.join("\n\n") });
      const overlap = tail(current.at(-1)!, overlapTokens);
      current = overlap && size([overlap, unit]) <= maxTokens ? [overlap] : [];
      hasNew = false;
    }
    current.push(unit);
    hasNew = true;
  }
  if (hasNew) sections.push({ heading, text: current.join("\n\n") });
  return sections;
}

/** Splits Markdown into sections by `#`–`###` headings, then packs each into chunks. */
export function chunkSections(markdown: string, opts: { maxTokens?: number; overlapTokens?: number } = {}): Section[] {
  const maxTokens = opts.maxTokens ?? 600;
  const overlapTokens = opts.overlapTokens ?? 80;
  const raw: { heading: string | null; lines: string[] }[] = [{ heading: null, lines: [] }];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    if (/^(```|~~~)/.test(line)) inFence = !inFence;
    const h = inFence ? null : /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) raw.push({ heading: h[1]!, lines: [] });
    else raw.at(-1)!.lines.push(line);
  }
  return raw.flatMap((s) => pack(s.heading, s.lines.join("\n").trim(), maxTokens, overlapTokens));
}
