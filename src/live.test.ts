import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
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
 */
function fixtureReader(): MemoryReader {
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
    snapshot: () => snapshot,
    unavailableReason: () => reason,
    close: () => {},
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

  // Closest to done first, capped at three: 3/4, 1/2, 8/24, then 0/6 is cut.
  assert.deepEqual(
    reading.trackers.map((tracker) => `${tracker.current}/${tracker.target} ${tracker.title}`),
    ["3/4 Vault Plunderer", "1/2 Sealed Door", "8/24 Sigil Collector"],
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
  for (let i = 0; i < 3; i += 1) live.noteServerRichPresence("Somewhere else entirely");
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
    ["Sealed Door", "Sigil Collector", "Empty Cellar"],
  );

  // The same unlock in softcore does not count while playing hardcore.
  const earnedInSoftcore: HudGameAchievement[] = [
    { id: 9001, unlocked: true, hardcore: false } as HudGameAchievement,
  ];
  assert.deepEqual(
    live.reading(earnedInSoftcore, true).trackers.map((t) => t.title),
    ["Vault Plunderer", "Sealed Door", "Sigil Collector"],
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

  // A value we never produced, three polls running.
  for (let i = 0; i < 3; i += 1) live.noteServerRichPresence("Somewhere else entirely");
  assert.equal(live.reading(noneEarned, true).richPresence, null);
});

test("a server value we did produce recently clears the strike count", async () => {
  const live = new LiveLayer(await configWithCachedPatch(), fixtureReader());
  await live.setGame(355, null);
  await live.poll();

  live.noteServerRichPresence("Somewhere else entirely");
  live.noteServerRichPresence("Somewhere else entirely");
  live.noteServerRichPresence(memory.expectedRichPresence);
  live.noteServerRichPresence("Somewhere else entirely");

  assert.equal(live.reading(noneEarned, true).richPresence, memory.expectedRichPresence);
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
