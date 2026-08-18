/**
 * Does RA's game title describe the ROM RetroArch says is loaded?
 *
 * This replaces timing heuristics for "has RA caught up with the game change".
 * Timestamps and id baselines are indirect and fail in ordinary cases -- a fresh
 * daemon has no baseline, and RA refreshes rich presence only every ~2 minutes,
 * so both signals report "still syncing" long after the data is correct.
 * Comparing the titles answers the actual question.
 *
 * Matching is token-based rather than literal because the two names come from
 * different worlds: RA uses catalogue titles ("The Legend of Zelda: A Link to
 * the Past") while RetroArch reports a filename ("Legend of Zelda, The - A Link
 * to the Past (USA)"). Dropping bracketed region/revision tags, punctuation and
 * articles makes those converge.
 */
const STOPWORDS = new Set(["the", "a", "an", "of", "and", "de", "le", "la"]);

function tokenize(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .split(" ")
      .filter((token) => token.length > 0 && !STOPWORDS.has(token)),
  );
}

function numbers(tokens: Set<string>): string {
  return [...tokens].filter((token) => /^\d+$/.test(token)).sort().join(",");
}

/** Fraction of the shorter title's words that appear in the other one. */
export function titlesLikelyMatch(
  raTitle: string | null | undefined,
  romName: string | null | undefined,
): boolean {
  if (!raTitle || !romName) return false;

  const left = tokenize(raTitle);
  const right = tokenize(romName);
  if (left.size === 0 || right.size === 0) return false;

  // Sequel numbers must agree exactly. Word overlap alone rates "Sonic the
  // Hedgehog 2" and "Sonic the Hedgehog 3" at 0.67 -- a match, and wrong.
  if (numbers(left) !== numbers(right)) return false;

  let common = 0;
  for (const token of left) if (right.has(token)) common += 1;

  return common / Math.min(left.size, right.size) >= 0.6;
}
