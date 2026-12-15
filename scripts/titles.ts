import { readFile } from "node:fs/promises";
import path from "node:path";

// A JS string literal in double or single quotes.
const STR = String.raw`("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')`;

function unquote(lit: string): string {
  if (lit.startsWith('"')) return JSON.parse(lit) as string;
  return JSON.parse(`"${lit.slice(1, -1).replace(/\\'/g, "'").replace(/"/g, '\\"')}"`) as string;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/**
 * Titles keyed `"<kind>/<slug>.<locale>"`. Blog titles come from `content/blog.ts`
 * (`slug: "…"` then `title: { en: "…", ja: "…" }`), project titles from
 * `i18n/dictionaries/<locale>.ts` (`"<slug>": { title: "…" }`). Anything that doesn't
 * match is skipped; the ingest falls back to the slug.
 */
export async function loadTitles(contentDir: string): Promise<Map<string, string>> {
  const titles = new Map<string, string>();

  const blog = await readText(path.join(contentDir, "blog.ts"));
  if (blog) {
    const entries = blog.split(/(?=\bslug:\s*["'])/);
    for (const entry of entries) {
      const slug = new RegExp(String.raw`^slug:\s*${STR}`).exec(entry);
      const title = /\btitle:\s*\{([\s\S]*?)\}/.exec(entry);
      if (!slug || !title) continue;
      for (const locale of ["en", "ja"] as const) {
        const m = new RegExp(String.raw`\b${locale}:\s*${STR}`).exec(title[1]!);
        if (m) titles.set(`blog/${unquote(slug[1]!)}.${locale}`, unquote(m[1]!));
      }
    }
  }

  for (const locale of ["en", "ja"] as const) {
    const dict = await readText(path.join(contentDir, "..", "i18n", "dictionaries", `${locale}.ts`));
    if (!dict) continue;
    const re = new RegExp(String.raw`["']([a-z0-9][a-z0-9-]*)["']\s*:\s*\{\s*title:\s*${STR}`, "g");
    for (let m = re.exec(dict); m; m = re.exec(dict)) titles.set(`projects/${m[1]}.${locale}`, unquote(m[2]!));
  }

  return titles;
}
