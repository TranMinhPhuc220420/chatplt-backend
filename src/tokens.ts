// CJK ideographs, kana, hangul and full-width forms: roughly one token per character.
const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯＀-￯]/g;

/** Cheap token estimate: ~1 token per CJK character, ~4 Latin characters per token. */
export function estimateTokens(s: string): number {
  if (!s) return 0;
  const cjk = s.match(CJK)?.length ?? 0;
  if (cjk / s.length > 0.3) return s.length;
  return Math.ceil(s.length / 4);
}

/** Characters that fit in `tokens` for text shaped like `sample`. */
export function charsForTokens(sample: string, tokens: number): number {
  const cjk = sample.match(CJK)?.length ?? 0;
  return sample.length > 0 && cjk / sample.length > 0.3 ? tokens : tokens * 4;
}
