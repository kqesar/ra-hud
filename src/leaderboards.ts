/**
 * Leaderboard trackers -- the Zelda boss speedrun timers, and their kin.
 *
 * RetroArch draws a tracker for every leaderboard attempt in progress. The HUD
 * covers that corner of the screen, so it has to draw them itself.
 *
 * Unlike measured achievements, a leaderboard's *value* is usually not a
 * function of RAM at all: 13 of ALttP's 16 read `VAL:M:0=0`, which rcheevos
 * increments once per emulated frame. We sample RAM a few times a second and
 * cannot count frames, so that value is genuinely out of reach.
 *
 * What is in reach is the *events*, because RetroArch logs them:
 *
 *     Leaderboard 65174 started: Moldorm Speedrun
 *     Leaderboard 65174 canceled: Moldorm Speedrun
 *     Submitting 0:16.10 (966) for leaderboard 65174: Moldorm Speedrun
 *
 * So the attempt is bracketed exactly, and the submitted value is exact, while
 * the ticking display in between is a wall clock anchored on the start event.
 * That clock is frozen while RetroArch reports `PAUSED`; it still drifts if the
 * emulator runs off-speed (fast-forward, rewind, slow motion), which is stated
 * in the docs rather than hidden.
 *
 * When a leaderboard's `VAL:` expression *is* a stateless function of RAM, it is
 * evaluated like a measured achievement and the value is exact -- `exact: true`
 * in the state so the panel can say so.
 */

import {
  type Condition,
  type Peek,
  UnsupportedExpression,
  collectAddresses,
  evaluateValue,
  isStateless,
  parseConditionGroup,
} from "./rcheevos.ts";

/**
 * RA's leaderboard value formats. Anything absent here makes the leaderboard
 * unsupported rather than rendered with a guessed unit -- a speedrun shown in
 * the wrong scale is worse than one not shown.
 */
export type RaFormat =
  | "FRAMES" | "TIMESECS" | "MILLISECS" | "MINUTES" | "SECS_AS_MINS"
  | "SCORE" | "VALUE" | "FIXED1" | "FIXED2" | "FIXED3"
  | "TENS" | "HUNDREDS" | "THOUSANDS";

const FORMAT_ALIASES: Record<string, RaFormat> = {
  TIME: "FRAMES",
  FRAMES: "FRAMES",
  TIMESECS: "TIMESECS",
  SECS: "TIMESECS",
  MILLISECS: "MILLISECS",
  CENTISECS: "MILLISECS",
  MINUTES: "MINUTES",
  SECS_AS_MINS: "SECS_AS_MINS",
  SCORE: "SCORE",
  POINTS: "SCORE",
  VALUE: "VALUE",
  UNSIGNED: "VALUE",
  UNFORMATTED: "VALUE",
  // Fixed-point: the stored integer carries N implied decimals. Super Mario
  // World writes 73 of its 76 leaderboards this way, so omitting it cost that
  // whole set its timers.
  FIXED1: "FIXED1",
  FIXED2: "FIXED2",
  FIXED3: "FIXED3",
  TENS: "TENS",
  HUNDREDS: "HUNDREDS",
  THOUSANDS: "THOUSANDS",
};

/** Formats whose value is elapsed time, and can therefore be run as a clock. */
const CLOCK_FORMATS = new Set<RaFormat>(["FRAMES", "TIMESECS", "MILLISECS"]);

/**
 * A leaderboard value in milliseconds, or null when it does not measure time.
 *
 * The session history stores durations in one unit so a best and a median mean
 * something across attempts; a score or a rupee count has no such reading and is
 * recorded as its raw figure instead. The scales mirror `formatValue` exactly --
 * note that RA's `MILLISECS` is in fact centiseconds, which is why it is not a
 * factor of one.
 */
export function valueMilliseconds(format: RaFormat, value: number): number | null {
  switch (format) {
    case "FRAMES":
      return Math.round((value / 60) * 1000);
    case "TIMESECS":
      return Math.round(value * 1000);
    case "MILLISECS":
      return Math.round(value * 10);
    default:
      return null;
  }
}

export function parseFormat(raw: string): RaFormat {
  const format = FORMAT_ALIASES[raw.trim().toUpperCase()];
  if (!format) throw new UnsupportedExpression(`leaderboard format "${raw}"`);
  return format;
}

/** Render a raw leaderboard value the way RA does. */
export function formatValue(format: RaFormat, value: number): string {
  switch (format) {
    case "FRAMES":
      return clock(value / 60);
    case "TIMESECS":
      return clock(value);
    case "MILLISECS":
      return clock(value / 100);
    case "MINUTES":
      return hoursAndMinutes(value);
    case "SECS_AS_MINS":
      return hoursAndMinutes(Math.floor(value / 60));
    case "SCORE":
      return String(Math.trunc(value)).padStart(6, "0");
    case "FIXED1":
      return (value / 10).toFixed(1);
    case "FIXED2":
      return (value / 100).toFixed(2);
    case "FIXED3":
      return (value / 1000).toFixed(3);
    case "TENS":
      return `${Math.trunc(value)}0`;
    case "HUNDREDS":
      return `${Math.trunc(value)}00`;
    case "THOUSANDS":
      return `${Math.trunc(value)}000`;
    default:
      return String(Math.trunc(value));
  }
}

function clock(totalSeconds: number): string {
  const seconds = Math.max(0, totalSeconds);
  const minutes = Math.floor(seconds / 60);
  const rest = (seconds - minutes * 60).toFixed(2).padStart(5, "0");
  if (minutes < 60) return `${minutes}:${rest}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${rest}`;
}

function hoursAndMinutes(totalMinutes: number): string {
  const minutes = Math.max(0, Math.trunc(totalMinutes));
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

/** A leaderboard definition, compiled as far as it can be. */
export type CompiledLeaderboard = {
  id: number;
  title: string;
  description: string;
  format: RaFormat;
  /** Parsed `VAL:` section, when it is a stateless function of RAM. */
  value: Condition[] | null;
  /** True when the value can be run as a wall clock in the absence of `value`. */
  clock: boolean;
  /**
   * Which direction counts as an improvement.
   *
   * Only the session history needs it, to decide what "best" means: a speedrun
   * board wants the smallest figure, a score board the largest. RA marks it per
   * leaderboard and every time-formatted board sets it, so the fallback below
   * only ever applies to a board that omitted the field entirely.
   */
  lowerIsBetter: boolean;
};

export type PatchLeaderboard = {
  ID: number;
  Title: string;
  Description?: string | null | undefined;
  Format: string;
  Mem: string;
  LowerIsBetter?: boolean | null | undefined;
  Hidden?: boolean | null | undefined;
};

/**
 * Pull the `VAL:` section out of a leaderboard definition.
 *
 * Sections are `::`-separated (`STA:…::CAN:…::SUB:…::VAL:…`). Only `VAL` is
 * needed: the start, cancel and submit transitions come from RetroArch's log,
 * which is both exact and far cheaper than re-deriving them from RAM.
 */
export function valueSection(mem: string): string | null {
  for (const section of mem.split("::")) {
    if (section.startsWith("VAL:")) return section.slice(4);
  }
  return null;
}

export function compileLeaderboards(leaderboards: PatchLeaderboard[]): CompiledLeaderboard[] {
  const compiled: CompiledLeaderboard[] = [];

  for (const leaderboard of leaderboards) {
    if (leaderboard.Hidden) continue;

    let format: RaFormat;
    try {
      format = parseFormat(leaderboard.Format);
    } catch {
      continue; // unknown unit: refuse rather than mislabel
    }

    let value: Condition[] | null = null;
    const section = valueSection(leaderboard.Mem ?? "");
    if (section) {
      try {
        const parsed = parseConditionGroup(section);
        // A value we publish as a score has to be a reading, not an estimate.
        if (isStateless(parsed)) value = parsed;
      } catch (error) {
        if (!(error instanceof UnsupportedExpression)) throw error;
      }
    }

    // `M:0=0` parses cleanly but measures nothing: it is rcheevos' idiom for
    // "count frames", which is exactly the case the wall clock exists for.
    if (value && isFrameCounter(value)) value = null;

    const clockable = CLOCK_FORMATS.has(format);
    if (!value && !clockable) continue;

    compiled.push({
      id: leaderboard.ID,
      title: leaderboard.Title,
      description: leaderboard.Description ?? "",
      format,
      value,
      clock: !value && clockable,
      lowerIsBetter: leaderboard.LowerIsBetter ?? clockable,
    });
  }

  return compiled;
}

/** `VAL:M:0=0` and friends: no memory read at all, so nothing to evaluate. */
function isFrameCounter(conditions: Condition[]): boolean {
  return conditions.every(
    (condition) =>
      condition.left.operand.kind === "constant" &&
      (!condition.compare || condition.compare.right.operand.kind === "constant"),
  );
}

/** Evaluate a RAM-backed leaderboard value, or null if it cannot be read now. */
export function readLeaderboardValue(
  leaderboard: CompiledLeaderboard,
  peek: Peek,
): number | null {
  if (!leaderboard.value) return null;
  try {
    return evaluateValue(leaderboard.value, peek);
  } catch {
    return null;
  }
}

export function leaderboardAddresses(
  leaderboards: CompiledLeaderboard[],
  into: Map<number, number> = new Map(),
): Map<number, number> {
  for (const leaderboard of leaderboards) {
    if (leaderboard.value) collectAddresses(leaderboard.value, into);
  }
  return into;
}

// ---------------------------------------------------------------------------
// Attempt tracking
// ---------------------------------------------------------------------------

/**
 * One leaderboard attempt in progress.
 *
 * `anchorAt` is the instant the clock should be measured from *right now*: it is
 * the start time pushed forward by however long the game has been paused. The
 * panel can then render `now - anchorAt` without the daemon rewriting the state
 * file several times a second just to advance a clock.
 */
export type Attempt = {
  id: number;
  title: string;
  description: string;
  format: RaFormat;
  startedAt: number;
  anchorAt: number;
  running: boolean;
  /** Frozen elapsed time, valid while `running` is false. */
  elapsedMs: number;
  /** Exact value from RAM, when the leaderboard has a readable one. */
  value: number | null;
  /**
   * The figure RetroArch reported having submitted, verbatim from its log.
   *
   * This is the one moment the running clock can be replaced by the real
   * number, so it is worth showing: the player watched an approximation for the
   * whole attempt and the result is what they actually care about.
   */
  submitted: string | null;
  /** When a submitted result stops being shown. Null while the attempt runs. */
  expiresAt: number | null;
  /**
   * The submission beat the personal best RA held for you when it landed. Judged
   * then and frozen: the standings are refetched right after a submission, and
   * the new best would otherwise erase the very comparison it came from.
   */
  newRecord: boolean;
};

/**
 * How long a finished attempt stays on screen. Long enough to read a time,
 * short enough not to sit there while the player has moved on.
 */
const RESULT_LINGER_MS = 8_000;
/** A personal best is worth reading twice. */
const RECORD_LINGER_MS = 15_000;

/**
 * Tracks live attempts, driven by RetroArch's log events plus the pause state.
 *
 * Deliberately not a class with inheritance or events -- it is a small mutable
 * map with four transitions, and keeping it plain makes it trivial to test.
 */
export class AttemptTracker {
  private readonly attempts = new Map<number, Attempt>();
  private paused = false;

  start(leaderboard: CompiledLeaderboard, now: number): void {
    this.attempts.set(leaderboard.id, {
      id: leaderboard.id,
      title: leaderboard.title,
      description: leaderboard.description,
      format: leaderboard.format,
      startedAt: now,
      anchorAt: now,
      running: !this.paused,
      elapsedMs: 0,
      value: null,
      submitted: null,
      expiresAt: null,
      newRecord: false,
    });
  }

  stop(id: number): void {
    this.attempts.delete(id);
  }

  /**
   * The attempt finished and RetroArch said what it sent.
   *
   * The entry is kept for a few seconds carrying that exact figure, rather than
   * vanishing the instant the run ends.
   */
  submit(id: number, formatted: string, now: number, newRecord = false): void {
    const attempt = this.attempts.get(id);
    if (!attempt) return;
    attempt.running = false;
    attempt.elapsedMs = now - attempt.anchorAt;
    attempt.submitted = formatted;
    attempt.newRecord = newRecord;
    attempt.expiresAt = now + (newRecord ? RECORD_LINGER_MS : RESULT_LINGER_MS);
  }

  /**
   * Freeze or resume every running clock.
   *
   * Freezing stores the elapsed time; resuming pushes the anchor forward by the
   * paused duration, so the clock continues where it stopped instead of jumping.
   */
  setPaused(paused: boolean, now: number): void {
    if (paused === this.paused) return;
    this.paused = paused;
    for (const attempt of this.attempts.values()) {
      // A finished attempt is showing a fixed result; pausing must not touch it.
      if (attempt.submitted !== null) continue;
      if (paused) {
        attempt.elapsedMs = now - attempt.anchorAt;
        attempt.running = false;
      } else {
        attempt.anchorAt = now - attempt.elapsedMs;
        attempt.running = true;
      }
    }
  }

  /** Refresh the RAM-backed value of every attempt that has one. */
  refreshValues(compiled: Map<number, CompiledLeaderboard>, peek: Peek): void {
    for (const attempt of this.attempts.values()) {
      const definition = compiled.get(attempt.id);
      if (!definition?.value) continue;
      const value = readLeaderboardValue(definition, peek);
      if (value !== null) attempt.value = value;
    }
  }

  list(now = Date.now()): Attempt[] {
    for (const [id, attempt] of this.attempts) {
      if (attempt.expiresAt !== null && now >= attempt.expiresAt) this.attempts.delete(id);
    }
    return [...this.attempts.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  clear(): void {
    this.attempts.clear();
  }

  get size(): number {
    return this.attempts.size;
  }
}

/**
 * Where a board stands: your best, your rank, and the current #1.
 *
 * The one piece of context that changes a decision *during* an attempt. A
 * running clock says how long this try has taken; it does not say whether the
 * try is worth finishing. "Four seconds off your own best" does.
 *
 * Every displayed figure is RA's `FormattedScore`, never a local rendering.
 * RA formats per board -- `TIME` counts frames, `MILLISECS` counts hundredths,
 * `VALUE` is a plain number -- and a second formatter that disagrees with the
 * site in one corner is a bug waiting to be written. `bestMs` is the exception
 * and is a *comparison* value, not a displayed one: the panel needs the personal
 * best in the same unit as the clock it is ticking to colour one against the
 * other.
 */
/**
 * Did a submission beat the personal best RA held? Only on a timed board, where
 * both sides are milliseconds; a first-ever entry has nothing to beat, and a
 * board RA has not answered for yet cannot be judged.
 */
export function beatsBest(valueMs: number | null, bestMs: number | null, lowerIsBetter: boolean): boolean {
  if (valueMs === null || bestMs === null) return false;
  return lowerIsBetter ? valueMs < bestMs : valueMs > bestMs;
}

export type LeaderboardStanding = {
  /** Your personal best, as RA formats it. Null if you have never submitted. */
  best: string | null;
  rank: number | null;
  /** Your best in milliseconds, on a time-formatted board only. */
  bestMs: number | null;
  /** The current #1, as RA formats it. */
  top: string | null;
  topUser: string | null;
  /** true = the lowest score wins, i.e. every speedrun board. */
  rankAsc: boolean;
};

type StandingSource = {
  ID?: number | null | undefined;
  RankAsc?: boolean | null | undefined;
  Format?: string | null | undefined;
};

/**
 * Fold RA's two leaderboard endpoints into one standing per board.
 *
 * They are separate calls because they answer separate questions -- "who leads
 * this board" is the same for everyone, "where do I sit on it" is not -- and
 * neither returns the other's half.
 *
 * A board missing from either side is not an error: `API_GetUserGameLeaderboards`
 * only carries boards you have actually submitted to, which on a fresh game is
 * none of them.
 */
export function mergeStandings(
  game: { Results?: unknown } | null,
  user: { Results?: unknown } | null,
): Map<number, LeaderboardStanding> {
  const standings = new Map<number, LeaderboardStanding>();

  const gameRows = (game?.Results ?? []) as (StandingSource & {
    TopEntry?: { User?: string | null; FormattedScore?: string | null } | null;
  })[];
  const userRows = (user?.Results ?? []) as (StandingSource & {
    UserEntry?: {
      Score?: number | null;
      FormattedScore?: string | null;
      Rank?: number | null;
    } | null;
  })[];

  const ensure = (row: StandingSource): LeaderboardStanding | null => {
    if (typeof row.ID !== "number") return null;
    let standing = standings.get(row.ID);
    if (!standing) {
      standing = {
        best: null,
        rank: null,
        bestMs: null,
        top: null,
        topUser: null,
        // Absent means "higher wins", which is RA's own default for the field.
        rankAsc: row.RankAsc === true,
      };
      standings.set(row.ID, standing);
    }
    return standing;
  };

  for (const row of gameRows) {
    const standing = ensure(row);
    if (!standing) continue;
    if (row.RankAsc === true) standing.rankAsc = true;
    standing.top = row.TopEntry?.FormattedScore ?? null;
    standing.topUser = row.TopEntry?.User ?? null;
  }

  for (const row of userRows) {
    const standing = ensure(row);
    if (!standing || !row.UserEntry) continue;
    if (row.RankAsc === true) standing.rankAsc = true;
    standing.best = row.UserEntry.FormattedScore ?? null;
    standing.rank = typeof row.UserEntry.Rank === "number" ? row.UserEntry.Rank : null;

    if (typeof row.UserEntry.Score === "number" && row.Format) {
      try {
        standing.bestMs = valueMilliseconds(parseFormat(row.Format), row.UserEntry.Score);
      } catch {
        // A format this module does not model still has a perfectly good
        // FormattedScore to show; it just cannot be compared against a clock.
        standing.bestMs = null;
      }
    }
  }

  // A board nobody has ever submitted to, and that you have never played, tells
  // the panel nothing it does not already show.
  for (const [id, standing] of standings) {
    if (standing.best === null && standing.top === null) standings.delete(id);
  }

  return standings;
}
