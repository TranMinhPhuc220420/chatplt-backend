export type EmbedTaskType = "RETRIEVAL_QUERY" | "RETRIEVAL_DOCUMENT";

export interface EmbedOptions {
  apiKey: string;
  model: string;
  dims: number;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

/** A failed embedding call. `status` is the HTTP status (0 for network/shape errors). */
export class EmbedError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "EmbedError";
  }
}

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

/** Embeds texts with the Gemini API (batch endpoint). Used by the Worker and the ingest script. */
export async function embedTexts(texts: string[], taskType: EmbedTaskType, opts: EmbedOptions): Promise<number[][]> {
  if (texts.length === 0) return [];
  const doFetch = opts.fetch ?? fetch;
  const res = await doFetch(`${BASE}/${opts.model}:batchEmbedContents`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
    body: JSON.stringify({
      requests: texts.map((text) => ({
        model: `models/${opts.model}`,
        content: { parts: [{ text }] },
        taskType,
        outputDimensionality: opts.dims,
      })),
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw new EmbedError(`embedding request failed with ${res.status}`, res.status);

  const body = (await res.json()) as { embeddings?: { values?: number[] }[] };
  const vectors = (body.embeddings ?? []).map((e) => e.values ?? []);
  if (vectors.length !== texts.length || vectors.some((v) => v.length === 0)) {
    throw new EmbedError("embedding response has the wrong shape", 0);
  }
  return vectors;
}
