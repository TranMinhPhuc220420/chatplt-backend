import { callRpc, type Db } from "./db";
import { embedTexts } from "./embed";
import type { Config } from "./env";
import type { RetrievedDoc } from "./prompt";
import { turnText, type ChatRequest } from "./schema";
import { estimateTokens } from "./tokens";

const MAX_DOCS = 5;
// In tokens, not characters: 40 characters is ~10 English tokens but a whole Japanese
// question ("Cloud Runのコールドスタート対策は?" is 22 characters).
export const SHORT_FOLLOW_UP_TOKENS = 10;

interface MatchRow {
  document_id: string;
  title: string;
  url: string;
  heading: string | null;
  content: string;
  score: number;
}

/** The latest question, prefixed by the previous one when it is a short follow-up ("why?"). */
export function buildRetrievalQuery(req: ChatRequest): string {
  const users = req.messages.filter((m) => m.role === "user").map(turnText).filter(Boolean);
  const last = users.at(-1) ?? "";
  const previous = users.at(-2);
  return estimateTokens(last) < SHORT_FOLLOW_UP_TOKENS && previous ? `${previous}\n${last}` : last;
}

/** Top chunks for the query, grouped into at most 5 documents ordered by their best chunk. */
export async function retrieve(
  db: Db,
  query: string,
  locale: "en" | "ja",
  config: Config,
  embed: typeof embedTexts = embedTexts,
  signal?: AbortSignal,
): Promise<RetrievedDoc[]> {
  const [vector] = await embed([query], "RETRIEVAL_QUERY", {
    apiKey: config.geminiApiKey,
    model: config.embeddingModel,
    dims: config.embeddingDims,
    signal,
  });
  const rows = await callRpc<MatchRow[] | null>(db, "match_chunks", {
    query_embedding: vector,
    collection_slug: config.collectionSlug,
    p_locale: locale,
    match_count: config.retrievalTopK,
    min_score: config.retrievalMinScore,
    // The database refuses a query embedded with another model or size than the collection.
    p_embedding_model: config.embeddingModel,
  });

  const docs = new Map<string, RetrievedDoc>();
  for (const r of [...(rows ?? [])].sort((a, b) => b.score - a.score)) {
    let doc = docs.get(r.document_id);
    if (!doc) {
      if (docs.size >= MAX_DOCS) continue;
      doc = { sourceId: `doc-${docs.size + 1}`, title: r.title, url: config.siteUrl + r.url, chunks: [], score: r.score };
      docs.set(r.document_id, doc);
    }
    doc.chunks.push({ heading: r.heading, content: r.content });
  }
  return [...docs.values()];
}
