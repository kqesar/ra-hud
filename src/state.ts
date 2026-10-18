import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  achievementPageUrl,
  gamePageUrl,
  mediaUrl,
  type CompletionProgress,
  type GameProgress,
  type UserSummary,
} from "./ra-api.ts";
import { NO_MISSABLES, type HudMissables } from "./missables.ts";
import type { Suppression } from "./suppression.ts";
import type { Config } from "./config.ts";
import type { Overview, SuggestionStats } from "./history.ts";
import type { BudgetSnapshot } from "./request-budget.ts";

/**
 * The contract between the daemon and the QML panel.
 *
 * Keep it flat and pre-computed: the panel should render fields, not derive
 * them. `schemaVersion` exists so an older running panel can refuse a payload
 * it does not understand rather than draw nonsense.
 *
 * The contract is assembled here as one `HudState` and published as **two**
 * files -- see `toSlowState` / `toLiveState` for why, and which field goes
 * where. Both carry this same version.
 */
export const SCHEMA_VERSION = 25;

export type HudAchievement = {
  id: number | null;
  title: string;
  description: string;
  points: number;
  badgeUrl: string | null;
  unlockedAt: string | null;
  hardcore: boolean;
};

/** One achievement of the current game, unlocked or not. */
export type HudGameAchievement = {
  id: number;
  title: string;
  description: string;
  points: number;
  trueRatio: number;
  /** "missable" | "progression" | "win_condition" | "" */
  type: string;
  badgeUrl: string | null;
  url: string;
  unlocked: boolean;
  unlockedAt: string | null;
  hardcore: boolean;
  /**
   * Share of players who own it, 0-100. Lower = rarer. Null if unknown.
   *
   * Two figures, because RA counts unlocks per mode and shows them separately:
   * `rarityPct` is every unlock, `rarityHardcorePct` only the hardcore ones. The
   * panel picks whichever matches the mode the session is running in -- quoting
   * an 87 % softcore rate at a hardcore player describes a different population
   * than the one they are competing against.
   */
  rarityPct: number | null;
  rarityHardcorePct: number | null;
  displayOrder: number;
  /**
   * The places the set ties it to, in the set author's words ("In Turtle Rock"),
   * from the same place selector the within-reach block reads. Usually one;
   * several for an achievement a set allows in more than one room. Empty when
   * the set has no named places -- the panel's place filter and sort then do
   * not appear at all. See `placesOf` in `src/here.ts`.
   */
  places: string[];
  /**
   * The subset it belongs to, by its title ("Low%"), or null for the core set.
   * A subset's rows sit after the core's in display order. See `src/subsets.ts`.
   */
  set: string | null;
};

/**
 * The site's achievement of the week, whatever game it belongs to. See
 * `src/weekly.ts`.
 */
export type HudWeekly = {
  achievementId: number;
  title: string;
  description: string;
  points: number;
  badgeUrl: string | null;
  url: string;
  gameId: number;
  gameTitle: string;
  console: string;
  /** When the week started, ISO. */
  startAt: string;
  /**
   * Whether you have it, from RA's list of the latest 500 unlocks: null when
   * you are not in a full list, which proves nothing. On the loaded game the
   * panel reads the achievement's own row instead.
   */
  earned: boolean | null;
};

/**
 * One bonus set the loaded content runs beside its core set, with where you
 * stand on it in the mode played. Its achievements are in the main list, each
 * carrying the subset's title in `set`. See `src/subsets.ts`.
 */
export type HudSubset = {
  /** The web API's id for the subset, which is also its page. */
  gameId: number;
  title: string;
  earned: number;
  total: number;
  url: string;
};

/**
 * One measured achievement in progress -- RetroArch's "Progress Indicator",
 * recomputed locally from emulated RAM. See `src/trackers.ts`.
 */
export type HudTracker = {
  id: number;
  title: string;
  description: string;
  badgeUrl: string | null;
  url: string;
  /** "missable" | "progression" | "win_condition" | "" */
  type: string;
  current: number;
  target: number;
  /** current/target as a percentage, pre-computed for the bar. */
  pct: number;
};

/**
 * One achievement you are in the middle of and can still win.
 *
 * RetroArch calls this a challenge indicator. It appears when the trigger is
 * primed and disappears the moment something makes the attempt impossible --
 * taking a hit, using the wrong weapon, leaving the room. Its disappearance is
 * the point, so the panel must not keep a stale one on screen.
 */
export type HudChallenge = {
  id: number;
  title: string;
  description: string;
  badgeUrl: string | null;
  url: string;
  /** "missable" | "progression" | "win_condition" | "" */
  type: string;
};

/**
 * One leaderboard attempt in progress.
 *
 * The clock is published as an anchor rather than a value so the panel can tick
 * it locally: rewriting `state.json` four times a second purely to advance a
 * timer would defeat the fingerprint that keeps repaints rare.
 *
 * `exact` is false for a wall-clock timer and true when the value is read
 * straight out of RAM or taken from RetroArch's own submit line.
 */
export type HudLeaderboard = {
  id: number;
  title: string;
  description: string;
  /** RA format name, so the panel can label the unit. */
  format: string;
  /** Elapsed time is `now - anchorAt` while `running`. */
  anchorAt: string | null;
  running: boolean;
  /** Frozen elapsed milliseconds, authoritative while `running` is false. */
  elapsedMs: number;
  /** Pre-formatted value for a RAM-backed leaderboard, else null. */
  value: string | null;
  exact: boolean;
  /**
   * What this session already knows about this leaderboard -- see
   * `src/history.ts`. RA keeps only your personal best, so "third try tonight,
   * two seconds off your best of the evening" exists nowhere else.
   *
   * These move when an attempt opens or closes, never while one runs, which is
   * what makes them safe to fingerprint alongside the anchor.
   */
  attempts: number;
  bestMs: number | null;
  medianMs: number | null;
  /** Raw submitted values this session, oldest first, for the sparkline. */
  recent: number[];
  /** Your best on this board across every evening of this game, from the session log. */
  bestAllMs: number | null;
  /**
   * Where the board stands on RA: your best, your rank, the current #1.
   *
   * Null until fetched, and null forever on a board nobody has submitted to.
   * See `mergeStandings` in `src/leaderboards.ts` -- and note `bestMs` is a
   * comparison value for colouring the clock, never something to render: the
   * strings are RA's own `FormattedScore`.
   */
  standing: {
    best: string | null;
    rank: number | null;
    bestMs: number | null;
    top: string | null;
    topUser: string | null;
    rankAsc: boolean;
  } | null;
  /** The submission just shown beat your personal best on RA. */
  newRecord: boolean;
};

/**
 * One achievement the set ties to the place the player is standing in.
 *
 * `points` and the unlock rate ride along because this list is the one place the
 * panel offers a *choice* -- five things you could do here, pick one -- and a
 * choice needs the cost and the rarity next to each option.
 */
export type HudHereAchievement = {
  id: number;
  title: string;
  description: string;
  badgeUrl: string | null;
  url: string;
  /** "missable" | "progression" | "win_condition" | "" */
  type: string;
  points: number;
  /** Share of players who own it, 0-100, for the mode being played. Null if unknown. */
  rarityPct: number | null;
  /**
   * Tied to the place the player is standing in. False for a row that is here
   * only because the radar puts it one condition away, wherever it is bound.
   */
  local: boolean;
  /**
   * When the proximity radar puts it a condition or two from firing: what is
   * still missing, in the set author's own words from RA's code notes
   * (`Bombs possessed ↑`). Empty otherwise. A row whose missing conditions cannot
   * all be named that way never gets here -- an expression the player cannot
   * read is not a hint, and on screen it reads as a bug in the panel.
   */
  imminent: string[];
};

/**
 * What is within reach -- see `src/here.ts` and `src/proximity.ts`.
 *
 * The counterpart to `missables`, which can only ever say "you have probably
 * walked past this". This says "these are still in front of you", which is the
 * version a player can act on: first what the set ties to the room you are
 * standing in, then whatever the proximity radar puts one condition away
 * elsewhere. The two used to be separate blocks, and an achievement both local
 * and imminent was drawn twice.
 */
export type HudHere = {
  /**
   * The set author's own name for the place ("In Turtle Rock"), taken from the
   * rich presence lookup keyed on the same address. Null when the set names no
   * places -- the block still works, it just has no title.
   */
  place: string | null;
  /** Local rows first, then the ones the radar adds from elsewhere. */
  achievements: HudHereAchievement[];
  /** Still unearned *here* in total, however many local rows fit on the bar. */
  remaining: number;
};

/** RA's "Progression Status": one row per console. */
export type HudConsole = {
  id: number;
  /** Short label for a narrow bar, e.g. "SNES" from "SNES/Super Famicom". */
  name: string;
  fullName: string;
  iconUrl: string | null;
  unfinished: number;
  beaten: number;
  mastered: number;
  total: number;
};

export type HudState = {
  schemaVersion: number;
  updatedAt: string;
  retroarchRunning: boolean;
  /**
   * True only when a game is actually loaded. The panel keys its visibility off
   * this, not off `retroarchRunning`: sitting in the RetroArch menus must not
   * put a HUD on screen. See also `suppressed`.
   */
  contentLoaded: boolean;
  /** How contentLoaded was determined, for debugging. */
  detection: "command-interface" | "rich-presence-freshness" | "none";
  /**
   * What RetroArch itself reports for the current session. Known instantly,
   * unlike the RA payload which lags by up to ~2 minutes.
   */
  session: {
    system: string;
    game: string;
    startedAt: string;
    /** What this sitting has produced so far. See `src/history.ts`. */
    stats: { unlocks: number; points: number; elapsedMs: number };
  } | null;
  /**
   * True while RA still describes the *previous* game: content is loaded but
   * the server has not seen a rich presence update for this session yet.
   * The panel warns instead of confidently showing the wrong game.
   */
  syncing: boolean;
  /**
   * Non-null when a game is loaded but RetroAchievements has nothing for it --
   * an unknown ROM, an empty set, achievements switched off. The panel stays
   * hidden, exactly as in the menus. See `src/suppression.ts`.
   */
  suppressed: Suppression | null;
  /** True when the last poll failed and these values are the previous good ones. */
  stale: boolean;
  /**
   * Mode of the current session, not of past unlocks. Drives every per-mode
   * figure in the panel, so it lives at the root rather than inside `progress`:
   * the achievement list needs it even when the summary carries no award entry.
   */
  hardcore: boolean;
  /**
   * How `hardcore` was determined: RetroArch's log (follows a mid-session
   * switch), retroarch.cfg (rewritten only on exit), or the unlock counts when
   * neither answers.
   */
  hardcoreSource: "log" | "retroarch-config" | "unlock-heuristic";
  profile: {
    user: string;
    totalPoints: number;
    rank: number | null;
    /** Total ranked users, so the panel can render "#153,970 of 159,033". */
    rankTotal: number | null;
    /** rank / rankTotal as a percentage, matching RA's "Top 96.82%". */
    topPct: number | null;
    avatarUrl: string | null;
    url: string;
  };
  game: {
    id: number | null;
    title: string;
    console: string;
    boxArtUrl: string | null;
    iconUrl: string | null;
    richPresence: string;
    richPresenceAt: string | null;
    /**
     * Where the string came from. "local" means it was computed from emulated
     * RAM this instant; "server" means it is RA's copy, up to ~3 minutes old.
     */
    richPresenceSource: "local" | "server";
    url: string | null;
  } | null;
  progress: {
    earned: number;
    total: number;
    points: number;
    possiblePoints: number;
    /** Unlocks that count in hardcore; always <= `earned`. */
    earnedHardcore: number;
    /** Points from hardcore unlocks only, the figure RA headlines. */
    pointsHardcore: number;
  } | null;
  recent: HudAchievement[];
  /** Full achievement set for the current game; empty until it is fetched. */
  achievements: HudGameAchievement[];
  /** Per-console completion breakdown; empty until fetched. */
  consoles: HudConsole[];
  /** Measured achievements currently in progress. */
  trackers: HudTracker[];
  /** Leaderboard attempts currently running. */
  leaderboards: HudLeaderboard[];
  /** Achievements currently primed: live attempts that can still succeed. */
  challenges: HudChallenge[];
  /** What is within reach: playable here, or imminent anywhere. Null when nothing is. */
  here: HudHere | null;
  /**
   * One-shot achievements you are probably past. A pace estimate, never a
   * lockout proof -- see the header of `src/missables.ts`.
   */
  missables: HudMissables;
  /**
   * Whether emulated RAM is readable, and why not when it is not. Trackers and
   * local rich presence both depend on it, so a panel showing neither can be
   * diagnosed from the state file alone.
   */
  memory: { available: boolean; reason: string | null };
  /** Frames are not advancing: the panel turns into a reading surface, uncapped. */
  paused: boolean;
  /** Why rich presence is the server's lagging copy; see `RichPresenceFallback`. */
  richPresenceFallback: RichPresenceFallback | null;
  /**
   * RetroArch's log is being followed. Without it unlocks land a poll late and
   * an unknown ROM keeps the panel on its placeholder; the panel says so.
   */
  logTap: boolean;
  /**
   * RetroArch's own picture of the latest unlock, as a `file://` URL, when it
   * took one (`cheevos_auto_screenshot`). Keyed by achievement so the panel
   * never shows one unlock's picture under another's title.
   */
  latestCapture: { achievementId: number; url: string } | null;
  /**
   * What the sitting just finished produced, held for a moment after the game
   * closes; see `src/recap.ts`. Null while a game is loaded, and once `until`
   * has passed. While it is set the panel stays up with RetroArch closed.
   */
  recap: HudRecap | null;
  /**
   * This game rather than this evening: how many sittings, how long in all,
   * where you rank among its players, and what is left at the median pace.
   * Null until the achievement list for the game on screen has arrived. See
   * `src/placement.ts` and `History.gameTotals`.
   */
  onThisGame: HudOnThisGame | null;
  /**
   * Every leaderboard of the game with where you stand, for the dashboard.
   * Already fetched for the running clock's standings; publishing it costs no
   * request. Empty until the set's logic and the standings are loaded.
   */
  boards: HudBoard[];
  /**
   * The bonus sets the loaded content runs beside its core set, each with its
   * own count. `progress` stays the core set's alone, like RA's own game page.
   * Empty without the log tap, which is what names the content's hash.
   */
  subsets: HudSubset[];
  /**
   * The site's achievement of the week, for any game; null until fetched. The
   * panel marks it on the loaded game's list when it belongs there.
   */
  weekly: HudWeekly | null;
  /**
   * The game beaten, or mastered, in the mode played -- by RA's rule, on the
   * core set, pending unlocks included, so it shows at the deciding unlock.
   * "mastered" in softcore is what RA calls completed. See `src/award.ts`.
   */
  award: "beaten" | "mastered" | null;
  /**
   * The last 7 and 30 days across every game, finished sittings only, from the
   * session log; null without one. For the dashboard. See `History.overview`.
   */
  overview: Overview | null;
  /**
   * Requests sent to RetroAchievements in the last hour, by endpoint, and how
   * many came back 429; a snapshot refreshed every five minutes, for the
   * dashboard. Null before the first. See `src/request-budget.ts`.
   */
  requests: BudgetSnapshot | null;
  /**
   * How "À faire maintenant" has fared over the last 30 days: suggestions
   * shown, how many the unlock followed (while shown, or within five minutes),
   * and the median delay. Null without a session log. See `History.suggestionStats`.
   */
  suggestions: SuggestionStats | null;
  /** "À faire maintenant", once it has held three seconds; null otherwise. */
  next: HudNextStep | null;
};

/**
 * "À faire maintenant": the one achievement worth doing now. Decided and timed
 * by the daemon (`src/next-step.ts`) so that what is recorded is what was
 * shown; the panel only draws it.
 */
export type HudNextStep = {
  id: number;
  title: string;
  description: string;
  badgeUrl: string | null;
  url: string;
  type: string;
  points: number;
  /** What put it first: pinned, missable, the week's, tied to the place, else the set's order. */
  reason: "pinned" | "missable" | "weekly" | "local" | "order";
  /** The radar's named missing conditions, one or two. */
  missing: string[];
};

export type HudBoard = {
  id: number;
  title: string;
  description: string;
  /** RA's own FormattedScore strings; null when you have no entry, or RA has not answered. */
  best: string | null;
  rank: number | null;
  top: string | null;
  topUser: string | null;
};

export type HudOnThisGame = {
  /** Distinct days with a sitting of this game, today's included. Null without a session log. */
  evenings: number | null;
  /** Time in finished sittings; the panel adds the open one off `session.startedAt`. */
  pastMs: number | null;
  /** Your rank among this game's players on RA, by score. */
  rank: number | null;
  /** Distinct players of this game, RA's own count. */
  players: number | null;
  /** The share of players with at least as many achievements as you, in the mode played. */
  share: { atLeast: number; pct: number } | null;
  /** Seconds still to master at the median pace; see `remainingToMaster`. */
  remainingSeconds: number | null;
  /** Evening by evening, newest first, finished sittings only; see `History.gameEvenings`. */
  byEvening: { day: string; sessions: number; ms: number; unlocks: number; points: number }[];
  /**
   * Where the latest finished sitting of this game ended, by the rich presence
   * it last showed, and when: "the last time, 3 days ago: In Turtle Rock".
   * Null on a first sitting or without a session log. See `History.lastTime`.
   */
  lastTime: { presence: string; endedAt: string } | null;
};

export type HudRecap = {
  /** The game's title, as the panel last showed it. */
  game: string;
  elapsedMs: number;
  points: number;
  unlocks: {
    id: number;
    title: string;
    badgeUrl: string | null;
    points: number;
    hardcore: boolean;
    /** RetroArch's picture of the unlock, as a `file://` URL, when it took one. */
    capture: string | null;
  }[];
  /** Leaderboards attempted: tries, and the session's best when the board is timed. */
  boards: { id: number; title: string; attempts: number; bestMs: number | null }[];
  /** When the panel lets go of it, ISO 8601. */
  until: string;
};

/**
 * Why the rich presence line is the server's copy, which lags by up to two
 * minutes, rather than computed from emulated RAM. `disabled` is the user's own
 * choice (`RA_LOCAL_RICH_PRESENCE=false`) and is not shown as a degradation.
 */
export type RichPresenceFallback = "disabled" | "distrusted" | "no-script" | "no-memory";

/* -------------------------------------------------------------------------- *
 * The two files
 *
 * `HudState` above is how the daemon *thinks* about the panel: one object,
 * assembled once per tick. It is not how the panel is *fed*.
 *
 * Publishing it as a single file coupled two things that change four orders of
 * magnitude apart. The achievement set is ~58 KB and moves when an unlock lands;
 * rich presence is a few dozen bytes and, on a set like A Link to the Past,
 * embeds the player's heart count -- so every quarter-heart of damage rewrote
 * the whole 60 KB payload. The panel then re-parsed all of it on the GUI thread,
 * replaced its root object, re-evaluated every binding, re-filtered and re-sorted
 * 109 achievements and reset the ListView model, destroying and rebuilding every
 * delegate. Several dozen times a minute during a boss fight, sharing a GPU with
 * a fullscreen emulator.
 *
 * So the same object is projected onto two files with two fingerprints:
 *
 *   state.json  slow  identity, progress, the achievement set, the library.
 *                     Written on transitions. Stays pretty-printed: it is read
 *                     by humans when something looks wrong.
 *   live.json   fast  rich presence, trackers, timers, radar, session counters.
 *                     Written whenever RAM says so. Compact: nobody reads it.
 *
 * Splitting the writes splits the reads too -- the panel keeps one FileView per
 * file, so a heart lost no longer touches the achievement list at all.
 * -------------------------------------------------------------------------- */

/** Game identity, minus the rich presence that moves at RAM cadence. */
export type HudSlowGame = Omit<
  NonNullable<HudState["game"]>,
  "richPresence" | "richPresenceAt" | "richPresenceSource"
>;

/** The slow half: `state.json`. Everything that changes on a transition. */
export type HudSlowState = Omit<HudState, "game" | "session" | keyof HudLiveState> & {
  schemaVersion: number;
  updatedAt: string;
  game: HudSlowGame | null;
  /** Session identity. The counters that move live in `live.json`. */
  session: Omit<NonNullable<HudState["session"]>, "stats"> | null;
};

/** The fast half: `live.json`. Everything computed from emulated RAM. */
export type HudLiveState = {
  schemaVersion: number;
  updatedAt: string;
  /**
   * Which game these rows describe.
   *
   * Two files means two atomic writes, and a reader can catch the pair
   * mid-swap. Every field below is meaningless against another game's
   * achievement set, so the panel compares this to the slow file's game id and
   * ignores the whole payload when they disagree. Without it, loading a new game
   * would flash the previous one's trackers.
   */
  gameId: number | null;
  richPresence: string;
  richPresenceAt: string | null;
  richPresenceSource: "local" | "server";
  /** What this sitting has produced. See `src/history.ts`. */
  sessionStats: { unlocks: number; points: number; elapsedMs: number } | null;
  trackers: HudTracker[];
  leaderboards: HudLeaderboard[];
  challenges: HudChallenge[];
  here: HudHere | null;
  memory: { available: boolean; reason: string | null };
  paused: boolean;
  richPresenceFallback: RichPresenceFallback | null;
  /** "À faire maintenant": it moves with the radar, so it lives here. */
  next: HudNextStep | null;
};

/**
 * Rewrites an artwork URL, typically onto a `file://` path in the local media
 * cache. Identity when there is no cache -- see `src/media-cache.ts`.
 */
export type MediaResolver = (url: string | null) => string | null;

const KEEP_REMOTE: MediaResolver = (url) => url;

/**
 * Every artwork URL the panel will try to load, from one place.
 *
 * The prefetcher and the URL rewriter must agree on this list or the cache
 * quietly stops covering whatever they disagree about, which shows up as one
 * category of image still hitting the network. Keeping it here means adding an
 * image to the contract is one edit, not three.
 */
export function mediaUrlsOf(state: HudState): string[] {
  const urls: (string | null)[] = [
    state.game?.boxArtUrl ?? null,
    state.game?.iconUrl ?? null,
    state.profile.avatarUrl,
    ...state.recent.map((a) => a.badgeUrl),
    ...state.achievements.map((a) => a.badgeUrl),
    ...state.consoles.map((c) => c.iconUrl),
    ...state.missables.behind.map((m) => m.badgeUrl),
    ...state.trackers.map((t) => t.badgeUrl),
    ...state.challenges.map((c) => c.badgeUrl),
    ...(state.here?.achievements ?? []).map((a) => a.badgeUrl),
  ];
  return urls.filter((url): url is string => url !== null);
}

export function toSlowState(
  state: HudState,
  localise: MediaResolver = KEEP_REMOTE,
): HudSlowState {
  let game: HudSlowGame | null = null;
  if (state.game) {
    const { richPresence, richPresenceAt, richPresenceSource, ...identity } = state.game;
    game = {
      ...identity,
      boxArtUrl: localise(identity.boxArtUrl),
      iconUrl: localise(identity.iconUrl),
    };
  }
  const session = state.session;

  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: state.updatedAt,
    retroarchRunning: state.retroarchRunning,
    contentLoaded: state.contentLoaded,
    detection: state.detection,
    syncing: state.syncing,
    suppressed: state.suppressed,
    stale: state.stale,
    logTap: state.logTap,
    latestCapture: state.latestCapture,
    recap: state.recap,
    onThisGame: state.onThisGame,
    boards: state.boards,
    subsets: state.subsets,
    weekly: state.weekly,
    award: state.award,
    overview: state.overview,
    requests: state.requests,
    suggestions: state.suggestions,
    hardcore: state.hardcore,
    hardcoreSource: state.hardcoreSource,
    profile:
      localise === KEEP_REMOTE
        ? state.profile
        : { ...state.profile, avatarUrl: localise(state.profile.avatarUrl) },
    game,
    session: session
      ? { system: session.system, game: session.game, startedAt: session.startedAt }
      : null,
    progress: state.progress,
    // The three lists are only rebuilt when there is a cache to rewrite them
    // against: a slow write already stringifies ~58 KB, and mapping 109 rows for
    // nothing on top of that is a cost with no reader.
    recent: localise === KEEP_REMOTE ? state.recent : withBadges(state.recent, localise),
    achievements:
      localise === KEEP_REMOTE ? state.achievements : withBadges(state.achievements, localise),
    consoles:
      localise === KEEP_REMOTE
        ? state.consoles
        : state.consoles.map((c) => ({ ...c, iconUrl: localise(c.iconUrl) })),
    missables:
      localise === KEEP_REMOTE
        ? state.missables
        : { ...state.missables, behind: withBadges(state.missables.behind, localise) },
  };
}

/** Rewrite `badgeUrl` across a list, preserving everything else. */
function withBadges<T extends { badgeUrl: string | null }>(
  rows: T[],
  localise: MediaResolver,
): T[] {
  return rows.map((row) => ({ ...row, badgeUrl: localise(row.badgeUrl) }));
}

export function toLiveState(
  state: HudState,
  localise: MediaResolver = KEEP_REMOTE,
): HudLiveState {
  if (localise !== KEEP_REMOTE) {
    state = {
      ...state,
      trackers: withBadges(state.trackers, localise),
      challenges: withBadges(state.challenges, localise),
      here: state.here
        ? { ...state.here, achievements: withBadges(state.here.achievements, localise) }
        : null,
    };
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: state.updatedAt,
    gameId: state.game?.id ?? null,
    richPresence: state.game?.richPresence ?? "",
    richPresenceAt: state.game?.richPresenceAt ?? null,
    richPresenceSource: state.game?.richPresenceSource ?? "server",
    sessionStats: state.session?.stats ?? null,
    trackers: state.trackers,
    leaderboards: state.leaderboards,
    challenges: state.challenges,
    here: state.here,
    memory: state.memory,
    paused: state.paused,
    richPresenceFallback: state.richPresenceFallback,
    next: state.next && localise !== KEEP_REMOTE ? { ...state.next, badgeUrl: localise(state.next.badgeUrl) } : state.next,
  };
}

/** RA only ships a badge id; the CDN path is derived from it. */
function badgeUrl(badgeName: string | null | undefined): string | null {
  if (!badgeName) return null;
  return mediaUrl(`/Badge/${badgeName}.png`) ?? null;
}

export function toHudState(
  summary: UserSummary,
  config: Config,
  presence: {
    retroarchRunning: boolean;
    contentLoaded: boolean;
    detection: HudState["detection"];
    session: HudState["session"];
    syncing: boolean;
    /** The session's mode, null when neither the log nor retroarch.cfg says. */
    hardcore: boolean | null;
    hardcoreSource: "log" | "retroarch-config";
  },
): HudState {
  const gameId = summary.LastGameID;
  const gameKey = gameId === undefined || gameId === null ? undefined : String(gameId);

  const awarded = gameKey ? summary.Awarded?.[gameKey] : undefined;
  const recentForGame = gameKey ? summary.RecentAchievements?.[gameKey] : undefined;

  const recent: HudAchievement[] = Object.values(recentForGame ?? {})
    .map((entry) => ({
      id: entry.ID ?? null,
      title: entry.Title ?? "",
      description: entry.Description ?? "",
      points: entry.Points ?? 0,
      badgeUrl: badgeUrl(entry.BadgeName),
      unlockedAt: entry.DateAwarded ?? null,
      hardcore: (entry.HardcoreAchieved ?? 0) === 1,
    }))
    // Most recent first; entries without a date sink to the bottom.
    .sort((a, b) => (b.unlockedAt ?? "").localeCompare(a.unlockedAt ?? ""))
    .slice(0, config.recentCount);

  const game = summary.LastGame;

  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    retroarchRunning: presence.retroarchRunning,
    contentLoaded: presence.contentLoaded,
    detection: presence.detection,
    session: presence.session,
    syncing: presence.syncing,
    // Decided in main.ts, from signals the RA payload does not carry.
    suppressed: null,
    stale: false,
    // Only fall back to the unlock heuristic when neither source had an answer.
    hardcore: presence.hardcore ?? (awarded?.NumAchievedHardcore ?? 0) > 0,
    hardcoreSource: presence.hardcore === null ? "unlock-heuristic" : presence.hardcoreSource,
    profile: {
      user: summary.User ?? config.username,
      totalPoints: summary.TotalPoints ?? 0,
      rank: summary.Rank ?? null,
      rankTotal: summary.TotalRanked ?? null,
      topPct:
        summary.Rank && summary.TotalRanked
          ? Math.round((summary.Rank / summary.TotalRanked) * 10_000) / 100
          : null,
      avatarUrl: mediaUrl(summary.UserPic) ?? null,
      url: `https://retroachievements.org/user/${summary.User ?? config.username}`,
    },
    game: game
      ? {
          id: game.ID ?? gameId ?? null,
          title: game.Title ?? "",
          console: game.ConsoleName ?? "",
          boxArtUrl: mediaUrl(game.ImageBoxArt) ?? null,
          iconUrl: mediaUrl(game.ImageIcon) ?? null,
          richPresence: summary.RichPresenceMsg ?? "",
          richPresenceAt: summary.RichPresenceMsgDate ?? null,
          // Overridden in src/build-state.ts when the local evaluator has a fresher answer.
          richPresenceSource: "server",
          url: (game.ID ?? gameId) ? gamePageUrl((game.ID ?? gameId)!) : null,
        }
      : null,
    progress: awarded
      ? {
          earned: awarded.NumAchieved ?? 0,
          total: awarded.NumPossibleAchievements ?? 0,
          points: awarded.ScoreAchieved ?? 0,
          possiblePoints: awarded.PossibleScore ?? 0,
          earnedHardcore: awarded.NumAchievedHardcore ?? 0,
          pointsHardcore: awarded.ScoreAchievedHardcore ?? 0,
        }
      : null,
    recent,
    achievements: [],
    trackers: [],
    leaderboards: [],
    challenges: [],
    here: null,
    missables: NO_MISSABLES,
    memory: { available: false, reason: null },
    paused: false,
    richPresenceFallback: null,
    logTap: false,
    latestCapture: null,
    recap: null,
    onThisGame: null,
    boards: [],
    subsets: [],
    weekly: null,
    award: null,
    overview: null,
    requests: null,
    suggestions: null,
    next: null,
    consoles: [],
  };
}

/**
 * Describe the game from its own payload, rather than from the user summary.
 *
 * The summary only names a game once RA has registered the session, ~4.6 s after
 * load, while rcheevos logs the game's id a second or two after load. Asked by
 * that id, `API_GetGameInfoAndUserProgress` already holds everything the summary
 * would say about the game: the counters and recent unlocks below are derived
 * from its list, and matched the summary's figures exactly on game 355.
 *
 * Rich presence stays empty: the summary's copy describes the previous game, and
 * the local evaluator replaces it as soon as it has a string of its own.
 */
export function withGameFromProgress(
  state: HudState,
  game: GameProgress,
  achievements: HudGameAchievement[],
  recentCount: number,
): HudState {
  const id = game.ID ?? null;
  const unlocked = achievements.filter((a) => a.unlocked);
  const hardcore = unlocked.filter((a) => a.hardcore);
  const points = (list: HudGameAchievement[]) => list.reduce((sum, a) => sum + a.points, 0);

  return {
    ...state,
    game: {
      id,
      title: game.Title ?? "",
      console: game.ConsoleName ?? "",
      boxArtUrl: mediaUrl(game.ImageBoxArt) ?? null,
      iconUrl: mediaUrl(game.ImageIcon) ?? null,
      richPresence: "",
      richPresenceAt: null,
      richPresenceSource: "server",
      url: id !== null ? gamePageUrl(id) : null,
    },
    progress: {
      earned: unlocked.length,
      total: achievements.length,
      points: points(unlocked),
      possiblePoints: points(achievements),
      earnedHardcore: hardcore.length,
      pointsHardcore: points(hardcore),
    },
    recent: unlocked
      .toSorted((a, b) => (b.unlockedAt ?? "").localeCompare(a.unlockedAt ?? ""))
      .slice(0, recentCount)
      .map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        points: a.points,
        badgeUrl: a.badgeUrl,
        unlockedAt: a.unlockedAt,
        hardcore: a.hardcore,
      })),
    // The no-session-yet unlock heuristic would read the previous game's counts.
    hardcore: state.hardcoreSource !== "unlock-heuristic" ? state.hardcore : hardcore.length > 0,
  };
}

/**
 * Aggregate the library into RA's three progression buckets, per console.
 *
 * RA distinguishes softcore "completed" from hardcore "mastered", and likewise
 * for beaten; the panel only has room for the same three columns the website
 * shows, so both completion kinds collapse into "mastered" and both beaten
 * kinds into "beaten".
 */
/**
 * A label that fits a ~46 px column.
 *
 * RA's own icon filenames are already the canonical abbreviations
 * ("gba.png", "snes.png", "md.png"), so reuse them rather than inventing a
 * mapping that would drift from the site.
 */
function shortConsoleName(fullName: string, iconUrl: string | null): string {
  const slug = iconUrl?.match(/\/system\/([a-z0-9-]+)\.png$/i)?.[1];
  if (slug) return slug.toUpperCase();
  return fullName.split("/")[0]!.trim();
}

export function toHudConsoles(
  progress: CompletionProgress,
  icons: Map<number, string>,
): HudConsole[] {
  const byConsole = new Map<number, HudConsole>();

  for (const entry of progress.Results ?? []) {
    const id = entry.ConsoleID ?? 0;
    const fullName = entry.ConsoleName ?? "?";
    const iconUrl = icons.get(id) ?? null;
    let row = byConsole.get(id);
    if (!row) {
      row = {
        id,
        name: shortConsoleName(fullName, iconUrl),
        fullName,
        iconUrl,
        unfinished: 0,
        beaten: 0,
        mastered: 0,
        total: 0,
      };
      byConsole.set(id, row);
    }

    const kind = entry.HighestAwardKind ?? null;
    if (kind === "mastered" || kind === "completed") row.mastered += 1;
    else if (kind === "beaten-hardcore" || kind === "beaten-softcore") row.beaten += 1;
    else row.unfinished += 1;
    row.total += 1;
  }

  return [...byConsole.values()].sort((a, b) => b.total - a.total);
}

/**
 * Flatten the per-game achievement payload into what the panel needs.
 *
 * Rarity is computed here rather than in QML: the panel renders fields, it does
 * not derive them, and this keeps the sort comparators trivial on the QML side.
 */
export function toHudAchievements(progress: GameProgress): HudGameAchievement[] {
  const players = progress.NumDistinctPlayers ?? 0;

  return Object.values(progress.Achievements ?? {})
    .filter((entry): entry is typeof entry & { ID: number } => typeof entry.ID === "number")
    .map((entry) => {
      const unlockedAt = entry.DateEarnedHardcore ?? entry.DateEarned ?? null;
      const awarded = entry.NumAwarded ?? 0;
      const awardedHardcore = entry.NumAwardedHardcore ?? 0;
      return {
        id: entry.ID,
        title: entry.Title ?? "",
        description: entry.Description ?? "",
        points: entry.Points ?? 0,
        trueRatio: entry.TrueRatio ?? 0,
        type: entry.Type ?? "",
        badgeUrl: badgeUrl(entry.BadgeName),
        url: achievementPageUrl(entry.ID),
        unlocked: unlockedAt !== null,
        unlockedAt,
        hardcore: entry.DateEarnedHardcore != null,
        rarityPct: players > 0 ? Math.round((awarded / players) * 1000) / 10 : null,
        rarityHardcorePct:
          players > 0 ? Math.round((awardedHardcore / players) * 1000) / 10 : null,
        displayOrder: entry.DisplayOrder ?? 0,
        // Filled in by the daemon once the set's logic is loaded; the web API
        // knows nothing about rooms.
        places: [],
        // The core set's; `Subsets.fetched` labels a subset's own rows.
        set: null,
      };
    })
    .sort((a, b) => a.displayOrder - b.displayOrder);
}

/**
 * An unlock RetroArch has announced locally but the server has not confirmed.
 *
 * The RA API learns about an unlock only after RetroArch uploads it, so for a
 * few seconds the panel would contradict what the player just saw on screen.
 * These entries bridge that gap; the server payload replaces them as soon as it
 * agrees, and nothing here is ever written back to RA.
 */
export type PendingUnlock = {
  id: number;
  title: string;
  description: string;
  points: number;
  badgeUrl: string | null;
  /** RA's own timestamp shape, so it sorts against server values. */
  at: string;
  hardcore: boolean;
  /** The subset it belongs to, or null for the core set: only a core unlock moves `progress`. */
  set: string | null;
};

/** RA sends "YYYY-MM-DD HH:MM:SS" in UTC; match it so string sorts stay valid. */
export function raTimestamp(date: Date): string {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

/** Build a pending entry from the row we already hold for that achievement. */
export function pendingUnlockFrom(
  achievement: HudGameAchievement,
  hardcore: boolean,
  at: Date,
): PendingUnlock {
  return {
    id: achievement.id,
    title: achievement.title,
    description: achievement.description,
    points: achievement.points,
    badgeUrl: achievement.badgeUrl,
    at: raTimestamp(at),
    hardcore,
    set: achievement.set,
  };
}

/**
 * Overlay locally-detected unlocks on top of the last server payload.
 *
 * Applied on every publish rather than mutating the stored payload: the server
 * data stays pristine, so when it finally reports the unlock the overlay simply
 * stops being needed -- no flicker back to "locked", no double counting.
 */
export function applyPendingUnlocks(
  achievements: HudGameAchievement[],
  recent: HudAchievement[],
  progress: HudState["progress"],
  pending: PendingUnlock[],
  recentCount: number,
): {
  achievements: HudGameAchievement[];
  recent: HudAchievement[];
  progress: HudState["progress"];
} {
  if (pending.length === 0) return { achievements, recent, progress };

  const byId = new Map(pending.map((entry) => [entry.id, entry]));

  const mergedAchievements = achievements.map((achievement) => {
    const entry = byId.get(achievement.id);
    // Already unlocked server-side: the payload wins, the overlay is redundant.
    if (!entry || achievement.unlocked) return achievement;
    return {
      ...achievement,
      unlocked: true,
      unlockedAt: entry.at,
      hardcore: entry.hardcore,
    };
  });

  // Only entries the server has not caught up on count towards the deltas,
  // otherwise a confirmed unlock would be counted twice.
  const unconfirmed = pending.filter(
    (entry) => !achievements.some((a) => a.id === entry.id && a.unlocked),
  );

  const mergedRecent = [
    ...unconfirmed.map((entry) => ({
      id: entry.id,
      title: entry.title,
      description: entry.description,
      points: entry.points,
      badgeUrl: entry.badgeUrl,
      unlockedAt: entry.at,
      hardcore: entry.hardcore,
    })),
    ...recent.filter((a) => !byId.has(a.id ?? -1)),
  ]
    .sort((a, b) => (b.unlockedAt ?? "").localeCompare(a.unlockedAt ?? ""))
    .slice(0, recentCount);

  // `progress` is the core set's: a subset unlock is in the list and the recent
  // rows, but counting it here would put 75/109 on screen for 74 core unlocks.
  const core = unconfirmed.filter((entry) => entry.set === null);
  const points = core.reduce((sum, entry) => sum + entry.points, 0);
  const hardcorePoints = core
    .filter((entry) => entry.hardcore)
    .reduce((sum, entry) => sum + entry.points, 0);
  const hardcoreCount = core.filter((entry) => entry.hardcore).length;

  return {
    achievements: mergedAchievements,
    recent: mergedRecent,
    // Null means RA has no award record for this game yet; inventing totals
    // there would put "3/0" on screen.
    progress: progress
      ? {
          ...progress,
          earned: progress.earned + core.length,
          points: progress.points + points,
          earnedHardcore: progress.earnedHardcore + hardcoreCount,
          pointsHardcore: progress.pointsHardcore + hardcorePoints,
        }
      : progress,
  };
}

/**
 * Atomic write: the QML panel watches this file. A plain writeFile can be read
 * half-written, and Quickshell would choke on truncated JSON. Writing to a temp
 * file in the same directory and renaming makes the swap atomic on the same
 * filesystem.
 */
async function writeAtomic(path: string, payload: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, payload, "utf8");
  await rename(tmp, path);
}

/** `state.json`. Pretty-printed: written rarely, and read by a human debugging. */
export async function writeSlowState(
  path: string,
  state: HudState,
  localise?: MediaResolver,
): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(toSlowState(state, localise), null, 2)}\n`);
}

/**
 * `live.json`. Compact on purpose: it is written whenever emulated RAM moves and
 * nothing reads it by eye, so indentation would be a third of the bytes spent
 * for no reader.
 */
export async function writeLiveState(
  path: string,
  state: HudState,
  localise?: MediaResolver,
): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(toLiveState(state, localise))}\n`);
}

/**
 * Cheap change detection for `state.json`, so we do not trigger a QML repaint
 * -- and a re-sort of the whole achievement list -- for nothing.
 */
export function slowFingerprint(state: HudState): string {
  return JSON.stringify({
    running: state.retroarchRunning,
    content: state.contentLoaded,
    syncing: state.syncing,
    suppressed: state.suppressed,
    game: state.game?.id ?? null,
    progress: state.progress,
    recent: state.recent.map((a) => `${a.id}:${a.unlockedAt}`),
    achievements: state.achievements.length,
    unlocked: state.achievements.filter((a) => a.unlocked).length,
    // Places arrive after the list -- they need the set's logic, which loads
    // later -- so their arrival alone has to be worth a rewrite.
    placed: state.achievements.filter((a) => a.places.length > 0).length,
    consoles: state.consoles.map((c) => `${c.id}:${c.unfinished}/${c.beaten}/${c.mastered}`),
    // Only the flagged ids: the medians behind them are static, so a change here
    // means the set of warnings changed, which is the only thing worth a repaint.
    missables: state.missables.behind.map((m) => m.id),
    session: state.session ? `${state.session.game}:${state.session.startedAt}` : null,
    rank: state.profile.rank,
    points: state.profile.totalPoints,
    stale: state.stale,
    hardcore: state.hardcore,
    logTap: state.logTap,
    capture: state.latestCapture?.url ?? null,
    recap: state.recap?.until ?? null,
    // Every figure in it moves a few times an evening at most.
    onThisGame: state.onThisGame,
    boards: state.boards.map((b) => `${b.id}:${b.rank}:${b.best}:${b.top}`),
    subsets: state.subsets.map((x) => `${x.gameId}:${x.earned}/${x.total}`),
    weekly: state.weekly ? `${state.weekly.achievementId}:${state.weekly.earned}` : null,
    award: state.award,
    overview: state.overview,
    // A snapshot every five minutes at most: its time is what moves.
    requests: state.requests?.at ?? null,
    suggestions: state.suggestions,
  });
}

/** Cheap change detection for `live.json`. */
export function liveFingerprint(state: HudState): string {
  return JSON.stringify({
    game: state.game?.id ?? null,
    rp: state.game?.richPresence ?? "",
    // Trackers move constantly while playing; the value is the whole point, so
    // it belongs in the fingerprint. The leaderboard clock deliberately does
    // not: `anchorAt` only moves on a pause or a new attempt, and the panel
    // advances the display itself.
    trackers: state.trackers.map((t) => `${t.id}:${t.current}/${t.target}`),
    leaderboards: state.leaderboards.map(
      (l) =>
        `${l.id}:${l.anchorAt}:${l.running}:${l.value ?? ""}:${l.attempts}:${l.newRecord}` +
        `:${l.standing?.rank ?? ""}:${l.standing?.best ?? ""}`,
    ),
    challenges: state.challenges.map((c) => c.id),
    // The place, the ids and what each still misses: the rows themselves are
    // fixed for the set, so a change means the player walked somewhere or a
    // condition moved, which is the whole signal.
    here: state.here
      ? `${state.here.place}:${state.here.remaining}:` +
        state.here.achievements.map((a) => `${a.id}/${a.imminent.join("|")}`).join(",")
      : null,
    // Attempt totals move when an attempt opens or closes -- a handful of times
    // an evening -- so they cost nothing here, unlike the running clock. The
    // elapsed clock is deliberately absent: the panel ages it from `startedAt`.
    session: state.session
      ? `${state.session.stats.unlocks}:${state.session.stats.points}`
      : null,
    memory: state.memory.available,
    paused: state.paused,
    richPresenceFallback: state.richPresenceFallback,
    // The step's id and what it misses: the rest of the row follows them.
    next: state.next ? `${state.next.id}:${state.next.missing.join("|")}` : null,
  });
}
