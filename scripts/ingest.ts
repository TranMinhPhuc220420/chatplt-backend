import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { createClient } from "@supabase/supabase-js";
import { callRpc, type Db } from "../src/db";
import { EmbedError, embedTexts, type EmbedOptions } from "../src/embed";
import { SCHEMA_EMBEDDING_DIMS } from "../src/env";
import { chunkSections, cleanMdx, parseContentPath } from "./mdx";
import { loadTitles } from "./titles";

const MAX_BATCH = 100;
const MAX_ATTEMPTS = 5;

export interface IngestOptions {
  contentDir: string;
  collection: string;
  db: Db;
  embed: typeof embedTexts;
  embedOptions: Omit<EmbedOptions, "fetch" | "signal">;
  dryRun?: boolean;
  batchSize?: number;
  log?: (s: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface IngestResult {
  indexed: number;
  skipped: number;
  deleted: number;
}

async function listMdx(contentDir: string): Promise<string[]> {
  const out: string[] = [];
  for (const kind of ["blog", "projects"]) {
    let names: string[] = [];
    try {
      names = await readdir(path.join(contentDir, kind));
    } catch {
      continue;
    }
    for (const name of names.sort()) if (name.endsWith(".mdx")) out.push(`${kind}/${name}`);
  }
  return out;
}

function isRetryable(error: unknown): boolean {
  return error instanceof EmbedError && (error.status === 429 || error.status >= 500 || error.status === 0);
}

/** Calls `embed` with exponential backoff on 429/5xx (Gemini's free tier is rate-limited). */
async function embedWithRetry(texts: string[], opts: IngestOptions): Promise<number[][]> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await opts.embed(texts, "RETRIEVAL_DOCUMENT", opts.embedOptions);
    } catch (error) {
      if (!isRetryable(error) || attempt >= MAX_ATTEMPTS) throw error;
      const delay = 2 ** attempt * 1000;
      opts.log?.(`embedding rate-limited, retrying in ${delay / 1000}s`);
      await sleep(delay);
    }
  }
}

/**
 * The collection row records the model and size its vectors were made with, and the
 * Worker embeds queries with its own EMBEDDING_MODEL/DIMS. Vectors from another model
 * would be stored without error and only make every search return nonsense, so refuse
 * before embedding anything.
 */
async function checkCollectionEmbedding(opts: IngestOptions): Promise<void> {
  const { model, dims } = opts.embedOptions;
  if (dims !== SCHEMA_EMBEDDING_DIMS) {
    throw new Error(`EMBEDDING_DIMS is ${dims}, but chunks.embedding is vector(${SCHEMA_EMBEDDING_DIMS}); changing it needs a schema migration`);
  }
  const rows = await callRpc<{ embedding_model: string; embedding_dims: number }[] | null>(opts.db, "collection_embedding", {
    p_collection_slug: opts.collection,
  });
  const row = rows?.[0];
  if (!row) throw new Error(`unknown collection ${opts.collection}`);
  if (row.embedding_model !== model || row.embedding_dims !== dims) {
    throw new Error(
      `collection ${opts.collection} uses ${row.embedding_model}/${row.embedding_dims}, but EMBEDDING_MODEL/EMBEDDING_DIMS are ${model}/${dims}; ` +
        "they must match the Worker's wrangler.jsonc vars and the collections row",
    );
  }
}

/** Indexes `blog/*.mdx` and `projects/*.mdx` into a collection. Unchanged documents are skipped. */
export async function runIngest(opts: IngestOptions): Promise<IngestResult> {
  const log = opts.log ?? console.log;
  const batchSize = Math.min(opts.batchSize ?? MAX_BATCH, MAX_BATCH);
  await checkCollectionEmbedding(opts);
  const titles = await loadTitles(opts.contentDir);
  const existing = new Map(
    (await callRpc<{ source_key: string; content_hash: string }[] | null>(opts.db, "list_document_hashes", { p_collection_slug: opts.collection }) ?? []).map(
      (r) => [r.source_key, r.content_hash],
    ),
  );

  const result: IngestResult = { indexed: 0, skipped: 0, deleted: 0 };
  const keep: string[] = [];

  const files = await listMdx(opts.contentDir);
  // Pruning keeps only what was found, so finding nothing (a wrong --content-dir)
  // would wipe the index. Stop instead.
  if (files.length === 0) {
    throw new Error(`no .mdx files in ${opts.contentDir}/blog or ${opts.contentDir}/projects; is --content-dir the site's src/content?`);
  }

  for (const rel of files) {
    const meta = parseContentPath(rel);
    if (!meta) {
      log(`skip ${rel}: not <slug>.<en|ja>.mdx`);
      continue;
    }
    const sourceKey = `${meta.kind}/${meta.slug}.${meta.locale}`;
    keep.push(sourceKey);

    let title = titles.get(sourceKey);
    if (!title) {
      log(`warning: no title for ${sourceKey}, using the slug`);
      title = meta.slug;
    }
    const cleaned = cleanMdx(await readFile(path.join(opts.contentDir, rel), "utf8"));
    const hash = createHash("sha256").update(`${title}\n${cleaned}`).digest("hex");
    if (existing.get(sourceKey) === hash) {
      result.skipped += 1;
      continue;
    }

    const sections = chunkSections(cleaned);
    result.indexed += 1;
    if (opts.dryRun) {
      log(`would index ${sourceKey} (${sections.length} chunks)`);
      continue;
    }

    // The title and heading go into the embedded text so a chunk matches questions about its post.
    const inputs = sections.map((s) => `${s.heading ? `${title} — ${s.heading}` : title}\n\n${s.text}`);
    const vectors: number[][] = [];
    for (let i = 0; i < inputs.length; i += batchSize) vectors.push(...(await embedWithRetry(inputs.slice(i, i + batchSize), opts)));

    await callRpc(opts.db, "replace_document_chunks", {
      p_collection_slug: opts.collection,
      p_source_key: sourceKey,
      p_locale: meta.locale,
      p_title: title,
      p_url: `/${meta.locale}/${meta.kind}/${meta.slug}`,
      p_content_hash: hash,
      p_chunks: sections.map((s, ord) => ({ ord, heading: s.heading, content: s.text, embedding: vectors[ord] })),
    });
    log(`indexed ${sourceKey} (${sections.length} chunks)`);
  }

  if (!opts.dryRun) {
    result.deleted = await callRpc<number>(opts.db, "delete_missing_documents", { p_collection_slug: opts.collection, p_keep: keep });
  }
  return result;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing ${name} (set it in .env)`);
  return value;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "content-dir": { type: "string" },
      collection: { type: "string", default: "about-me" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const contentDir = values["content-dir"];
  if (!contentDir) throw new Error("usage: npm run ingest -- --content-dir <path to chatplt/src/content> [--collection about-me] [--dry-run]");

  const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } }) as unknown as Db;
  const result = await runIngest({
    contentDir: path.resolve(contentDir),
    collection: values.collection,
    db,
    embed: embedTexts,
    embedOptions: {
      apiKey: env("GEMINI_API_KEY"),
      model: process.env.EMBEDDING_MODEL || "gemini-embedding-001",
      dims: Number(process.env.EMBEDDING_DIMS || 768),
    },
    dryRun: values["dry-run"],
  });
  console.log(`done: ${result.indexed} indexed, ${result.skipped} unchanged, ${result.deleted} deleted`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
