/**
 * The live layer: everything computed from emulated RAM rather than fetched.
 *
 * This is what closes the three gaps the web API leaves open:
 *
 *   rich presence      RA only echoes back what RetroArch last uploaded, so it
 *                      trails by up to ~3 minutes. Computed here, it is current.
 *   measured progress  never exposed by the API and never logged. Computed here.
 *   leaderboard timers never exposed either; bracketed by log events and run as
 *                      a clock in between (see `src/leaderboards.ts`).
 *
 * It owns the assembly, not the mechanisms: parsing lives in `rcheevos.ts`,
 * `richpresence.ts`, `trackers.ts` and `leaderboards.ts`, memory access in
 * `core-memory.ts`, and the patch download in `ra-connect.ts`. Keeping the wiring
 * in one place is what stops `main.ts` -- already the busiest file here -- from
 * growing another two hundred lines of subsystem.
 */

import { log } from "./log.ts";
import type { Config } from "./config.ts";
import { hasIndirection, type Condition } from "./rcheevos.ts";
import { achievementPageUrl, mediaUrl } from "./ra-api.ts";
import {
  type MemoryReader,
  type Span,
  createMemoryReader,
  peekFrom,
  planSpans,
  readIndirect,
  spanBytes,
} from "./core-memory.ts";
import {
  type CompiledLeaderboard,
  type LeaderboardStanding,
  AttemptTracker,
  beatsBest,
  compileLeaderboards,
  formatValue,
  leaderboardAddresses,
  valueMilliseconds,
} from "./leaderboards.ts";
import {
  type RichPresenceScript,
  evaluateRichPresence,
  parseRichPresence,
  richPresenceAddresses,
} from "./richpresence.ts";
import {
  type TrackableAchievement,
  compileTrackers,
  readTrackers,
  trackerAddresses,
} from "./trackers.ts";
import {
  type ChallengeAchievement,
  challengeAddresses,
  compileChallenges,
  readChallenges,
} from "./challenges.ts";
import {
  type ProximityEntry,
  type ProximityReading,
  compileProximity,
  proximityAddresses,
  readProximity,
} from "./proximity.ts";
import {
  type HereReading,
  type HereSet,
  compileHere,
  placesOf,
  hereAddresses,
  placeName,
  readHere,
} from "./here.ts";
import { NO_LEADERBOARD_STATS, type History } from "./history.ts";
import {
  describeCondition,
  fetchCodeNotes,
  indexCodeNotes,
  readCachedCodeNotes,
  writeCachedCodeNotes,
} from "./code-notes.ts";
import {
  type ConnectCredentials,
  fetchPatch,
  fetchSubsets,
  type PatchData,
  readCachedPatch,
  readCachedSubsets,
  type Subset,
  writeCachedPatch,
  writeCachedSubsets,
} from "./ra-connect.ts";
import { officialIds, setDrift } from "./set-revision.ts";
import type { LeaderboardEvent } from "./retroarch-log.ts";
import type {
  HudChallenge,
  HudGameAchievement,
  HudHere,
  HudHereAchievement,
  HudBoard,
  HudLeaderboard,
  HudTracker,
  RichPresenceFallback,
} from "./state.ts";

export type LiveReading = {
  /** Locally computed rich presence, or null to keep the server's copy. */
  richPresence: string | null;
  /**
   * When that string last *changed*, as epoch milliseconds.
   *
   * Emphatically not "when we last looked". The published timestamp feeds the
   * state fingerprint, so restamping it every poll would rewrite `state.json`
   * four times a second and make the panel rebuild its achievement list just as
   * often -- which is exactly the repaint budget the fingerprint exists to
   * protect.
   */
  richPresenceAt: number | null;
  trackers: HudTracker[];
  leaderboards: HudLeaderboard[];
  challenges: HudChallenge[];
  /** What is within reach: playable here, or imminent anywhere. Null when nothing is. */
  here: HudHere | null;
  memory: { available: boolean; reason: string | null };
  /**
   * Why rich presence is the server's copy rather than computed here, or null
   * when it is local or there is no game to compute it for. The server's copy
   * lags by up to two minutes, and the panel says so instead of passing it off
   * as live. `disabled` is the user's own choice and not a degradation.
   */
  richPresenceFallback: RichPresenceFallback | null;
};

const EMPTY: LiveReading = {
  richPresence: null,
  richPresenceAt: null,
  trackers: [],
  leaderboards: [],
  challenges: [],
  here: null,
  memory: { available: false, reason: "no game loaded" },
  richPresenceFallback: null,
};


/** How often RetroArch pings RA, publishing its current rich presence. */
const RICH_PRESENCE_PING_MS = 120_000;
/**
 * How long a local string stays a valid answer once it has stopped being current.
 *
 * The server shows whatever the last ping carried, so a string can still be
 * there up to one ping interval after the player left the room it describes.
 * Measured from when the string *ended*, not when it began: a string current for
 * ten minutes is exactly as fresh as one current for ten seconds the moment it is
 * replaced. When we read the server does not enter into it -- we judge whatever
 * the last ping left there. The second interval absorbs ping jitter and any
 * caching on RA's side, which has not been measured.
 */
const ORACLE_WINDOW_MS = 2 * RICH_PRESENCE_PING_MS;

/** Whether a local string can still be the one the server is showing. */
function mayBeOnServer(entry: { until: number | null }, now: number): boolean {
  return entry.until === null || now - entry.until <= ORACLE_WINDOW_MS;
}

/** Consecutive unexplained server values before local evaluation is distrusted. */
const ORACLE_STRIKES = 3;

/**
 * Rows the "within reach" block keeps for the radar's finds from elsewhere. A
 * busy room fills the block on its own; without a reserve, merging the radar
 * into it would make an achievement bound to no place disappear from the panel.
 */
const REACH_RESERVED = 2;

const NO_PLACES: ReadonlyMap<number, string[]> = new Map();

export class LiveLayer {
  private readonly config: Config;
  private readonly reader: MemoryReader;
  private readonly attempts = new AttemptTracker();
  /**
   * The session log, when one is open. Optional by construction: history is a
   * convenience, and a state directory that cannot be written must cost the
   * player their attempt counters and nothing else.
   */
  private readonly sessionHistory: History | null;

  private gameId: number | null = null;
  private script: RichPresenceScript | null = null;
  private trackables: TrackableAchievement[] = [];
  private challengeables: ChallengeAchievement[] = [];
  /**
   * Every trigger in the set, when the radar is on.
   *
   * Mutually exclusive with `challengeables`: a trigger must be advanced exactly
   * once per poll or its hit counters double, and the radar's pass already
   * reports which achievements are primed. See `src/proximity.ts`.
   */
  private proximities: ProximityEntry[] = [];
  /**
   * Address -> the set author's own name for it, when the radar is on.
   *
   * Empty is the normal degraded state, not a failure: a game nobody has mapped,
   * or an unreachable Connect API. Every condition then keeps its raw
   * expression, which is what the radar showed before code notes existed.
   */
  private codeNotes = new Map<number, string>();
  private leaderboards = new Map<number, CompiledLeaderboard>();
  /**
   * Standings from RA, keyed by board. Filled from `src/api-tasks.ts` on a game load and
   * after a submission -- they move on other players' schedules, so polling them
   * would be spending requests to watch paint dry.
   */
  private standings = new Map<number, LeaderboardStanding>();
  private spans: Span[] = [];
  /**
   * Every compiled condition group that reads through a pointer.
   *
   * Flattened across trackers, triggers, rich presence and leaderboards, because
   * the reader resolves them all in one set of rounds -- one datagram carrying
   * four structs beats four carrying one each. Empty for a set that uses no
   * pointers, which makes the whole mechanism cost nothing there.
   */
  private indirectGroups: Condition[][] = [];

  private richPresence: string | null = null;
  private richPresenceAt: number | null = null;
  private readings: { id: number; current: number; target: number }[] = [];
  private primed: number[] = [];
  private near: ProximityReading[] = [];
  /** Which achievements belong to which place in this set. Null when unknowable. */
  private hereSet: HereSet | null = null;
  /** The same, by name, for the panel's place filter and sort. See `placesOf`. */
  private places: Map<number, string[]> = new Map();
  private hereReading: HereReading | null = null;
  private available = false;
  private reason: string | null = "no game loaded";
  /** The content's RA hash, which names its subsets; null without the log tap. */
  private hash: string | null = null;
  /** The bonus sets compiled beside the core one. */
  private subsetList: Subset[] = [];
  /** The official achievement ids of the loaded logic per set game id, for `checkRevision`. */
  private logicIds: Map<number, Set<number>> = new Map();
  /** Whether each half of the logic came from the disk cache rather than RA this run. */
  private coreFromCache = false;
  private subsetsFromCache = false;
  /** The sets `checkRevision` has already judged this game load. */
  private revisionChecked: Set<number> = new Set();
  /**
   * Frames are not advancing. The panel then becomes a reading surface: the
   * player is looking at it rather than at the game, so the row caps that keep
   * the bars glanceable during play are lifted.
   */
  private paused = false;

  /** Cost accounting, reported on `RA_LIVE_STATS_MS`. See `report()`. */
  private polls = 0;
  private readMs = 0;
  private evalMs = 0;
  private nextReportAt = 0;

  /**
   * Recently emitted local strings, for the server cross-check below. `until` is
   * when the string stopped being current; null while it still is.
   */
  private history: { text: string; until: number | null }[] = [];
  /** The last server value judged, so a lagging one is not counted twice. */
  private lastJudged: string | null = null;
  private strikes = 0;
  private distrusted = false;

  /**
   * `reader` is injectable purely so the assembly can be tested against a
   * captured RAM snapshot: everything below depends on a live emulator
   * otherwise, and a subsystem that can only be exercised by launching a game
   * is a subsystem that stops being exercised.
   */
  constructor(config: Config, reader?: MemoryReader, history: History | null = null) {
    this.config = config;
    this.reader = reader ?? createMemoryReader(config.commandPort, config.memoryConcurrency);
    this.sessionHistory = history;
  }

  /**
   * Load and compile a game's definitions.
   *
   * Failure is normal, not exceptional: no credentials, an offline machine, a
   * game with no rich-presence script. Every path leaves the layer inert and
   * records why, so the panel shows the server's data instead of nothing.
   */
  async setGame(
    gameId: number,
    credentials: ConnectCredentials | null,
    signal?: AbortSignal,
    hash: string | null = null,
  ): Promise<void> {
    if (this.gameId === gameId) return;
    this.clear();
    this.gameId = gameId;

    let patch = await readCachedPatch(this.config.patchCacheDir, gameId);
    this.coreFromCache = patch !== null;
    if (!patch) {
      if (!credentials) {
        this.reason = "no RetroAchievements credentials in retroarch.cfg";
        return;
      }
      try {
        patch = await this.fetchAndCache(gameId, credentials, signal);
      } catch (error) {
        this.reason = (error as Error).message;
        return;
      }
    }
    this.hash = hash;
    const subsets = await this.loadSubsets(credentials, signal);
    // The game may have changed while the set list was out.
    if (this.gameId !== gameId) return;
    await this.compile(gameId, patch, subsets, credentials, signal);
  }

  /** Fetch a game's logic from the Connect API and cache it; throws on a failed fetch only. */
  private async fetchAndCache(
    gameId: number,
    credentials: ConnectCredentials,
    signal?: AbortSignal,
  ): Promise<PatchData> {
    const patch = await fetchPatch(gameId, credentials, signal);
    try {
      await writeCachedPatch(this.config.patchCacheDir, gameId, patch);
    } catch (error) {
      // The layer works without the cache; only the next start pays for it.
      // Saying so out loud is the point -- a silent failure here hid an
      // unwritable cache directory for several commits.
      log.warn("cache.failed", `patch cache not written for game ${gameId}: ${String(error)}`, { gameId });
    }
    return patch;
  }

  /**
   * The loaded content's subsets, by its hash: from the disk cache within its
   * week, else from RA, else last week's, else none. Without a hash (no log
   * tap) there is no way to ask, and the content runs its core set alone here.
   */
  private async loadSubsets(credentials: ConnectCredentials | null, signal?: AbortSignal): Promise<Subset[]> {
    const hash = this.hash;
    if (hash === null) return [];
    const cached = await readCachedSubsets(this.config.patchCacheDir, hash);
    this.subsetsFromCache = cached !== null;
    if (cached?.fresh) return cached.subsets;
    if (!credentials) return cached?.subsets ?? [];
    try {
      const subsets = await this.fetchSubsetsAndCache(hash, credentials, signal);
      this.subsetsFromCache = false;
      return subsets;
    } catch (error) {
      log.warn("subsets.failed", `live: subsets unavailable for this content: ${(error as Error).message}`);
      return cached?.subsets ?? [];
    }
  }

  private async fetchSubsetsAndCache(
    hash: string,
    credentials: ConnectCredentials,
    signal?: AbortSignal,
  ): Promise<Subset[]> {
    const subsets = await fetchSubsets(hash, credentials, signal);
    try {
      await writeCachedSubsets(this.config.patchCacheDir, hash, subsets);
    } catch (error) {
      log.warn("cache.failed", `subset cache not written: ${String(error)}`);
    }
    return subsets;
  }

  /** The bonus sets compiled beside the core one, in RA's order. */
  subsets(): { gameId: number; title: string }[] {
    return this.subsetList.map((s) => ({ gameId: s.gameId, title: s.title }));
  }

  /**
   * Compare the web sets with the logic loaded from the disk cache, once per set
   * per game load, and refetch what was revised since it was cached
   * (src/set-revision.ts). RetroArch fetches the logic fresh at every load, so
   * this brings the layer back to what the emulator is actually evaluating.
   *
   * `web` holds the official ids of each set whose web list is in hand, keyed by
   * that set's game id (the core game's, or a subset's); a set whose list has
   * not arrived yet is judged when it does. Only cached logic is ever
   * questioned: logic fetched during this run is what RA serves now, and a web
   * set that still disagrees with it must not cause a refetch on every poll. A
   * failed refetch keeps the logic already compiled.
   *
   * True when the logic was reloaded, which also dropped the standings.
   */
  async checkRevision(
    gameId: number,
    web: ReadonlyMap<number, number[]>,
    credentials: ConnectCredentials | null,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.gameId !== gameId) return false;
    let core = false;
    let subsets = false;
    for (const [setId, webIds] of web) {
      const logic = this.logicIds.get(setId);
      if (logic === undefined || this.revisionChecked.has(setId)) continue;
      this.revisionChecked.add(setId);
      const isCore = setId === gameId;
      if (isCore ? !this.coreFromCache : !this.subsetsFromCache) continue;
      const drift = setDrift(webIds, logic);
      if (drift === null) continue;
      log.info(
        "set.revised",
        `live: set ${setId} revised since its logic was cached ` +
          `(${drift.added.length} added, ${drift.removed.length} removed); refetching`,
        { setId, added: drift.added.length, removed: drift.removed.length },
      );
      if (isCore) core = true;
      else subsets = true;
    }
    if ((!core && !subsets) || !credentials) return false;

    let patch: PatchData | null = null;
    let subsetList = this.subsetList;
    try {
      if (core) patch = await this.fetchAndCache(gameId, credentials, signal);
      if (subsets && this.hash !== null) subsetList = await this.fetchSubsetsAndCache(this.hash, credentials, signal);
    } catch (error) {
      log.warn("set.refetch_failed", `live: refetching the logic of game ${gameId} failed, keeping the cached one: ${(error as Error).message}`, { gameId });
      return false;
    }
    // The game may have changed while the requests were out.
    if (this.gameId !== gameId) return false;
    patch ??= await readCachedPatch(this.config.patchCacheDir, gameId);
    if (patch === null) return false;

    const checked = this.revisionChecked;
    const coreFromCache = this.coreFromCache && !core;
    const subsetsFromCache = this.subsetsFromCache && !subsets;
    const hash = this.hash;
    this.clear();
    this.gameId = gameId;
    this.hash = hash;
    this.coreFromCache = coreFromCache;
    this.subsetsFromCache = subsetsFromCache;
    this.revisionChecked = checked;
    await this.compile(gameId, patch, subsetList, credentials, signal);
    for (const [setId, webIds] of web) {
      const logic = this.logicIds.get(setId);
      if (logic !== undefined && setDrift(webIds, logic) !== null) {
        log.warn("set.drift", `live: the refetched logic of set ${setId} still differs from the web set; keeping it`, { setId });
      }
    }
    return true;
  }

  /** Compile a game's definitions, core and subsets together, into the readers and evaluators below. */
  private async compile(
    gameId: number,
    patch: PatchData,
    subsets: Subset[],
    credentials: ConnectCredentials | null,
    signal?: AbortSignal,
  ): Promise<void> {
    this.subsetList = subsets;
    this.logicIds = new Map([[gameId, officialIds(patch.Achievements)]]);
    for (const subset of subsets) this.logicIds.set(subset.gameId, officialIds(subset.achievements));
    // rcheevos runs every set of the content in one runtime, and so does this
    // layer: a subset's counters, radar rows and places are drawn like the
    // core's, and its unlocks arrive on the same log lines.
    const achievements = [...patch.Achievements, ...subsets.flatMap((s) => s.achievements)];
    const leaderboards = [...patch.Leaderboards, ...subsets.flatMap((s) => s.leaderboards)];
    const addresses = new Map<number, number>();

    if (this.config.localRichPresence && patch.RichPresencePatch) {
      this.script = parseRichPresence(patch.RichPresencePatch);
      richPresenceAddresses(this.script).forEach((width, address) => {
        addresses.set(address, Math.max(addresses.get(address) ?? 0, width));
      });
    }

    if (this.config.trackers) {
      this.trackables = compileTrackers(achievements);
      trackerAddresses(this.trackables, addresses);
    }

    // The radar is a superset of the challenge indicators and reports them from
    // the same pass, so exactly one of the two paths compiles.
    if (this.config.proximity) {
      this.proximities = compileProximity(achievements);
      proximityAddresses(this.proximities, addresses);
      // Only the radar renders conditions, so only the radar pays for the notes.
      await this.loadCodeNotes(gameId, credentials, signal);
    } else if (this.config.challenges) {
      this.challengeables = compileChallenges(achievements);
      challengeAddresses(this.challengeables, addresses);
    }

    // Reads one address the poll almost certainly already carries -- the whole
    // point is that a set's own place selector is something every location-bound
    // trigger already gates on.
    if (this.config.here) {
      this.hereSet = compileHere(achievements);
      hereAddresses(this.hereSet, addresses);
      this.places = placesOf(this.hereSet, this.script);
    }

    if (this.config.leaderboards) {
      const compiled = compileLeaderboards(leaderboards);
      for (const entry of compiled) this.leaderboards.set(entry.id, entry);
      // Only RAM-backed leaderboards contribute addresses; the clock-driven ones
      // read nothing at all.
      leaderboardAddresses(compiled, addresses);
    }

    this.indirectGroups = this.collectIndirectGroups();
    this.spans = planSpans(addresses, this.config.memoryBudgetBytes);
    this.reason = this.spans.length === 0 ? "nothing to read for this game" : null;
    this.nextReportAt = Date.now() + this.config.liveStatsMs;

    // The measurement the proximity radar is meant to be decided on: how many
    // addresses the compiled set actually touches, what the planner coalesces
    // that into, and how much of the per-poll budget it spends. Printed once per
    // game rather than per poll, because none of it moves in between -- and
    // under the same switch as the periodic report, so `RA_LIVE_STATS_MS=0`
    // means one thing rather than two.
    if (this.config.liveStatsMs === 0) return;
    const triggers = this.config.proximity
      ? `${this.proximities.length} triggers (radar)`
      : `${this.challengeables.length} triggers (challenges)`;
    if (this.config.here) {
      log.info(
        "live.places",
        this.hereSet
          ? `live: place selector 0x${this.hereSet.address.toString(16).padStart(6, "0")} ` +
              `(${this.hereSet.users} triggers, ${this.hereSet.values} values); ` +
              `${this.hereSet.entries.length} achievements bound to a place`
          : `live: no place selector found in game ${gameId}; the HERE block stays empty`,
      );
    }
    log.info(
      "live.game",
      `live: game ${gameId} -> ${addresses.size} addresses, ${this.spans.length} spans, ` +
        `${spanBytes(this.spans)}/${this.config.memoryBudgetBytes} bytes per poll; ` +
        `${triggers}, ${this.trackables.length} trackers, ${this.leaderboards.size} leaderboards` +
        (this.indirectGroups.length > 0
          ? `; ${this.indirectGroups.length} pointer chains (extra read round)`
          : ""),
      { gameId, addresses: addresses.size, spans: this.spans.length },
    );
  }

  /**
   * Names for this game's addresses, cached on disk beside the patch.
   *
   * Every failure path here is a shrug: the radar keeps working and shows raw
   * expressions. It is logged rather than swallowed for the same reason the
   * patch cache is -- a silent catch on that one hid an unwritable directory for
   * several commits.
   */
  private async loadCodeNotes(
    gameId: number,
    credentials: ConnectCredentials | null,
    signal?: AbortSignal,
  ): Promise<void> {
    let notes = await readCachedCodeNotes(this.config.patchCacheDir, gameId);

    if (!notes && credentials) {
      try {
        notes = await fetchCodeNotes(gameId, credentials, signal);
        try {
          await writeCachedCodeNotes(this.config.patchCacheDir, gameId, notes);
        } catch (error) {
          log.warn("cache.failed", `code notes cache not written for game ${gameId}: ${String(error)}`, { gameId });
        }
      } catch (error) {
        log.warn("notes.failed", `code notes unavailable for game ${gameId}: ${(error as Error).message}`, { gameId });
      }
    }

    this.codeNotes = notes ? indexCodeNotes(notes) : new Map();
  }

  /**
   * The compiled groups that read through a pointer, from every subsystem.
   *
   * Flattened into one list because the reader resolves them together: a set
   * using `AddAddress` pays one extra round trip per poll for all of them at
   * once, not one per subsystem. A set using none produces an empty list, and
   * `readIndirect` then costs exactly what a plain read cost before.
   */
  private collectIndirectGroups(): Condition[][] {
    const groups: Condition[][] = [];

    const consider = (conditions: Condition[] | null | undefined) => {
      if (conditions && hasIndirection(conditions)) groups.push(conditions);
    };

    for (const trackable of this.trackables) trackable.groups.forEach(consider);
    for (const entry of [...this.proximities, ...this.challengeables]) {
      consider(entry.trigger.core);
      entry.trigger.alts.forEach(consider);
    }
    for (const board of this.leaderboards.values()) consider(board.value);
    if (this.script) {
      for (const line of this.script.display) {
        consider(line.condition);
        for (const part of line.parts) if (part.kind === "macro") consider(part.value);
      }
    }

    return groups;
  }

  clear(): void {
    this.gameId = null;
    this.script = null;
    this.trackables = [];
    this.challengeables = [];
    this.proximities = [];
    this.codeNotes.clear();
    this.leaderboards.clear();
    this.standings.clear();
    this.spans = [];
    this.indirectGroups = [];
    this.richPresence = null;
    this.richPresenceAt = null;
    this.readings = [];
    this.primed = [];
    this.near = [];
    this.hereSet = null;
    this.places = new Map();
    this.hereReading = null;
    this.polls = 0;
    this.readMs = 0;
    this.evalMs = 0;
    this.available = false;
    this.reason = "no game loaded";
    this.history = [];
    this.lastJudged = null;
    this.strikes = 0;
    this.distrusted = false;
    this.attempts.clear();
    this.hash = null;
    this.subsetList = [];
    this.logicIds = new Map();
    this.coreFromCache = false;
    this.subsetsFromCache = false;
    this.revisionChecked = new Set();
  }

  /**
   * Apply the leaderboard transitions RetroArch just logged.
   *
   * Also the only place an attempt can be written to the session log: the events
   * carry the exact brackets, and only this layer holds the compiled definition
   * that says what unit the submitted figure is in.
   */
  applyLeaderboardEvents(events: LeaderboardEvent[], now = Date.now()): void {
    if (!this.config.leaderboards) return;
    for (const event of events) {
      if (event.kind === "started") {
        const compiled = this.leaderboards.get(event.leaderboardId);
        // An unknown id means the set moved under the cache; a title-only entry
        // would render a timer with no unit, so it is dropped instead.
        if (compiled) {
          this.attempts.start(compiled, now);
          this.sessionHistory?.attemptStarted(event.leaderboardId, now);
        }
        continue;
      }
      if (event.kind === "submitted") {
        const compiled = this.leaderboards.get(event.leaderboardId);
        const valueMs = compiled ? valueMilliseconds(compiled.format, event.raw) : null;
        // Against the best RA held when this landed -- see `Attempt.newRecord`.
        const record = beatsBest(
          valueMs,
          this.standings.get(event.leaderboardId)?.bestMs ?? null,
          compiled?.lowerIsBetter ?? true,
        );
        // Replace our approximation with the figure RetroArch actually sent.
        this.attempts.submit(event.leaderboardId, event.formatted, now, record);
        this.sessionHistory?.attemptClosed(
          event.leaderboardId,
          "submitted",
          { value: event.raw, valueMs, formatted: event.formatted },
          now,
        );
        continue;
      }
      this.attempts.stop(event.leaderboardId);
      // A cancelled attempt still happened: "your fourth try tonight" counts the
      // ones you abandoned, which is most of them.
      this.sessionHistory?.attemptClosed(
        event.leaderboardId,
        "canceled",
        { value: null, valueMs: null, formatted: null },
        now,
      );
    }
  }

  setPaused(paused: boolean, now = Date.now()): void {
    this.paused = paused;
    this.attempts.setPaused(paused, now);
  }

  /** Why the local evaluator is not the source right now; see `LiveReading`. */
  private richPresenceFallback(): RichPresenceFallback | null {
    if (!this.config.localRichPresence) return "disabled";
    if (this.distrusted) return "distrusted";
    if (!this.script) return "no-script";
    if (!this.available) return "no-memory";
    return null;
  }

  /** Read RAM and re-evaluate everything that depends on it. */
  async poll(now = Date.now()): Promise<void> {
    if (this.gameId === null || this.spans.length === 0) return;

    const startedAt = performance.now();
    const ok = await readIndirect(
      this.reader,
      this.spans,
      this.indirectGroups,
      this.config.memoryBudgetBytes,
    );
    const readAt = performance.now();
    this.polls += 1;
    this.readMs += readAt - startedAt;

    if (!ok) {
      this.available = false;
      this.reason = this.reader.unavailableReason();
      this.report(now);
      return;
    }

    this.available = true;
    // A read can succeed and still be partial -- an achievement pointing at a
    // region the core does not expose. Keep the reader's note so the state file
    // explains why one tracker is missing.
    this.reason = this.reader.unavailableReason();
    const peek = peekFrom(this.reader.snapshot());

    if (this.script && !this.distrusted) {
      const text = evaluateRichPresence(this.script, peek);
      if (text !== this.richPresence) {
        const current = this.history.at(-1);
        if (current && current.until === null) current.until = now;
        if (text !== null) this.history.push({ text, until: null });
        this.richPresenceAt = text === null ? null : now;
      }
      this.richPresence = text;
      this.history = this.history.filter((entry) => mayBeOnServer(entry, now));
    }

    this.readings = this.trackables.length > 0 ? readTrackers(this.trackables, peek) : [];

    // Every compiled trigger is advanced, not just the ones on screen: the hit
    // counters and resets only stay in step if the machine sees every sample.
    if (this.proximities.length > 0) {
      const pass = readProximity(this.proximities, peek, {
        maxUnmet: this.config.proximityMaxUnmet,
        // Two seconds of un-paused polls at the default cadence. Long enough that
        // walking through a room does not populate the radar, short enough that
        // standing in the right one fills it before you leave.
        minActivePolls: Math.max(1, Math.round(2000 / this.config.memoryIntervalMs)),
      });
      this.primed = pass.primed;
      this.near = pass.nearby;
    } else {
      this.primed =
        this.challengeables.length > 0 ? readChallenges(this.challengeables, peek) : [];
    }

    this.hereReading = readHere(this.hereSet, peek);

    if (this.attempts.size > 0) this.attempts.refreshValues(this.leaderboards, peek);

    this.evalMs += performance.now() - readAt;
    this.report(now);
  }

  /**
   * Report what the live layer costs, on its own slow cadence.
   *
   * The read and the evaluation are separated on purpose: they have different
   * fixes. A large read figure means the span plan is wrong or RetroArch is
   * struggling to service the requests; a large evaluation figure means too many
   * triggers were compiled, which is the proximity radar's dial.
   */
  private report(now: number): void {
    if (this.config.liveStatsMs === 0 || this.polls === 0 || now < this.nextReportAt) return;
    log.info(
      "live.stats",
      `live: ${this.polls} polls, read ${(this.readMs / this.polls).toFixed(1)} ms avg, ` +
        `eval ${(this.evalMs / this.polls).toFixed(2)} ms avg, ` +
        `${this.spans.length} spans / ${spanBytes(this.spans)} bytes per poll`,
    );
    this.polls = 0;
    this.readMs = 0;
    this.evalMs = 0;
    this.nextReportAt = now + this.config.liveStatsMs;
  }

  /**
   * Place names per achievement, for `gameId`'s set only: an achievement list
   * for another game must never be labelled with this set's rooms.
   */
  placesFor(gameId: number | null): ReadonlyMap<number, string[]> {
    return gameId !== null && gameId === this.gameId ? this.places : NO_PLACES;
  }

  /**
   * Every leaderboard of this game with where you stand on it, for the
   * dashboard -- the bar only ever shows the one running. Order is the set's.
   */
  boardsTable(): HudBoard[] {
    return [...this.leaderboards.values()].map((board) => {
      const standing = this.standings.get(board.id) ?? null;
      return {
        id: board.id,
        title: board.title,
        description: board.description,
        best: standing?.best ?? null,
        rank: standing?.rank ?? null,
        top: standing?.top ?? null,
        topUser: standing?.topUser ?? null,
      };
    });
  }

  /** A compiled leaderboard's title and direction, for the end-of-session recap. */
  leaderboardInfo(id: number): { title: string; lowerIsBetter: boolean } | null {
    const board = this.leaderboards.get(id);
    return board ? { title: board.title, lowerIsBetter: board.lowerIsBetter } : null;
  }

  /** Hand the layer RA's view of this game's boards. See `mergeStandings`. */
  setStandings(standings: Map<number, LeaderboardStanding>): void {
    this.standings = standings;
  }

  /**
   * Cross-check against the server's copy of rich presence.
   *
   * RA is a free oracle here: it publishes the string RetroArch computed with the
   * real rcheevos, a couple of minutes late. If nothing we produced in that
   * window matches it, our address space or our evaluator is wrong for this
   * console -- and the honest response is to stop trusting the local value
   * rather than to keep showing a confident, wrong string.
   *
   * A strike is a *new* server value. The summary is polled more often than
   * RetroArch pings, so the same lagging string is read several times; counting
   * each read let one disagreement -- a reset that moved the player instantly
   * while the server still described the previous room -- demote a correct
   * evaluator on its own.
   */
  noteServerRichPresence(text: string | null | undefined, now = Date.now()): void {
    if (!this.script || this.distrusted || !text) return;
    if (this.history.length === 0) return;
    if (text === this.lastJudged) return;
    this.lastJudged = text;

    const seen = this.history.some((entry) => entry.text === text && mayBeOnServer(entry, now));
    if (seen) {
      this.strikes = 0;
      return;
    }

    this.strikes += 1;
    if (this.strikes < ORACLE_STRIKES) return;

    this.distrusted = true;
    this.richPresence = null;
    this.richPresenceAt = null;
    // Worth a log line: it is the one failure mode a user cannot see directly.
    log.warn(
      "rp.distrusted",
      `local rich presence disagreed with the server ${ORACLE_STRIKES} times; falling back to the server's value`,
    );
  }

  /**
   * Assemble the panel-facing view.
   *
   * Takes the current achievement list so an achievement already earned in the
   * mode being played never shows a tracker -- RetroArch stops tracking those
   * too, and a "5/5" that never disappears reads like a bug.
   */
  /**
   * What is within reach: what the set ties to the place the player is standing
   * in, then what the proximity radar puts one condition away anywhere else.
   *
   * Ordering is the whole design here. This block is the one place the panel
   * offers a *choice* rather than a fact, so it has to put the thing you would
   * regret missing first. Local rows come first:
   *
   *   1. **missables**, because leaving the room is what makes them unwinnable;
   *   2. **progression and win conditions**, the critical path;
   *   3. everything else by unlock rate, **commonest first** -- the cheapest way
   *      to turn a visit into an unlock.
   *
   * A local row the radar also puts within reach carries the missing condition
   * rather than appearing a second time. Then come the radar's rows from
   * elsewhere -- "collect 999 rupees" is bound to no place, and merging the two
   * blocks must not make it vanish -- fewest conditions missing first, with up to
   * `REACH_RESERVED` slots of their own so a busy room cannot push them off.
   *
   * Rows already earned in the mode being played are dropped, exactly as the
   * trackers drop them.
   */
  private reachList(
    achievements: HudGameAchievement[],
    earned: Set<number>,
    hardcore: boolean,
    imminent: Map<number, string[]>,
    compiled: Map<number, ChallengeAchievement>,
  ): HudHere | null {
    const rarityOf = new Map(
      achievements.map((a) => [a.id, hardcore ? a.rarityHardcorePct : a.rarityPct]),
    );
    const pointsOf = new Map(achievements.map((a) => [a.id, a.points]));
    const row = (
      id: number,
      entry: { title: string; description: string; badgeName: string | null; type: string | null },
      local: boolean,
    ): HudHereAchievement => ({
      id,
      title: entry.title,
      description: entry.description,
      badgeUrl: entry.badgeName ? (mediaUrl(`/Badge/${entry.badgeName}.png`) ?? null) : null,
      url: achievementPageUrl(id),
      type: entry.type ?? "",
      points: pointsOf.get(id) ?? 0,
      rarityPct: rarityOf.get(id) ?? null,
      local,
      imminent: imminent.get(id) ?? [],
    });

    const local: HudHereAchievement[] = [];
    let place: string | null = null;
    if (this.hereSet && this.hereReading) {
      // A set that names its places and does not name *this* one is saying the
      // player is "anywhere else" -- which is not a place to list achievements
      // for, and is the value whole-run triggers gate on. See `placeName`.
      const name = placeName(this.script, this.hereSet.address, this.hereReading.place);
      if (name.named || !name.hasTable) {
        place = name.named ? name.name : null;
        const byId = new Map(this.hereSet.entries.map((entry) => [entry.id, entry]));
        for (const id of this.hereReading.ids) {
          if (earned.has(id)) continue;
          const entry = byId.get(id);
          if (entry) local.push(row(id, entry, true));
        }
      }
    }

    const rank = (type: string): number => {
      if (type === "missable") return 0;
      if (type === "progression" || type === "win_condition") return 1;
      return 2;
    };
    local.sort(
      (a, b) =>
        rank(a.type) - rank(b.type) ||
        // Unknown rarity sorts last rather than pretending to be common.
        (b.rarityPct ?? -1) - (a.rarityPct ?? -1) ||
        a.title.localeCompare(b.title),
    );

    // The radar's own order, fewest conditions missing first.
    const localIds = new Set(local.map((entry) => entry.id));
    const elsewhere: HudHereAchievement[] = [];
    for (const id of imminent.keys()) {
      if (localIds.has(id)) continue;
      const entry = compiled.get(id);
      if (entry) elsewhere.push(row(id, entry, false));
    }

    if (local.length === 0 && elsewhere.length === 0) return null;
    const shownElsewhere = elsewhere.slice(0, REACH_RESERVED);
    const cap = this.paused ? Infinity : this.config.hereMax;
    const shownLocal = local.slice(0, Math.max(0, cap - shownElsewhere.length));
    return {
      place: local.length > 0 ? place : null,
      achievements: [...shownLocal, ...shownElsewhere],
      remaining: local.length,
    };
  }

  reading(
    achievements: HudGameAchievement[],
    hardcore: boolean,
    now = Date.now(),
  ): LiveReading {
    if (this.gameId === null) return EMPTY;

    const earned = new Set(
      achievements
        .filter((a) => (hardcore ? a.unlocked && a.hardcore : a.unlocked))
        .map((a) => a.id),
    );
    const byId = new Map(this.trackables.map((t) => [t.id, t]));

    const trackers: HudTracker[] = [];
    for (const reading of this.readings) {
      if (earned.has(reading.id)) continue;
      const trackable = byId.get(reading.id);
      if (!trackable) continue;
      trackers.push({
        id: reading.id,
        title: trackable.title,
        description: trackable.description,
        badgeUrl: trackable.badgeName
          ? (mediaUrl(`/Badge/${trackable.badgeName}.png`) ?? null)
          : null,
        url: achievementPageUrl(reading.id),
        type: trackable.type ?? "",
        current: reading.current,
        target: reading.target,
        pct: Math.round((reading.current / reading.target) * 100),
      });
    }

    // Where you are standing first, then closest to done.
    //
    // "Closest to done" alone was the rule, and it was written for room counters:
    // finish the chests before you leave. A whole-run counter breaks it -- "obtain
    // all key items" sat at 91 % permanently and took the top slot from the
    // dungeon actually on screen. Location-bound counters therefore sort above
    // global ones, and the original rule orders each block; see
    // `markLocationBound` in `src/trackers.ts` for how the two are told apart.
    const boundToPlace = (id: number) => (byId.get(id)?.locationBound ? 1 : 0);
    trackers.sort(
      (a, b) =>
        boundToPlace(b.id) - boundToPlace(a.id) ||
        b.pct - a.pct ||
        a.title.localeCompare(b.title),
    );

    // One index over whichever set was compiled: the radar path carries the same
    // titles and badges, it simply holds every achievement rather than a subset.
    const compiled: ChallengeAchievement[] =
      this.proximities.length > 0 ? this.proximities : this.challengeables;
    const byChallengeId = new Map(compiled.map((entry) => [entry.id, entry]));

    const challenges: HudChallenge[] = [];
    for (const id of this.primed) {
      if (earned.has(id)) continue;
      const challenge = byChallengeId.get(id);
      if (!challenge) continue;
      challenges.push({
        id,
        title: challenge.title,
        description: challenge.description,
        badgeUrl: challenge.badgeName
          ? (mediaUrl(`/Badge/${challenge.badgeName}.png`) ?? null)
          : null,
        url: achievementPageUrl(id),
        type: challenge.type ?? "",
      });
    }

    // Measured achievements are already drawn above with a real counter
    // ("3/7 chests"), which is a far better answer than anything the radar can
    // say about the same trigger -- its remaining condition is an accumulator
    // tail, and "total = 56" next to an existing "51/56" is noise. Deduplicated
    // against every reading rather than the displayed slice, so an achievement
    // cannot move between the two blocks as the tracker list is trimmed.
    const measured = new Set(this.readings.map((entry) => entry.id));

    // What the radar says is missing, per achievement, in the radar's order.
    const imminent = new Map<number, string[]>();
    for (const reading of this.near) {
      if (measured.has(reading.id)) continue;
      // An achievement already earned in the mode being played is not something
      // to be "close to"; the same rule the trackers and challenges follow.
      if (earned.has(reading.id)) continue;
      if (!byChallengeId.has(reading.id)) continue;

      // Only rows the radar can actually explain. A condition it cannot name is
      // one the player cannot act on, and `total = 56` next to an achievement
      // title reads as a bug in the panel rather than as a hint -- which is
      // exactly how it was received. See the header of `src/code-notes.ts`.
      const described: (string | null)[] = reading.conditions.map((condition) =>
        describeCondition(condition, this.codeNotes),
      );
      if (described.some((text) => text === null)) continue;
      imminent.set(reading.id, described as string[]);
    }

    return {
      richPresence: this.distrusted ? null : this.richPresence,
      richPresenceAt: this.distrusted ? null : this.richPresenceAt,
      // Paused, nobody is playing: the bar is being read, so show it all.
      trackers: this.paused ? trackers : trackers.slice(0, this.config.trackerMax),
      challenges: this.paused ? challenges : challenges.slice(0, this.config.trackerMax),
      richPresenceFallback: this.richPresenceFallback(),
      here: this.reachList(achievements, earned, hardcore, imminent, byChallengeId),
      leaderboards: this.attempts.list(now).map((attempt): HudLeaderboard => {
        // Memoised in `src/history.ts`: this runs on every publish, but the
        // answer only changes when an attempt opens or closes.
        const stats =
          this.sessionHistory?.statsFor(
            attempt.id,
            this.leaderboards.get(attempt.id)?.lowerIsBetter ?? true,
          ) ?? NO_LEADERBOARD_STATS;

        return {
          id: attempt.id,
          title: attempt.title,
          description: attempt.description,
          format: attempt.format,
          anchorAt: attempt.running ? new Date(attempt.anchorAt).toISOString() : null,
          running: attempt.running,
          elapsedMs: attempt.elapsedMs,
          value: attempt.submitted
            ?? (attempt.value === null ? null : formatValue(attempt.format, attempt.value)),
          // A submitted figure and a RAM reading are both real; only the clock is
          // an approximation, and only it earns the "~" the panel draws.
          exact: attempt.submitted !== null || attempt.value !== null,
          attempts: stats.attempts,
          bestMs: stats.bestMs,
          medianMs: stats.medianMs,
          recent: stats.recent,
          bestAllMs: stats.bestAllMs,
          standing: this.standings.get(attempt.id) ?? null,
          newRecord: attempt.newRecord,
        };
      }),
      memory: { available: this.available, reason: this.reason },
    };
  }

  close(): void {
    this.reader.close();
  }
}
