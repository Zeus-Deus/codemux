const BOUNDARY_CHARS = new Set([" ", "-", "_", ".", "/", "\\", ":", "@", "~", "("]);

function isCamelHump(text: string, index: number): boolean {
  if (index === 0) return false;
  const ch = text[index];
  const prev = text[index - 1];
  return ch >= "A" && ch <= "Z" && prev >= "a" && prev <= "z";
}

export function fuzzyScore(text: string, query: string): number | null {
  if (query.length === 0) return 0;
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  if (needle.length > haystack.length) return null;

  let score = 0;
  let cursor = 0;
  let previous = -2;

  for (let qi = 0; qi < needle.length; qi++) {
    const at = haystack.indexOf(needle[qi], cursor);
    if (at === -1) return null;

    if (at === 0) score += 16;
    else if (BOUNDARY_CHARS.has(haystack[at - 1])) score += 12;
    else if (isCamelHump(text, at)) score += 8;

    if (at === previous + 1) score += 8;
    score -= Math.min(at - cursor, 8);

    cursor = at + 1;
    previous = at;
  }

  if (haystack.startsWith(needle)) score += 40;
  else if (haystack.includes(needle)) score += 20;

  score -= Math.min(haystack.length - needle.length, 30) * 0.1;

  return score;
}

export function fuzzyMatch(text: string, query: string): boolean {
  return fuzzyScore(text, query) !== null;
}

export function fuzzyFilter<T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string,
): T[] {
  const trimmed = query.trim();
  if (trimmed === "") return [...items];

  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const score = fuzzyScore(toText(item), trimmed);
    if (score !== null) scored.push({ item, score });
  }

  return scored.sort((a, b) => b.score - a.score).map((entry) => entry.item);
}
