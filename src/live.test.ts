import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { Config } from "./config.ts";
import type { MemoryReader, Snapshot, Span } from "./core-memory.ts";
import { LiveLayer } from "./live.ts";
import type { HudGameAchievement } from "./state.ts";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

const memory = JSON.parse(readFileSync(join(fixtures, "synthetic-memory.json"), "utf8")) as {
  spans: { base: number; data: string }[];
  expectedRichPresence: string;
};
const achievements = JSON.parse(
  readFileSync(join(fixtures, "synthetic-achievements.json"), "utf8"),
);
const richPresenceScript = readFileSync(
  join(fixtures, "synthetic-richpresence.txt"),
  "utf8",
);

/**
 * A reader backed by the captured WRAM instead of a socket.
 *
 * The snapshot covers `0x0000-0x03ff`, while one achievement reads `0x9000`. That
 * gap is deliberate: it exercises the partial-read path, where a span RetroArch
 * will not answer stays out of the snapshot, `peek` throws for it, and only the
 * items that needed it drop out.
 *
 * `poke` writes one byte, for tests that need the player to move.
 */
function fixtureReader(): MemoryReader & { poke(address: number, value: number): void } {
  const buffers = memory.spans.map((span) => ({
    base: span.base,
    bytes: Buffer.from(span.data, "hex"),
  }));
  let snapshot: Snapshot = { spans: [], current: new Map(), previous: new Map() };
  let reason: string | null = "not read yet";

  return {
    async read(spans: Span[]): Promise<boolean> {
      const current = new Map<number, Buffer>();
      const answered: Span[] = [];
      const missing: string[] = [];

      for (const span of spans) {
        const source = buffers.find(
          (b) => span.base >= b.base && span.base + span.length <= b.base + b.bytes.length,
        );
        if (!source) {
          missing.push(`0x${span.base.toString(16)}`);
          continue;
        }
        const offset = span.base - source.base;
        current.set(span.base, source.bytes.subarray(offset, offset + span.length));
        answered.push(span);
      }

      if (answered.length === 0) {
        reason = `no reply for ${missing.join(", ")}`;
        return false;
      }
      snapshot = { spans: answered, current, previous: snapshot.current };
      reason = missing.length > 0 ? `unreadable: ${missing.join(", ")}` : null;
      return true;
    },
    // The fixture's memory is a fixed dump, so an extra round can only ask for
    // spans it already covers; answering them the same way keeps the fake
    // faithful without teaching it about pointers.
    async readMore(spans: Span[]): Promise<boolean> {
      const current = new Map(snapshot.current);
      const answered: Span[] = [];
      for (const span of spans) {
        const source = buffers.find(
          (b) => span.base >= b.base && span.base + span.length <= b.base + b.bytes.length,
        );
        if (!source) continue;
        current.set(span.base, source.bytes.subarray(
          span.base - source.base,
          span.base - source.base + span.length,
        ));
        answered.push(span);
      }
      if (answered.length === 0) return false;
      snapshot = {
        spans: [...snapshot.spans, ...answered],
        current,
        previous: snapshot.previous,
      };
      return true;
    },

    snapshot: () => snapshot,
    unavailableReason: () => reason,
    close: () => {},
    poke(address: number, value: number): void {
      const source = buffers.find((b) => address >= b.base && address < b.base + b.bytes.length);
      if (!source) throw new Error(`0x${address.toString(16)} is outside the fixture`);
      source.bytes[address - source.base] = value;
    },
  };
}

async function configWithCachedPatch(overrides: Partial<Config> = {}): Promise<Config> {
  const cacheDir = await mkdtemp(join(tmpdir(), "ra-hud-test-"));
  await writeFile(
    join(cacheDir, "355.json"),
    JSON.stringify({
      ID: 355,
      Title: "Vault Quest",
      RichPresencePatch: richPresenceScript,
      Achievements: achievements,
      Leaderboards: [
        {
          ID: 65174,
          Title: "Boss Rush Speedrun",
          Description: "Clear every boss without stopping.",
          Format: "TIME",
          Mem: "STA:0xH0010=1::CAN:0=1::SUB:0xH0010=2::VAL:M:0=0",
        },
      ],
    }),
    "utf8",
  );

  return {
    username: "player",
    apiKey: "x".repeat(16),
    pollIntervalMs: 60_000,
    sentinelIntervalMs: 15_000,
    logTail: true,
    recentCount: 5,
    statePath: join(cacheDir, "state.json"),
    livePath: join(cacheDir, "live.json"),
    commandPort: 55355,
    richPresenceFreshnessMs: 300_000,
    retroarchConfigPaths: [],
    memoryIntervalMs: 250,
    localRichPresence: true,
    trackers: true,
    challenges: true,
    leaderboards: true,
    trackerMax: 3,
    patchCacheDir: cacheDir,
    mediaCache: false,
    mediaCacheDir: join(cacheDir, "media"),
    proximity: false,
    proximityMaxUnmet: 1,
    here: true,
    hereMax: 5,
    memoryBudgetBytes: 16 * 1024,
    memoryConcurrency: 8,
    liveStatsMs: 0,
    history: false,
    historyPath: join(cacheDir, "history.db"),
    procDir: "/proc",
    ...overrides,
  };
}

/** The set as the panel holds it: nothing earned, so nothing is filtered out. */
const noneEarned: HudGameAchievement[] = [];

test("assembles rich presence and trackers from a cached patch and a RAM snapshot", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();

  const reading = live.reading(noneEarned, true);

  assert.equal(reading.memory.available, true);
  // Two addresses sit outside the captured region; the layer says so and keeps
  // working rather than going dark.
  assert.match(reading.memory.reason ?? "", /^unreadable: /);
  assert.equal(reading.richPresence, memory.expectedRichPresence);

  // Where you are standing first, then closest to done, capped at three.
  //
  // The three room counters gate on 0xH0101 -- four trackers, two distinct
  // values -- which is what marks that byte as the set's room selector, so they
  // outrank the whole-run "Sigil Collector" even at 0/6. That is the point: a
  // counter you can still act on beats a global one you cannot.
  assert.deepEqual(
    reading.trackers.map((tracker) => `${tracker.current}/${tracker.target} ${tracker.title}`),
    ["3/4 Vault Plunderer", "1/2 Sealed Door", "0/6 Empty Cellar"],
  );
  assert.equal(reading.trackers[0]?.pct, 75);
  assert.equal(reading.trackers[0]?.url, "https://retroachievements.org/achievement/9001");
  assert.ok(reading.trackers[0]?.badgeUrl?.endsWith(".png"));
});

/**
 * The regression that made the panel feel broken: `richPresenceAt` is part of
 * the state fingerprint, so stamping it with "now" on every poll rewrote
 * `state.json` four times a second and rebuilt the achievement ListView just as
 * often. The timestamp must move only when the string does.
 */
test("re-polling unchanged RAM does not move the rich-presence timestamp", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);

  await live.poll(1_000);
  const first = live.reading(noneEarned, true);
  assert.equal(first.richPresenceAt, 1_000);

  await live.poll(1_250);
  await live.poll(1_500);
  const later = live.reading(noneEarned, true);

  assert.equal(later.richPresence, first.richPresence);
  assert.equal(later.richPresenceAt, 1_000, "the string did not change, so neither does its time");
});

test("the timestamp does move when the string changes", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll(1_000);
  assert.equal(live.reading(noneEarned, true).richPresenceAt, 1_000);

  // Demoting by the server oracle is the one other way the value can change.
  for (let i = 0; i < 3; i += 1) live.noteServerRichPresence(`Somewhere else ${i}`);
  assert.equal(live.reading(noneEarned, true).richPresenceAt, null);
});

test("an achievement already earned in the mode being played shows no tracker", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();

  const earnedInHardcore: HudGameAchievement[] = [
    { id: 9001, unlocked: true, hardcore: true } as HudGameAchievement,
  ];
  assert.deepEqual(
    live.reading(earnedInHardcore, true).trackers.map((t) => t.title),
    ["Sealed Door", "Empty Cellar", "Sigil Collector"],
  );

  // The same unlock in softcore does not count while playing hardcore.
  const earnedInSoftcore: HudGameAchievement[] = [
    { id: 9001, unlocked: true, hardcore: false } as HudGameAchievement,
  ];
  assert.deepEqual(
    live.reading(earnedInSoftcore, true).trackers.map((t) => t.title),
    ["Vault Plunderer", "Sealed Door", "Empty Cellar"],
  );
});

test("the tracker list respects its cap", async () => {
  const live = new LiveLayer(await configWithCachedPatch({ trackerMax: 1 }), fixtureReader());
  await live.setGame(355, null);
  await live.poll();
  assert.equal(live.reading(noneEarned, true).trackers.length, 1);
});

test("each feature can be turned off on its own", async () => {
  const live = new LiveLayer(
    await configWithCachedPatch({ trackers: false, localRichPresence: false }),
    fixtureReader(),
  );
  await live.setGame(355, null);
  await live.poll();

  const reading = live.reading(noneEarned, true);
  assert.deepEqual(reading.trackers, []);
  assert.equal(reading.richPresence, null, "the server's value is kept instead");
});

test("a leaderboard attempt runs from the log event and stops on submit", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();

  live.applyLeaderboardEvents(
    [{ kind: "started", leaderboardId: 65174, title: "Boss Rush Speedrun" }],
    1_000,
  );
  const running = live.reading(noneEarned, true).leaderboards;
  assert.equal(running.length, 1);
  assert.equal(running[0]?.title, "Boss Rush Speedrun");
  assert.equal(running[0]?.running, true);
  assert.equal(running[0]?.exact, false, "a frame counter is a wall clock, and says so");
  assert.equal(running[0]?.anchorAt, new Date(1_000).toISOString());

  // On submit the approximation is replaced by RetroArch's own figure, and the
  // row lingers a few seconds so the player can read their result.
  live.applyLeaderboardEvents(
    [{
      kind: "submitted",
      leaderboardId: 65174,
      title: "Boss Rush Speedrun",
      formatted: "1:02.35",
      raw: 3741,
    }],
    5_000,
  );
  const finished = live.reading(noneEarned, true, 5_100).leaderboards[0]!;
  assert.equal(finished.value, "1:02.35");
  assert.equal(finished.exact, true, "the submitted figure is not an approximation");
  assert.equal(finished.running, false);

  // ...and then it goes away on its own.
  assert.deepEqual(live.reading(noneEarned, true, 20_000).leaderboards, []);
});

test("a cancelled attempt disappears immediately, with no result shown", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  live.applyLeaderboardEvents(
    [{ kind: "started", leaderboardId: 65174, title: "Boss Rush Speedrun" }],
    1_000,
  );
  live.applyLeaderboardEvents(
    [{ kind: "canceled", leaderboardId: 65174, title: "Boss Rush Speedrun" }],
    2_000,
  );
  assert.deepEqual(live.reading(noneEarned, true, 2_100).leaderboards, []);
});

test("pausing freezes the published clock", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  live.applyLeaderboardEvents(
    [{ kind: "started", leaderboardId: 65174, title: "Boss Rush Speedrun" }],
    1_000,
  );

  live.setPaused(true, 4_000);
  const paused = live.reading(noneEarned, true).leaderboards[0]!;
  assert.equal(paused.running, false);
  assert.equal(paused.anchorAt, null, "a frozen clock publishes a value, not an anchor");
  assert.equal(paused.elapsedMs, 3_000);
});

test("no credentials and no cache leaves the layer inert with a stated reason", async () => {
  const config = await configWithCachedPatch();
  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(999_999, null);

  const reading = live.reading(noneEarned, true);
  assert.equal(reading.memory.available, false);
  assert.match(reading.memory.reason ?? "", /credentials/);
  assert.deepEqual(reading.trackers, []);
  assert.equal(reading.richPresence, null);
});

/**
 * The safety net for an untested console: RA publishes the string real rcheevos
 * computed, so persistent disagreement means our address space is wrong and the
 * local value must stop being shown.
 */
test("repeated disagreement with the server demotes local rich presence", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();
  assert.equal(live.reading(noneEarned, true).richPresence, memory.expectedRichPresence);

  // Three server values running, none of which we ever produced.
  for (let i = 0; i < 3; i += 1) live.noteServerRichPresence(`Somewhere else ${i}`);
  assert.equal(live.reading(noneEarned, true).richPresence, null);
});

test("a server value we did produce recently clears the strike count", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();

  live.noteServerRichPresence("Somewhere else 1");
  live.noteServerRichPresence("Somewhere else 2");
  live.noteServerRichPresence(memory.expectedRichPresence);
  live.noteServerRichPresence("Somewhere else 3");

  assert.equal(live.reading(noneEarned, true).richPresence, memory.expectedRichPresence);
});

/**
 * The summary is polled faster than RetroArch pings, so one lagging server value
 * is read several times. That is one disagreement, not several.
 */
test("the same server value read again is not a new strike", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();

  for (let i = 0; i < 5; i += 1) live.noteServerRichPresence("The room before the reset");
  assert.equal(live.reading(noneEarned, true).richPresence, memory.expectedRichPresence);
});

/**
 * The case observed on 2026-08-20: resetting to retry a boss, three times. Each
 * time the local string changes at once, after a stretch longer than the old
 * window, while the server still shows the one it just replaced. A string's age
 * runs from when it was replaced, so each of those is still a valid answer.
 */
test("a long-lived string still vouches for the evaluator once replaced", async () => {
  const reader = fixtureReader();
  const live = new LiveLayer(await configWithCachedPatch(), reader);
  await live.setGame(355, null);

  let now = 0;
  await live.poll(now);
  // Sunken library, entrance hall, then the overworld fallback.
  for (const area of [0x07, 0x00, 0x20]) {
    const previous = live.reading(noneEarned, true).richPresence;
    now += 200_000;
    await live.poll(now);
    reader.poke(0x0101, area);
    now += 1_000;
    await live.poll(now);
    assert.notEqual(live.reading(noneEarned, true).richPresence, previous);

    live.noteServerRichPresence(previous, now + 10_000);
  }

  assert.notEqual(live.reading(noneEarned, true).richPresence, null);
});

/**
 * The failure the oracle exists for -- a wrong address space -- often looks like
 * one string that never changes. It must stay judgeable however long it lasts.
 */
test("a string that never changes is still checked against the server", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll(0);
  await live.poll(600_000);

  for (let i = 0; i < 3; i += 1) live.noteServerRichPresence(`Somewhere else ${i}`, 600_000);
  assert.equal(live.reading(noneEarned, true).richPresence, null);
});

test("clearing forgets the game entirely", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();
  live.clear();

  const reading = live.reading(noneEarned, true);
  assert.deepEqual(reading.trackers, []);
  assert.deepEqual(reading.leaderboards, []);
  assert.equal(reading.richPresence, null);
  assert.equal(reading.memory.reason, "no game loaded");
});

// ---------------------------------------------------------------------------
// The two features wired through the assembly, rather than in isolation
// ---------------------------------------------------------------------------

/**
 * A minimal patch of our own, so the radar has something unambiguous to find.
 *
 * The shared fixture set is built around measured achievements; what is being
 * checked here is the seam -- that a compiled trigger reaches the panel, and
 * that a leaderboard event reaches the session log and comes back as stats on
 * the same row the panel already draws.
 */
async function configWithRadarPatch(overrides: Partial<Config> = {}): Promise<Config> {
  const base = await configWithCachedPatch(overrides);
  await writeFile(
    join(base.patchCacheDir, "900.json"),
    JSON.stringify({
      ID: 900,
      Title: "Radar Quest",
      Achievements: [
        {
          ID: 7001,
          Title: "Cellar Cleared",
          Description: "Open all six chests in the cellar.",
          // In the right room (0x0101 = 3), six chests still to open.
          MemAddr: "0xH0101=3_0xH0231=6",
          Points: 10,
          BadgeName: "700001",
          Flags: 3,
          Type: "missable",
        },
        {
          ID: 7002,
          Title: "Elsewhere Entirely",
          Description: "Two rooms away and two conditions short.",
          MemAddr: "0xH0101=9_0xH0231=6",
          Points: 10,
          Flags: 3,
        },
      ],
      Leaderboards: [
        {
          ID: 65174,
          Title: "Cellar Speedrun",
          Description: "Clear the cellar without stopping.",
          Format: "TIME",
          Mem: "STA:0xH0010=1::CAN:0=1::SUB:0xH0010=2::VAL:M:0=0",
        },
      ],
    }),
    "utf8",
  );

  // The set author's names for those two addresses. Without them the radar
  // refuses to draw the row at all -- an unexplainable condition is not a hint
  // -- so this is not decoration, it is what makes the feature exist.
  await mkdir(join(base.patchCacheDir, "notes"), { recursive: true });
  await writeFile(
    join(base.patchCacheDir, "notes", "900.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      notes: [
        { address: 0x0101, note: "[8-bit] Current room" },
        { address: 0x0231, note: "[8-bit] Cellar chests opened\r\n0x00=none" },
      ],
    }),
    "utf8",
  );
  return base;
}

test("the radar's find reaches the panel, and does not carry the rest of the game with it", async () => {
  const config = await configWithRadarPatch({
    proximity: true,
    proximityMaxUnmet: 1,
    // The engagement filter is satisfied by the run of un-paused polls below;
    // one poll is enough here because nothing in this patch pauses.
    memoryIntervalMs: 2000,
  });
  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(900, null);
  await live.poll();

  const reach = live.reading(noneEarned, true).here?.achievements ?? [];
  assert.deepEqual(reach.map((entry) => entry.id), [7001]);
  // Two achievements are too few for a place selector, so this one is bound to
  // no place: exactly the row the merge must not lose.
  assert.equal(reach[0]?.local, false);
  // The set author's own words for that address, from RA's code notes -- and
  // the size marker stripped, because the condition already knows its width.
  assert.deepEqual(reach[0]?.imminent, ["Cellar chests opened = 6"]);
  // The title and badge come from the same compiled entry the challenge
  // indicators use, so the radar path must not lose them.
  assert.equal(reach[0]?.title, "Cellar Cleared");
  assert.equal(reach[0]?.type, "missable");
  assert.equal(reach[0]?.points, 0, "no achievement list was given to price it");
});

test("an achievement already earned is not something to be close to", async () => {
  const config = await configWithRadarPatch({ proximity: true });
  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(900, null);
  await live.poll();

  const earned: HudGameAchievement[] = [
    {
      id: 7001, title: "Cellar Cleared", description: "", points: 10, trueRatio: 0,
      type: "missable", badgeUrl: null, url: "", unlocked: true, unlockedAt: "…",
      hardcore: true, rarityPct: null, rarityHardcorePct: null, displayOrder: 0, places: [], set: null,
    },
  ];
  assert.equal(live.reading(earned, true).here, null);
});

test("the radar off adds nothing to the block", async () => {
  const config = await configWithRadarPatch();
  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(900, null);
  await live.poll();

  assert.equal(live.reading(noneEarned, true).here, null);
});

test("leaderboard attempts are logged and come back as stats on the row", async () => {
  const { History } = await import("./history.ts");
  const history = History.open(":memory:");
  history.startSession(
    { gameId: 900, system: "super_nes", game: "Radar Quest", hardcore: true },
    0,
  );

  const live = new LiveLayer(await configWithRadarPatch(), fixtureReader(), history);
  await live.setGame(900, null);

  // A cancelled run, then a submitted one -- the shape of every boss attempt.
  live.applyLeaderboardEvents(
    [{ kind: "started", leaderboardId: 65174, title: null }],
    1000,
  );
  live.applyLeaderboardEvents(
    [{ kind: "canceled", leaderboardId: 65174, title: null }],
    9000,
  );
  live.applyLeaderboardEvents(
    [{ kind: "started", leaderboardId: 65174, title: null }],
    10_000,
  );
  live.applyLeaderboardEvents(
    [{
      kind: "submitted", leaderboardId: 65174, title: null,
      formatted: "0:16.10", raw: 966,
    }],
    26_100,
  );

  const [row] = live.reading(noneEarned, true, 26_200).leaderboards;
  assert.equal(row?.attempts, 2, "the abandoned run counts as a try");
  // TIME is frames at 60 Hz, so 966 frames is 16.10 s -- the same scale the
  // panel's clock renders.
  assert.equal(row?.bestMs, 16_100);
  assert.equal(row?.medianMs, null, "one result is not a distribution");
  assert.deepEqual(row?.recent, [966]);
  history.close();
});

test("a row the radar cannot explain is dropped, not printed raw", async () => {
  // The feature was rejected twice on exactly this: `0xH0231=6` first, then
  // `total = 56`. A radar that only shows what it can name is smaller and worth
  // reading; one that shows everything reads as broken.
  const config = await configWithRadarPatch({ proximity: true });
  // A patch whose one nearby achievement reads an address with no code note.
  await writeFile(
    join(config.patchCacheDir, "901.json"),
    JSON.stringify({
      ID: 901,
      Title: "Unmapped Quest",
      Achievements: [
        {
          ID: 7003, Title: "Nameless", Description: "", Flags: 3,
          MemAddr: "0xH0101=3_0xH0232=6",
        },
      ],
      Leaderboards: [],
    }),
    "utf8",
  );

  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(901, null);
  await live.poll();

  assert.equal(live.reading(noneEarned, true).here, null);
});

/**
 * The merge's whole point, and its trap. A busy room fills the block on its
 * own; an achievement bound to no place that the radar puts one condition away
 * must keep a row anyway, or merging the two blocks would make it vanish. And a
 * local row the radar also finds is annotated, not drawn twice.
 */
test("a full room still leaves the radar's find from elsewhere a row", async () => {
  const config = await configWithRadarPatch({ proximity: true, hereMax: 3, memoryIntervalMs: 2000 });
  const inVault = (id: number, title: string, extra: string, type: string | null = null) => ({
    ID: id, Title: title, Description: "", Flags: 3, Points: 5, Type: type,
    MemAddr: `0xH0101=3_${extra}`,
  });
  await writeFile(
    join(config.patchCacheDir, "902.json"),
    JSON.stringify({
      ID: 902,
      Title: "Place Quest",
      Achievements: [
        // Room 3 is where the fixture stands. Only 7101 is a condition away in
        // words the code notes can name; the others read unnamed addresses.
        inVault(7101, "Vault Chests", "0xH0231=6", "missable"),
        inVault(7102, "Vault Two", "0xH0240=200"),
        inVault(7103, "Vault Three", "0xH0241=200"),
        inVault(7104, "Vault Four", "0xH0242=200"),
        inVault(7105, "Vault Five", "0xH0243=200"),
        // Other rooms, so 0x0101 reads as the set's place selector.
        { ID: 7106, Title: "Library", Description: "", Flags: 3, MemAddr: "0xH0101=7_0xH0244=200" },
        { ID: 7107, Title: "Hall", Description: "", Flags: 3, MemAddr: "0xH0101=0_0xH0245=200" },
        // Bound to no place at all, one condition away.
        { ID: 7108, Title: "Hoarder", Description: "", Flags: 3, MemAddr: "0xH0231=6" },
      ],
      Leaderboards: [],
    }),
    "utf8",
  );
  await writeFile(
    join(config.patchCacheDir, "notes", "902.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      notes: [
        { address: 0x0101, note: "[8-bit] Current room" },
        { address: 0x0231, note: "[8-bit] Cellar chests opened" },
      ],
    }),
    "utf8",
  );

  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(902, null);
  await live.poll();
  const here = live.reading(noneEarned, true).here;

  assert.ok(here, "the block exists");
  assert.equal(here.achievements.length, 3, "capped at RA_HERE_MAX");
  assert.equal(here.remaining, 5, "every unearned row in the room still counts");
  const [first, , last] = here.achievements;
  // The missable comes first in the room, and carries what it still needs
  // rather than appearing again as a separate radar row.
  assert.equal(first?.id, 7101);
  assert.equal(first?.local, true);
  assert.deepEqual(first?.imminent, ["Cellar chests opened = 6"]);
  // The room is full, yet the radar's find from nowhere in particular is there.
  assert.equal(last?.id, 7108);
  assert.equal(last?.local, false);
  assert.equal(here.achievements.filter((a) => a.id === 7101).length, 1);
});

/**
 * Paused, the player is looking at the bar rather than the game: the caps that
 * keep it glanceable during play give way to the whole list.
 */
test("paused, the row caps lift; resumed, they come back", async () => {
  const live = new LiveLayer(await configWithCachedPatch({ trackerMax: 1 }), fixtureReader());
  await live.setGame(355, null);
  await live.poll();
  const all = live.reading(noneEarned, true).trackers.length;
  live.setPaused(true);
  assert.ok(live.reading(noneEarned, true).trackers.length > 1, "more than the cap while paused");
  live.setPaused(false);
  assert.equal(live.reading(noneEarned, true).trackers.length, all);
});

test("the panel is told why rich presence is the server's copy", async () => {
  const local = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  assert.equal(local.reading(noneEarned, true).richPresenceFallback, null, "no game, nothing to explain");
  await local.setGame(355, null);
  await local.poll();
  assert.equal(local.reading(noneEarned, true).richPresenceFallback, null, "computed here");
  for (let i = 0; i < 3; i += 1) local.noteServerRichPresence(`Somewhere else ${i}`);
  assert.equal(local.reading(noneEarned, true).richPresenceFallback, "distrusted");

  const off = new LiveLayer(await configWithCachedPatch({ localRichPresence: false }), fixtureReader());
  await off.setGame(355, null);
  await off.poll();
  assert.equal(off.reading(noneEarned, true).richPresenceFallback, "disabled");
});

/**
 * Judged when the submission lands, against the best RA held then. The
 * standings are refetched right after, and the new best must not erase the
 * comparison it came from.
 */
test("a run that beats your best on RA is marked, and stays marked", async () => {
  const live = new LiveLayer(await configWithRadarPatch(), fixtureReader());
  await live.setGame(900, null);
  const standing = (bestMs: number) =>
    new Map([[65174, { best: "x", rank: 445, bestMs, top: null, topUser: null, rankAsc: true }]]);
  const run = (raw: number, at: number) => {
    live.applyLeaderboardEvents([{ kind: "started", leaderboardId: 65174, title: null }], at);
    live.applyLeaderboardEvents(
      [{ kind: "submitted", leaderboardId: 65174, title: null, formatted: "…", raw }],
      at + 1000,
    );
    return live.reading(noneEarned, true, at + 1100).leaderboards[0];
  };

  live.setStandings(standing(17_000));
  // 966 frames = 16.10 s, under the 17.00 s RA had.
  assert.equal(run(966, 0)?.newRecord, true);
  // The refetch arrives with the new best; the row already shown keeps its mark.
  live.setStandings(standing(16_100));
  assert.equal(live.reading(noneEarned, true, 1_200).leaderboards[0]?.newRecord, true);

  // 1200 frames = 20 s: slower than the best, not a record.
  assert.equal(run(1200, 100_000)?.newRecord, false);
});

test("no best on RA to beat, no record claimed", async () => {
  const live = new LiveLayer(await configWithRadarPatch(), fixtureReader());
  await live.setGame(900, null);
  live.applyLeaderboardEvents([{ kind: "started", leaderboardId: 65174, title: null }], 0);
  live.applyLeaderboardEvents(
    [{ kind: "submitted", leaderboardId: 65174, title: null, formatted: "…", raw: 966 }],
    1000,
  );
  assert.equal(live.reading(noneEarned, true, 1100).leaderboards[0]?.newRecord, false);
});

test("the dashboard gets every board with where you stand, running or not", async () => {
  const live = new LiveLayer(await configWithRadarPatch(), fixtureReader());
  await live.setGame(900, null);
  assert.deepEqual(live.boardsTable().map((b) => [b.title, b.rank]), [["Cellar Speedrun", null]]);
  live.setStandings(new Map([[65174, { best: "0:16.10", rank: 445, bestMs: 16_100, top: "0:07.93", topUser: "x", rankAsc: true }]]));
  assert.deepEqual(live.boardsTable()[0], {
    id: 65174, title: "Cellar Speedrun", description: "Clear the cellar without stopping.",
    best: "0:16.10", rank: 445, top: "0:07.93", topUser: "x",
  });
});

// ---------------------------------------------------------------------------
// Set revisions: the cached logic against the web set (src/set-revision.ts)
// ---------------------------------------------------------------------------

const credentials = { username: "player", token: "not-a-real-token" };

/** The radar patch as RA would serve it after a revision that added 7003. */
function revisedPatchResponse(): Response {
  return new Response(
    JSON.stringify({
      Success: true,
      PatchData: {
        ID: 900,
        Title: "Radar Quest",
        Achievements: [
          { ID: 7001, Title: "Cellar Cleared", MemAddr: "0xH0101=3_0xH0231=6", Points: 10, Flags: 3 },
          { ID: 7002, Title: "Elsewhere Entirely", MemAddr: "0xH0101=9_0xH0231=6", Points: 10, Flags: 3 },
          { ID: 7003, Title: "New in the revision", MemAddr: "0xH0101=4", Points: 5, Flags: 3 },
        ],
        Leaderboards: [],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

test("cached logic matching the web set costs no request", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => revisedPatchResponse());
  const live = new LiveLayer(await configWithRadarPatch(), fixtureReader());
  await live.setGame(900, credentials);
  assert.equal(await live.checkRevision(900, new Map([[900, [7001, 7002]]]), credentials), false);
  assert.equal(fetched.mock.callCount(), 0);
});

test("a revised set refetches the logic once and rewrites the cache", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => revisedPatchResponse());
  const config = await configWithRadarPatch();
  const live = new LiveLayer(config, fixtureReader());
  await live.setGame(900, credentials);

  assert.equal(await live.checkRevision(900, new Map([[900, [7001, 7002, 7003]]]), credentials), true);
  assert.equal(fetched.mock.callCount(), 1);
  const cached = JSON.parse(readFileSync(join(config.patchCacheDir, "900.json"), "utf8")) as {
    Achievements: { ID: number }[];
  };
  assert.deepEqual(cached.Achievements.map((a) => a.ID), [7001, 7002, 7003]);

  // Judged once per game load: the next web set does not ask again.
  assert.equal(await live.checkRevision(900, new Map([[900, [7001, 7002, 7003, 7004]]]), credentials), false);
  assert.equal(fetched.mock.callCount(), 1);
});

test("a failed refetch keeps the logic already loaded", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const live = new LiveLayer(await configWithRadarPatch(), fixtureReader());
  await live.setGame(900, credentials);
  assert.equal(await live.checkRevision(900, new Map([[900, [7001, 7002, 7003]]]), credentials), false);
  assert.deepEqual(live.boardsTable().map((b) => b.title), ["Cellar Speedrun"], "still compiled");
});

test("logic fetched this run is never questioned", async (t) => {
  const fetched = t.mock.method(globalThis, "fetch", async () => revisedPatchResponse());
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(901, credentials); // not cached: fetched now
  assert.equal(fetched.mock.callCount(), 1);
  assert.equal(await live.checkRevision(901, new Map([[901, [1, 2, 3]]]), credentials), false);
  assert.equal(fetched.mock.callCount(), 1);
});
