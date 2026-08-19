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

import type { Config } from "./config.ts";
import { achievementPageUrl, mediaUrl } from "./ra-api.ts";
import {
  type MemoryReader,
  type Span,
  createMemoryReader,
  peekFrom,
  planSpans,
} from "./core-memory.ts";
import {
  type CompiledLeaderboard,
  AttemptTracker,
  compileLeaderboards,
  formatValue,
  leaderboardAddresses,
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
  type ConnectCredentials,
  fetchPatch,
  readCachedPatch,
  writeCachedPatch,
} from "./ra-connect.ts";
import type { LeaderboardEvent } from "./retroarch-log.ts";
import type {
  HudChallenge,
  HudGameAchievement,
  HudLeaderboard,
  HudTracker,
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
  memory: { available: boolean; reason: string | null };
};

const EMPTY: LiveReading = {
  richPresence: null,
  richPresenceAt: null,
  trackers: [],
  leaderboards: [],
  challenges: [],
  memory: { available: false, reason: "no game loaded" },
};

/**
 * How long a locally computed rich presence stays in the comparison window.
 *
 * RetroArch pings the server roughly every two minutes, so a server value can
 * legitimately be that old. Comparing it against only the *current* local string
 * would flag a mismatch every time the player moved rooms; comparing against
 * everything said in the last 2.5 minutes does not.
 */
const ORACLE_WINDOW_MS = 150_000;
/** Consecutive unexplained server values before local evaluation is distrusted. */
const ORACLE_STRIKES = 3;

export class LiveLayer {
  private readonly config: Config;
  private readonly reader: MemoryReader;
  private readonly attempts = new AttemptTracker();

  private gameId: number | null = null;
  private script: RichPresenceScript | null = null;
  private trackables: TrackableAchievement[] = [];
  private challengeables: ChallengeAchievement[] = [];
  private leaderboards = new Map<number, CompiledLeaderboard>();
  private spans: Span[] = [];

  private richPresence: string | null = null;
  private richPresenceAt: number | null = null;
  private readings: { id: number; current: number; target: number }[] = [];
  private primed: number[] = [];
  private available = false;
  private reason: string | null = "no game loaded";

  /** Recently emitted local strings, for the server cross-check below. */
  private history: { at: number; text: string }[] = [];
  private strikes = 0;
  private distrusted = false;

  /**
   * `reader` is injectable purely so the assembly can be tested against a
   * captured RAM snapshot: everything below depends on a live emulator
   * otherwise, and a subsystem that can only be exercised by launching a game
   * is a subsystem that stops being exercised.
   */
  constructor(config: Config, reader?: MemoryReader) {
    this.config = config;
    this.reader = reader ?? createMemoryReader(config.commandPort);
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
  ): Promise<void> {
    if (this.gameId === gameId) return;
    this.clear();
    this.gameId = gameId;

    let patch = await readCachedPatch(this.config.patchCacheDir, gameId);
    if (!patch) {
      if (!credentials) {
        this.reason = "no RetroAchievements credentials in retroarch.cfg";
        return;
      }
      try {
        patch = await fetchPatch(gameId, credentials, signal);
        await writeCachedPatch(this.config.patchCacheDir, gameId, patch);
      } catch (error) {
        this.reason = (error as Error).message;
        return;
      }
    }

    const addresses = new Map<number, number>();

    if (this.config.localRichPresence && patch.RichPresencePatch) {
      this.script = parseRichPresence(patch.RichPresencePatch);
      richPresenceAddresses(this.script).forEach((width, address) => {
        addresses.set(address, Math.max(addresses.get(address) ?? 0, width));
      });
    }

    if (this.config.trackers) {
      this.trackables = compileTrackers(patch.Achievements);
      trackerAddresses(this.trackables, addresses);
    }

    if (this.config.challenges) {
      this.challengeables = compileChallenges(patch.Achievements);
      challengeAddresses(this.challengeables, addresses);
    }

    if (this.config.leaderboards) {
      const compiled = compileLeaderboards(patch.Leaderboards);
      for (const entry of compiled) this.leaderboards.set(entry.id, entry);
      // Only RAM-backed leaderboards contribute addresses; the clock-driven ones
      // read nothing at all.
      leaderboardAddresses(compiled, addresses);
    }

    this.spans = planSpans(addresses);
    this.reason = this.spans.length === 0 ? "nothing to read for this game" : null;
  }

  clear(): void {
    this.gameId = null;
    this.script = null;
    this.trackables = [];
    this.challengeables = [];
    this.leaderboards.clear();
    this.spans = [];
    this.richPresence = null;
    this.richPresenceAt = null;
    this.readings = [];
    this.primed = [];
    this.available = false;
    this.reason = "no game loaded";
    this.history = [];
    this.strikes = 0;
    this.distrusted = false;
    this.attempts.clear();
  }

  /** Apply the leaderboard transitions RetroArch just logged. */
  applyLeaderboardEvents(events: LeaderboardEvent[], now = Date.now()): void {
    if (!this.config.leaderboards) return;
    for (const event of events) {
      if (event.kind === "started") {
        const compiled = this.leaderboards.get(event.leaderboardId);
        // An unknown id means the set moved under the cache; a title-only entry
        // would render a timer with no unit, so it is dropped instead.
        if (compiled) this.attempts.start(compiled, now);
        continue;
      }
      if (event.kind === "submitted") {
        // Replace our approximation with the figure RetroArch actually sent.
        this.attempts.submit(event.leaderboardId, event.formatted, now);
        continue;
      }
      this.attempts.stop(event.leaderboardId);
    }
  }

  setPaused(paused: boolean, now = Date.now()): void {
    this.attempts.setPaused(paused, now);
  }

  /** Read RAM and re-evaluate everything that depends on it. */
  async poll(now = Date.now()): Promise<void> {
    if (this.gameId === null || this.spans.length === 0) return;

    if (!(await this.reader.read(this.spans))) {
      this.available = false;
      this.reason = this.reader.unavailableReason();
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
        if (text !== null) this.history.push({ at: now, text });
        this.richPresenceAt = text === null ? null : now;
      }
      this.richPresence = text;
      this.history = this.history.filter((entry) => now - entry.at <= ORACLE_WINDOW_MS);
    }

    this.readings = this.trackables.length > 0 ? readTrackers(this.trackables, peek) : [];
    // Every compiled trigger is advanced, not just the ones on screen: the hit
    // counters and resets only stay in step if the machine sees every sample.
    this.primed = this.challengeables.length > 0 ? readChallenges(this.challengeables, peek) : [];
    if (this.attempts.size > 0) this.attempts.refreshValues(this.leaderboards, peek);
  }

  /**
   * Cross-check against the server's copy of rich presence.
   *
   * RA is a free oracle here: it publishes the string RetroArch computed with the
   * real rcheevos, a couple of minutes late. If nothing we produced in that
   * window matches it, our address space or our evaluator is wrong for this
   * console -- and the honest response is to stop trusting the local value
   * rather than to keep showing a confident, wrong string.
   */
  noteServerRichPresence(text: string | null | undefined, now = Date.now()): void {
    if (!this.script || this.distrusted || !text) return;
    if (this.history.length === 0) return;

    const seen = this.history.some((entry) => entry.text === text);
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
    console.log(
      `${new Date(now).toISOString()} local rich presence disagreed with the ` +
        `server ${ORACLE_STRIKES} times; falling back to the server's value`,
    );
  }

  /**
   * Assemble the panel-facing view.
   *
   * Takes the current achievement list so an achievement already earned in the
   * mode being played never shows a tracker -- RetroArch stops tracking those
   * too, and a "5/5" that never disappears reads like a bug.
   */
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

    // Closest to done first: that is the one worth acting on before you leave
    // the room, which is the whole reason the counter is on screen.
    trackers.sort((a, b) => b.pct - a.pct || a.title.localeCompare(b.title));

    const byChallengeId = new Map(this.challengeables.map((entry) => [entry.id, entry]));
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

    return {
      richPresence: this.distrusted ? null : this.richPresence,
      richPresenceAt: this.distrusted ? null : this.richPresenceAt,
      trackers: trackers.slice(0, this.config.trackerMax),
      challenges: challenges.slice(0, this.config.trackerMax),
      leaderboards: this.attempts.list(now).map((attempt): HudLeaderboard => ({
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
      })),
      memory: { available: this.available, reason: this.reason },
    };
  }

  close(): void {
    this.reader.close();
  }
}
