/**
 * Sittings of content RetroAchievements does not know: a randomizer seed, a
 * hack, a prototype. RA has no game for them, so they carry no game id and stay
 * out of every per-game figure; but they are real evenings of play, and the
 * overview counts them, grouped into a family.
 *
 * The family is the folder the ROM sits in, from the full path rcheevos logs
 * (`Identifying game: … (/roms/alttpr/<seed>.sfc)` → `alttpr`): seeds are kept
 * together by the player already, and every seed is a different file. Without
 * a path, the name before " - " (the ALttPR file-name convention,
 * `alttpr - Daily Challenge_…`), else the whole name.
 */

/** Shorter than this, a sitting of unknown content is a test, not an evening. */
export const UNKNOWN_SITTING_MIN_MS = 2 * 60_000;

export function familyOf(path: string | null, content: string): string {
  if (path) {
    // An archive member reads "set.zip#rom.sfc": the archive's folder.
    const parts = path.split("#")[0]!.split("/").filter((part) => part !== "");
    if (parts.length >= 2) return parts[parts.length - 2]!;
  }
  const dash = content.indexOf(" - ");
  return dash > 0 ? content.slice(0, dash) : content;
}

/**
 * Whether a closing sitting is kept: always for a game RA knows; for unknown
 * content, only past the minimum. Tools testing a seed load it for a minute or
 * two (0.8 to 1.9 min on 2026-10-18); a real sitting runs far longer.
 */
export function keepSitting(unknownContent: boolean, durationMs: number): boolean {
  return !unknownContent || durationMs >= UNKNOWN_SITTING_MIN_MS;
}
