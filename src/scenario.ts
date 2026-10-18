import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NO_MISSABLES } from "./missables.ts";
import { nextStep, stepInputOf } from "./next-step.ts";
import { SCHEMA_VERSION, writeLiveState, writeSlowState, type HudGameAchievement, type HudState } from "./state.ts";

/**
 * Panel scenarios: a whole state built from a made-up game, then one situation
 * laid over it (`src/fixtures/scenarios/*.json`), for `pnpm scenario`.
 *
 * Nothing here comes from a real account or a real set: the repository stays
 * publishable, and a scenario reads the same on every machine. The base is
 * typed `HudState`, so a change to the contract fails to compile here until the
 * harness knows about it -- the same net as `src/contract.test.ts`.
 */

export const SCENARIO_GAME_ID = 900;

const SCENARIOS = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "scenarios");

/** The panel's saved choices, as `Prefs.qml` defaults them. */
export const DEFAULT_PREFS = {
  filter: "missing",
  typeFilter: "",
  hereOnly: false,
  setFilter: "",
  sortKey: "order",
  pinned: [] as string[],
  ascending: true,
  dashboardTab: "game",
};

export type Prefs = typeof DEFAULT_PREFS;

export type Scenario = {
  description: string;
  /** Top-level fields of `HudState` replaced wholesale. */
  state?: Partial<HudState>;
  /** Fields changed on rows of the base list, by achievement id. */
  achievementPatch?: Record<string, Partial<HudGameAchievement>>;
  /** Rows appended after the base list (a subset's, for instance). */
  extraAchievements?: HudGameAchievement[];
  /** Saved panel choices that differ from the defaults. */
  prefs?: Partial<Prefs>;
  /** How long ago the sitting began, in minutes (the base says 45). */
  sessionMinutes?: number;
};

const MINUTE = 60_000;

function row(
  id: number,
  displayOrder: number,
  title: string,
  description: string,
  extra: Partial<HudGameAchievement> = {},
): HudGameAchievement {
  return {
    id,
    title,
    description,
    points: 5,
    trueRatio: 6,
    type: "",
    badgeUrl: null,
    url: `https://retroachievements.org/achievement/${id}`,
    unlocked: false,
    unlockedAt: null,
    hardcore: false,
    rarityPct: 40,
    rarityHardcorePct: 25,
    displayOrder,
    places: [],
    set: null,
    ...extra,
  };
}

/** The made-up set: three places, a few of each type, some earned. */
function baseAchievements(): HudGameAchievement[] {
  const earned = (at: string) => ({ unlocked: true, hardcore: true, unlockedAt: at });
  return [
    row(9001, 1, "First Steps", "Leave the starting room.", { type: "progression", rarityPct: 96.4, rarityHardcorePct: 81.2, ...earned("2026-10-01 20:10:00") }),
    row(9002, 2, "Cellar Cleared", "Open all six chests in the cellar.", { places: ["In the Cellar"], rarityPct: 41.3, rarityHardcorePct: 22.7, ...earned("2026-10-01 20:40:00") }),
    row(9003, 3, "Sealed Door", "Open the sealed door without a key.", { places: ["In the Cellar"], type: "missable", points: 10, rarityPct: 12.5, rarityHardcorePct: 6.4 }),
    row(9004, 4, "Vault Plunderer", "Take every coin from the cellar vault.", { places: ["In the Cellar"], points: 10, rarityPct: 18.9, rarityHardcorePct: 9.8 }),
    row(9005, 5, "Up the Stairs", "Reach the top of the tower.", { type: "progression", places: ["In the Tower"], rarityPct: 74.1, rarityHardcorePct: 55.6, ...earned("2026-10-08 21:05:00") }),
    row(9006, 6, "Bell Ringer", "Ring the tower bell three times.", { places: ["In the Tower"], rarityPct: 30.2, rarityHardcorePct: 15.1 }),
    row(9007, 7, "No Fall Damage", "Climb the tower without falling once.", { places: ["In the Tower"], type: "missable", points: 25, rarityPct: 4.2, rarityHardcorePct: 2.1 }),
    row(9008, 8, "Crypt Keeper", "Light every torch in the crypt.", { places: ["In the Crypt"], points: 10, rarityPct: 22.4, rarityHardcorePct: 11.9, ...earned("2026-10-18 10:20:00") }),
    row(9009, 9, "Silent Steps", "Cross the crypt without waking a guard.", { places: ["In the Crypt"], type: "missable", points: 10, rarityPct: 8.3, rarityHardcorePct: 4.4 }),
    row(9010, 10, "Sigil Collector", "Collect all six sigils.", { points: 10, rarityPct: 15.6, rarityHardcorePct: 8.2 }),
    row(9011, 11, "Speed Demon", "Finish the game in under an hour.", { points: 25, rarityPct: 1.9, rarityHardcorePct: 1.1 }),
    row(9012, 12, "The End", "Defeat the vault guardian.", { type: "win_condition", points: 25, rarityPct: 33.3, rarityHardcorePct: 19.7 }),
  ];
}

/** The whole state the scenarios start from: Vault Quest, 45 minutes into a sitting. */
export function baseState(now: number): HudState {
  const achievements = baseAchievements();
  const unlocked = achievements.filter((a) => a.unlocked);
  const points = (rows: HudGameAchievement[]) => rows.reduce((sum, a) => sum + a.points, 0);
  const startedAt = new Date(now - 45 * MINUTE).toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    updatedAt: new Date(now).toISOString(),
    retroarchRunning: true,
    contentLoaded: true,
    detection: "command-interface",
    session: {
      system: "super_nes",
      game: "Vault Quest (World)",
      startedAt,
      stats: { unlocks: 1, points: 10, elapsedMs: 45 * MINUTE },
    },
    syncing: false,
    suppressed: null,
    stale: false,
    hardcore: true,
    hardcoreSource: "log",
    profile: {
      user: "player",
      totalPoints: 1234,
      rank: 52310,
      rankTotal: 169075,
      topPct: 30.94,
      avatarUrl: null,
      url: "https://retroachievements.org/user/player",
    },
    game: {
      id: SCENARIO_GAME_ID,
      title: "Vault Quest",
      console: "SNES/Super Famicom",
      boxArtUrl: null,
      iconUrl: null,
      richPresence: "In the Cellar · 3 ❤️ · 2 keys",
      richPresenceAt: new Date(now - MINUTE).toISOString(),
      richPresenceSource: "local",
      url: `https://retroachievements.org/game/${SCENARIO_GAME_ID}`,
    },
    progress: {
      earned: unlocked.length,
      total: achievements.length,
      points: points(unlocked),
      possiblePoints: points(achievements),
      earnedHardcore: unlocked.length,
      pointsHardcore: points(unlocked),
    },
    recent: unlocked
      .toSorted((a, b) => (b.unlockedAt ?? "").localeCompare(a.unlockedAt ?? ""))
      .map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        points: a.points,
        badgeUrl: a.badgeUrl,
        unlockedAt: a.unlockedAt,
        hardcore: a.hardcore,
      })),
    achievements,
    consoles: [
      { id: 3, name: "SNES", fullName: "SNES/Super Famicom", iconUrl: null, unfinished: 2, beaten: 1, mastered: 0, total: 3 },
      { id: 5, name: "GBA", fullName: "Game Boy Advance", iconUrl: null, unfinished: 1, beaten: 0, mastered: 1, total: 2 },
    ],
    trackers: [
      {
        id: 9004, title: "Vault Plunderer", description: "Take every coin from the cellar vault.",
        badgeUrl: null, url: "https://retroachievements.org/achievement/9004", type: "",
        current: 4, target: 6, pct: 67,
      },
    ],
    leaderboards: [],
    challenges: [],
    here: null,
    missables: NO_MISSABLES,
    memory: { available: true, reason: null },
    paused: false,
    richPresenceFallback: null,
    logTap: true,
    latestCapture: null,
    recap: null,
    onThisGame: {
      evenings: 3,
      pastMs: 5 * 60 * MINUTE,
      rank: 812,
      players: 2140,
      share: { atLeast: 4, pct: 38.5 },
      remainingSeconds: 6 * 3600,
      byEvening: [
        { day: "2026-10-18", sessions: 1, ms: 45 * MINUTE, unlocks: 1, points: 10 },
        { day: "2026-10-08", sessions: 2, ms: 2 * 60 * MINUTE, unlocks: 1, points: 5 },
        { day: "2026-10-01", sessions: 1, ms: 3 * 60 * MINUTE, unlocks: 2, points: 10 },
      ],
      lastTime: { presence: "In the Tower · 2 ❤️ · 1 key", endedAt: new Date(now - 3 * 24 * 60 * MINUTE).toISOString() },
    },
    boards: [
      { id: 7101, title: "Cellar Speedrun", description: "Clear the cellar without stopping.", best: "0:41.20", rank: 37, top: "0:29.85", topUser: "ace" },
      { id: 7102, title: "Tower Climb", description: "Reach the bell as fast as you can.", best: null, rank: null, top: "1:02.10", topUser: "climber" },
    ],
    subsets: [],
    weekly: null,
    award: null,
    overview: {
      week: {
        ms: 2 * 60 * MINUTE + 45 * MINUTE, evenings: 2, unlocks: 2, points: 15,
        games: [{ title: "Vault Quest", ms: 2 * 60 * MINUTE + 45 * MINUTE, unlocks: 2, points: 15 }],
      },
      month: {
        ms: 9 * 60 * MINUTE, evenings: 6, unlocks: 7, points: 60,
        games: [
          { title: "Vault Quest", ms: 6 * 60 * MINUTE, unlocks: 4, points: 35 },
          { title: "Sky Garden", ms: 2 * 60 * MINUTE, unlocks: 3, points: 25 },
          { title: "Tower Climber (USA)", ms: 60 * MINUTE, unlocks: 0, points: 0 },
        ],
      },
    },
    requests: {
      total: 83,
      byEndpoint: [
        { name: "API_GetUserSummary", count: 60 },
        { name: "API_GetUserProgress", count: 18 },
        { name: "API_GetGameInfoAndUserProgress", count: 4 },
        { name: "connect:patch", count: 1 },
      ],
      throttled: 0,
      at: new Date(now - 2 * MINUTE).toISOString(),
    },
    suggestions: { shown: 12, hits: 9, medianMs: 2 * MINUTE + 20_000 },
    next: null,
  };
}

/**
 * Lay a scenario over the base. Times that only make sense relative to now are
 * set here rather than written in the files: a recap is held for ten minutes
 * from now, and a running leaderboard started `elapsedMs` ago.
 */
export function applyScenario(base: HudState, scenario: Scenario, now: number): HudState {
  let achievements = base.achievements.map((a) => ({ ...a, ...(scenario.achievementPatch?.[String(a.id)] ?? {}) }));
  if (scenario.extraAchievements) achievements = [...achievements, ...scenario.extraAchievements];
  // The core set's progress follows the patched list, unless the scenario sets it.
  const core = achievements.filter((a) => a.set === null);
  const earned = core.filter((a) => a.unlocked);
  const points = (rows: HudGameAchievement[]) => rows.reduce((sum, a) => sum + a.points, 0);
  const progress = {
    earned: earned.length,
    total: core.length,
    points: points(earned),
    possiblePoints: points(core),
    earnedHardcore: earned.filter((a) => a.hardcore).length,
    pointsHardcore: points(earned.filter((a) => a.hardcore)),
  };
  const state: HudState = { ...base, achievements, progress, ...(scenario.state ?? {}) };
  if (state.recap) state.recap = { ...state.recap, until: new Date(now + 10 * MINUTE).toISOString() };
  if (scenario.sessionMinutes !== undefined && state.session) {
    const elapsedMs = scenario.sessionMinutes * MINUTE;
    state.session = {
      ...state.session,
      startedAt: new Date(now - elapsedMs).toISOString(),
      stats: { ...state.session.stats, elapsedMs },
    };
  }
  state.leaderboards = state.leaderboards.map((b) =>
    b.running ? { ...b, anchorAt: new Date(now - b.elapsedMs).toISOString() } : b,
  );
  // "À faire maintenant" as the daemon decides it, from the scenario's own
  // radar rows and pins: a picture of the real choice, past its three seconds.
  const gameId = state.game?.id;
  const prefix = `${gameId}:`;
  const pins = scenarioPrefs(scenario).pinned.filter((key) => key.startsWith(prefix)).map((key) => Number(key.slice(prefix.length)));
  state.next = nextStep(stepInputOf(state, pins));
  return { ...state, schemaVersion: SCHEMA_VERSION, updatedAt: new Date(now).toISOString() };
}

/** The saved choices a scenario runs with. */
export function scenarioPrefs(scenario: Scenario): Prefs {
  return { ...DEFAULT_PREFS, ...(scenario.prefs ?? {}) };
}

/** The scenarios on disk, by name, sorted. */
export async function scenarioNames(): Promise<string[]> {
  return (await readdir(SCENARIOS))
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.replace(/\.json$/, ""))
    .sort();
}

/** One scenario, or null when there is none of that name. */
export async function readScenario(name: string): Promise<Scenario | null> {
  try {
    return JSON.parse(await readFile(join(SCENARIOS, `${name}.json`), "utf8")) as Scenario;
  } catch {
    return null;
  }
}

/**
 * A scenario's files, dated at `now`, in a panel's state directory: both
 * state files and the saved choices. `pnpm scenario` and `pnpm visual` both
 * write through here.
 */
export async function writeScenario(stateDir: string, scenario: Scenario, now: number): Promise<void> {
  const state = applyScenario(baseState(now), scenario, now);
  await mkdir(stateDir, { recursive: true });
  await writeSlowState(join(stateDir, "state.json"), state);
  await writeLiveState(join(stateDir, "live.json"), state);
  await writeFile(join(stateDir, "panel-prefs.json"), `${JSON.stringify(scenarioPrefs(scenario), null, 4)}\n`);
}
