import {
  UNKNOWN_VERDICT,
  verdictMatchesContent,
  type RcheevosVerdict,
} from "./retroarch-log.ts";

/**
 * Why the panel stays hidden although a game is loaded.
 *
 * A panel with nothing to show is worse than no panel: it eats the pillarbox and
 * sits on "syncing" for the whole sitting, because RA will never describe a game
 * it has no session for. Each reason below is a case where RetroAchievements has
 * nothing for this content.
 *
 *   identifying       rcheevos is still asking RA about the ROM. Hidden for a
 *                     bounded grace, so an unknown ROM does not flash the panel.
 *   unrecognized      RA does not know the hash: a randomizer seed, a hack, a
 *                     prototype, a bad dump.
 *   no-achievements   RA knows the game, but its set is empty.
 *   achievements-off  `cheevos_enable` is off, so rcheevos never runs.
 */
export type Suppression = "identifying" | "unrecognized" | "no-achievements" | "achievements-off";

/**
 * How long rcheevos gets to settle a ROM before the panel shows anyway.
 *
 * It needs a login and one round trip to RA, normally a second or two. Past
 * this, the verdict line is late or was never written in a shape we read, and
 * hiding a panel on a guess is the failure to avoid.
 */
export const IDENTIFY_GRACE_MS = 10_000;

export type SuppressionInput = {
  /** rcheevos' latest verdict, from the log; `unknown` when there is no log tap. */
  verdict: RcheevosVerdict;
  /** The content name `GET_STATUS` reports for this session. */
  statusGame: string;
  sessionAgeMs: number;
  /** `cheevos_enable` from retroarch.cfg, null when the file did not say. */
  cheevosEnabled: boolean | null;
  /** RA has caught up with this session, and its set has no achievement. */
  emptySet: boolean;
};

/**
 * Whether to hide the panel for this session, and why.
 *
 * Every doubt resolves towards showing it: a verdict about other content, an
 * absent config key and an expired grace all fall through to null. Hiding is
 * only ever a positive conclusion -- the worst a missed signal can do is leave
 * the panel as it was before this existed.
 */
export function suppressionFor(input: SuppressionInput): Suppression | null {
  // The log and GET_STATUS are separate channels; a verdict counts only once it
  // is tied to the content on screen.
  const verdict = verdictMatchesContent(input.verdict, input.statusGame)
    ? input.verdict
    : UNKNOWN_VERDICT;

  if (verdict.kind === "unrecognized") return "unrecognized";
  if (verdict.kind === "identifying" && input.sessionAgeMs < IDENTIFY_GRACE_MS) {
    return "identifying";
  }
  // Any verdict for this content proves rcheevos is running, whatever the file
  // says: RetroArch only writes a toggle made in its menu back on exit.
  if (verdict.kind === "unknown" && input.cheevosEnabled === false) return "achievements-off";
  if (input.emptySet) return "no-achievements";
  return null;
}
