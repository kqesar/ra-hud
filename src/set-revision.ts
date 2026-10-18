/**
 * Has the set been revised since its logic was cached?
 *
 * The achievement logic comes from the Connect API once per game and is cached
 * on disk without an expiry (src/ra-connect.ts): a set changes rarely, and
 * refetching it on every launch would make the daemon heavier than RetroArch.
 * But when a set *is* revised -- achievements added, removed, promoted from
 * unofficial -- RetroArch picks the new logic up at the next game load while the
 * cache keeps the old one for good: new achievements get no tracker, no radar
 * row, no place, and nothing says why.
 *
 * The web set the daemon already fetches for the achievement list names the
 * official achievements. Comparing its ids with the cached logic's costs no
 * request, and a difference is the revision signal.
 */

/**
 * RA reserves a block of very high ids for the client-integrity achievements it
 * injects into every set ("Warning: Unknown Emulator"). Never real
 * achievements, and absent from the web API.
 */
export const LOCAL_ACHIEVEMENT_ID_FLOOR = 100_000_000;

/** `Flags` of an official (core) achievement; 5 is unofficial. */
const OFFICIAL = 3;

/** The official achievement ids of a Connect patch, injected ones excluded. */
export function officialIds(achievements: ReadonlyArray<{ ID: number; Flags?: number | null | undefined }>): Set<number> {
  const ids = new Set<number>();
  for (const a of achievements) {
    if (a.Flags === OFFICIAL && a.ID < LOCAL_ACHIEVEMENT_ID_FLOOR) ids.add(a.ID);
  }
  return ids;
}

export type SetDrift = { added: number[]; removed: number[] };

/**
 * What the web set holds that the cached logic does not (`added`), and the
 * reverse (`removed`). Null when the two agree. An empty web set says nothing
 * -- a failed or partial answer must not throw the cache away.
 */
export function setDrift(webIds: Iterable<number>, logicIds: ReadonlySet<number>): SetDrift | null {
  const web = new Set(webIds);
  if (web.size === 0) return null;
  const added = [...web].filter((id) => !logicIds.has(id)).sort((a, b) => a - b);
  const removed = [...logicIds].filter((id) => !web.has(id)).sort((a, b) => a - b);
  return added.length === 0 && removed.length === 0 ? null : { added, removed };
}
