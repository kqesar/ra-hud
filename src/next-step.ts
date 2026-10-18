import type { HudGameAchievement, HudHere, HudNextStep, HudState } from "./state.ts";

/**
 * "À faire maintenant": the one achievement worth doing now, or nothing -- and
 * nothing whenever it cannot be stated as fact.
 *
 * Decided here rather than in the panel since 2026-10-18 (it was
 * `shell/logic/achievements.mjs`), for one reason: to measure it. The daemon
 * now records each suggestion and whether the achievement followed
 * (`History.suggestionShown`), and what it records has to be exactly what was
 * on screen -- the same choice, after the same three seconds.
 *
 * Only an achievement the proximity radar puts **one or two named conditions
 * away** qualifies: the radar publishes such a row only when every missing
 * condition can be named from the set's own code notes, and never for an
 * achievement already earned in the mode played. That is checked again here
 * against the list. The step says nothing the radar does not already say on
 * its row; it only picks one, by what makes it urgent: pinned as the evening's
 * goal, then missable, then the achievement of the week, then tied to the
 * place you are in, then the set's own order.
 *
 * Silent whenever the radar's word is in doubt: emulated memory unreadable,
 * the local evaluator distrusted by the server (the address space is wrong),
 * RA still describing another game, or no game being played.
 */

/** How long one candidate has to hold before it shows. */
export const STEP_SETTLE_MS = 3_000;

export type NextStepInput = {
  here: HudHere | null;
  achievements: HudGameAchievement[];
  /** Pinned as the evening's goal, for this game. */
  pinnedIds: number[];
  weeklyId: number | null;
  hardcore: boolean;
  memoryAvailable: boolean;
  distrusted: boolean;
  syncing: boolean;
  /** No game being played: the menu, the recap, content RA does not know. */
  ended: boolean;
};

function earnedInMode(a: HudGameAchievement, hardcore: boolean): boolean {
  return a.unlocked && (!hardcore || a.hardcore);
}

/** Why a step comes first, in the order it is weighed. */
const REASONS: HudNextStep["reason"][] = ["pinned", "missable", "weekly", "local", "order"];

export function nextStep(s: NextStepInput): HudNextStep | null {
  if (!s.here || !s.memoryAvailable || s.distrusted || s.syncing || s.ended) return null;
  const byId = new Map(s.achievements.map((a) => [a.id, a]));
  const candidates = s.here.achievements.filter((row) => {
    if (row.imminent.length === 0) return false;
    const a = byId.get(row.id);
    return !a || !earnedInMode(a, s.hardcore);
  });
  if (candidates.length === 0) return null;

  const rank = (row: (typeof candidates)[number]) => {
    if (s.pinnedIds.includes(row.id)) return 0;
    if (row.type === "missable") return 1;
    if (s.weeklyId === row.id) return 2;
    if (row.local) return 3;
    return 4;
  };
  const order = (row: (typeof candidates)[number]) => byId.get(row.id)?.displayOrder ?? Infinity;
  const best = candidates.slice().sort((x, y) => rank(x) - rank(y) || order(x) - order(y) || x.id - y.id)[0]!;
  return {
    id: best.id,
    title: best.title,
    description: best.description,
    badgeUrl: best.badgeUrl,
    url: best.url,
    type: best.type,
    points: best.points,
    reason: REASONS[rank(best)]!,
    missing: best.imminent,
  };
}

/** The step's input as a published state holds it. */
export function stepInputOf(state: HudState, pinnedIds: number[]): NextStepInput {
  return {
    here: state.here,
    achievements: state.achievements,
    pinnedIds,
    weeklyId: state.weekly?.achievementId ?? null,
    hardcore: state.hardcore,
    memoryAvailable: state.memory.available,
    distrusted: state.richPresenceFallback === "distrusted",
    syncing: state.syncing,
    ended: !state.contentLoaded || state.suppressed !== null || state.game === null,
  };
}

export type StepChange = {
  /** What to show now. */
  shown: HudNextStep | null;
  /** Shown from this update on: a new suggestion to record. */
  appeared: HudNextStep | null;
  /** Shown until this update: the suggestion to close. */
  disappeared: HudNextStep | null;
};

/**
 * The three-second window. A candidate shows once it has held, unchanged --
 * same achievement, same missing conditions -- for `STEP_SETTLE_MS`: a room
 * transition, or a value read mid-change, must not flash a suggestion. It goes
 * the instant it stops holding.
 */
export class StepGate {
  private key = "";
  private since = 0;
  private shown: HudNextStep | null = null;

  update(candidate: HudNextStep | null, now: number): StepChange {
    const before = this.shown;
    const key = candidate ? `${candidate.id}:${candidate.missing.join("|")}` : "";
    if (key !== this.key) {
      this.key = key;
      this.since = now;
      this.shown = null;
    } else if (candidate && now - this.since >= STEP_SETTLE_MS) {
      // The same key: the row's other fields may have been refreshed.
      this.shown = candidate;
    }
    const changed = (before?.id ?? null) !== (this.shown?.id ?? null);
    return {
      shown: this.shown,
      appeared: changed && this.shown ? this.shown : null,
      disappeared: changed && before ? before : null,
    };
  }
}
