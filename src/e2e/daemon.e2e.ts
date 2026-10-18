import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { GAME_ID, HASH, SUBSET_ID } from "./fake-ra.ts";
import { CONTENT, line, SEED, SEED_LOADED, startHarness, type Harness } from "./harness.ts";

/**
 * The real daemon, end to end: `src/main.ts` as a child process against a fake
 * RetroAchievements and a fake RetroArch, in a directory of its own
 * (`./harness.ts`).
 *
 * Black box on purpose. Nothing here imports the daemon's internals, so these
 * tests hold while `main.ts` is taken apart -- which is what they are for: the
 * orchestration had no test at all, and its wiring bugs only showed when a real
 * game was loaded. Run with `pnpm test:e2e`; kept out of `pnpm test`, whose
 * loop has to stay instant. The failure paths are in `failures.e2e.ts`.
 *
 * The steps share one daemon and run in order, as one evening would.
 */

let h: Harness;

before(async () => {
  h = await startHarness();
});

after(async () => {
  await h.close();
});

const GAME_SET = "/API/API_GetGameInfoAndUserProgress.php";

test("a loaded game is identified from the log and its set published, subset included", async () => {
  const s = await h.until("game and list", (s) => s.game?.id === GAME_ID && s.achievements.length >= 4);
  assert.equal(s.contentLoaded, true);
  assert.equal(s.detection, "command-interface");
  assert.deepEqual(s.progress && [s.progress.earned, s.progress.total], [1, 4]);
  assert.equal(s.hardcore, true);

  // The subset's own list follows a few seconds after the burst.
  const withSubset = await h.until("subset", (s) => s.subsets.length === 1);
  assert.deepEqual(withSubset.subsets[0], {
    gameId: SUBSET_ID, title: "No Weapons", earned: 0, total: 2, url: `https://retroachievements.org/game/${SUBSET_ID}`,
  });
  assert.deepEqual(withSubset.achievements.filter((a) => a.set === "No Weapons").map((a) => a.id), [9101, 9102]);
  assert.equal(h.ra.count("dorequest:achievementsets", HASH), 1, "the subsets were asked by the log's hash");
});

test("an unlock in the log shows at once and counts for the core set", async () => {
  await appendFile(h.logPath, line("Awarding achievement 9002: Cellar Cleared"));
  const s = await h.until("core unlock", (s) => s.achievements.find((a) => a.id === 9002)?.unlocked === true);
  assert.equal(s.progress?.earned, 2);
});

test("a subset unlock refetches the subset, not the core set, and leaves progress alone", async () => {
  // Let the core unlock's own refetch go out first.
  await h.until("settled", () => h.ra.count(GAME_SET, String(GAME_ID)) >= 2, 10_000);
  const coreBefore = h.ra.count(GAME_SET, String(GAME_ID));
  const subsetBefore = h.ra.count(GAME_SET, String(SUBSET_ID));

  await appendFile(h.logPath, line("Awarding achievement 9101: Bare Hands"));
  const s = await h.until("subset unlock", (s) => s.achievements.find((a) => a.id === 9101)?.unlocked === true);
  assert.equal(s.progress?.earned, 2, "progress is the core set's");
  assert.equal(s.subsets[0]?.earned, 1);

  await h.until("subset refetched", () => h.ra.count(GAME_SET, String(SUBSET_ID)) > subsetBefore, 10_000);
  assert.equal(h.ra.count(GAME_SET, String(GAME_ID)), coreBefore);
});

test("hardcore paused in the menu reads softcore from the log", async () => {
  await appendFile(h.logPath, line("Hardcore disabled"));
  const s = await h.until("softcore", (s) => s.hardcore === false);
  assert.equal(s.hardcoreSource, "log");
});

test("closing the game hides the panel's game", async () => {
  await appendFile(h.logPath, line(`Unloading game ${GAME_ID}`));
  h.retroarch.load(null);
  await h.until("closed", (s) => s.contentLoaded === false);
});

test("a ROM RetroAchievements does not know is hidden, and a short sitting of it not recorded", async () => {
  h.retroarch.load(SEED);
  await appendFile(h.logPath, SEED_LOADED);
  await h.until("suppressed", (s) => s.suppressed === "unrecognized");
  await h.untilLogged(`unknown to RetroAchievements: ${SEED}, kept under "alttpr" if it lasts`);

  await h.stop();
  const db = new DatabaseSync(join(h.dir, "history.db"), { readOnly: true });
  const sessions = db
    .prepare("SELECT game_id, game, game_title, last_presence FROM session ORDER BY id")
    .all()
    .map((r) => ({ ...r }));
  const unlocks = db.prepare("SELECT achievement_id FROM unlock ORDER BY achievement_id").all().map((r) => r.achievement_id);
  db.close();
  // Where it ended, for the next sitting's "last time", and RA's title.
  assert.deepEqual(sessions, [{ game_id: GAME_ID, game: CONTENT, game_title: "Vault Quest", last_presence: "In the cellar" }]);
  assert.deepEqual(unlocks, [9002, 9101], "both unlocks of the evening, the subset's included");
});
