import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { appendFile, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { HudSlowState } from "../state.ts";
import { GAME_ID, HASH, startFakeRa, SUBSET_ID, type FakeRa } from "./fake-ra.ts";
import { startFakeRetroArch, type FakeRetroArch } from "./fake-retroarch.ts";

/**
 * The real daemon, end to end: `src/main.ts` as a child process against a fake
 * RetroAchievements and a fake RetroArch, in a directory of its own.
 *
 * Black box on purpose. Nothing here imports the daemon's internals, so these
 * tests hold while `main.ts` is taken apart -- which is what they are for: the
 * orchestration had no test at all, and its wiring bugs only showed when a real
 * game was loaded. Run with `pnpm test:e2e`; kept out of `pnpm test`, whose
 * loop has to stay instant.
 *
 * The steps share one daemon and run in order, as one evening would.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CONTENT = "Vault Quest (World)";
const SEED = "alttpr - seed_e2e";

let ra: FakeRa;
let retroarch: FakeRetroArch;
let daemon: ChildProcess;
let dir: string;
let logPath: string;
let output = "";

const line = (text: string) => `[INFO] [RCHEEVOS] ${text}\n`;

async function state(): Promise<HudSlowState | null> {
  try {
    return JSON.parse(await readFile(join(dir, "state", "state.json"), "utf8")) as HudSlowState;
  } catch {
    return null;
  }
}

/** Poll state.json until `check` holds, or fail with the last state and the daemon's output. */
async function until(what: string, check: (s: HudSlowState) => boolean, timeoutMs = 20_000): Promise<HudSlowState> {
  const deadline = Date.now() + timeoutMs;
  let last: HudSlowState | null = null;
  while (Date.now() < deadline) {
    last = await state();
    if (last && check(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.fail(`${what}: not reached in ${timeoutMs} ms\nlast state: ${JSON.stringify(last)?.slice(0, 800)}\ndaemon:\n${output.slice(-2000)}`);
}

async function untilLogged(text: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (output.includes(text)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.fail(`daemon never logged "${text}"\n${output.slice(-2000)}`);
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "ra-hud-e2e-"));
  ra = await startFakeRa();
  retroarch = await startFakeRetroArch();
  logPath = join(dir, "retroarch.log");

  await writeFile(
    join(dir, "retroarch.cfg"),
    [
      `network_cmd_enable = "true"`,
      `network_cmd_port = "${retroarch.port}"`,
      `cheevos_enable = "true"`,
      `cheevos_hardcore_mode_enable = "true"`,
      `cheevos_username = "player"`,
      `cheevos_token = "e2e-token"`,
      `log_to_file = "true"`,
      `log_verbosity = "true"`,
      `log_dir = "${dir}"`,
      `log_to_file_timestamp = "false"`,
    ].join("\n") + "\n",
  );

  // The game is already loaded and identified when the daemon starts: the
  // verdict has to be read from the log's backlog, as it is for real.
  retroarch.load(CONTENT);
  await writeFile(
    logPath,
    line("Load started, hardcore active") +
      line(`Identifying game: 1048576 bytes at 0x1 (/roms/${CONTENT}.sfc)`) +
      line(`Identified game: ${GAME_ID} "Vault Quest" (${HASH})`) +
      line(`Game ${GAME_ID} loaded, hardcore enabled`),
  );

  daemon = spawn(process.execPath, [join(ROOT, "src", "main.ts")], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      XDG_STATE_HOME: join(dir, "xdg-state"),
      XDG_CACHE_HOME: join(dir, "xdg-cache"),
      RA_USERNAME: "player",
      RA_API_KEY: "e2e-key-not-real",
      RA_SERVER: ra.url,
      RA_STATE_PATH: join(dir, "state", "state.json"),
      RA_PATCH_CACHE_DIR: join(dir, "patch"),
      RA_MEDIA_CACHE: "false",
      RA_HISTORY_PATH: join(dir, "history.db"),
      RA_RETROARCH_CONFIG: join(dir, "retroarch.cfg"),
      RA_RETROARCH_LOG: logPath,
      RA_COMMAND_PORT: String(retroarch.port),
      RA_SENTINEL_INTERVAL_MS: "5000",
      RA_PROXIMITY: "false",
      RA_LIVE_STATS_MS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemon.stdout!.on("data", (chunk) => (output += chunk));
  daemon.stderr!.on("data", (chunk) => (output += chunk));
});

after(async () => {
  if (daemon.exitCode === null) daemon.kill("SIGKILL");
  await ra.close();
  await retroarch.close();
});

test("a loaded game is identified from the log and its set published, subset included", async () => {
  const s = await until("game and list", (s) => s.game?.id === GAME_ID && s.achievements.length >= 4);
  assert.equal(s.contentLoaded, true);
  assert.equal(s.detection, "command-interface");
  assert.deepEqual(s.progress && [s.progress.earned, s.progress.total], [1, 4]);
  assert.equal(s.hardcore, true);

  // The subset's own list follows a few seconds after the burst.
  const withSubset = await until("subset", (s) => s.subsets.length === 1);
  assert.deepEqual(withSubset.subsets[0], {
    gameId: SUBSET_ID, title: "No Weapons", earned: 0, total: 2, url: `https://retroachievements.org/game/${SUBSET_ID}`,
  });
  assert.deepEqual(withSubset.achievements.filter((a) => a.set === "No Weapons").map((a) => a.id), [9101, 9102]);
  assert.equal(ra.count("dorequest:achievementsets", HASH), 1, "the subsets were asked by the log's hash");
});

test("an unlock in the log shows at once and counts for the core set", async () => {
  await appendFile(logPath, line("Awarding achievement 9002: Cellar Cleared"));
  const s = await until("core unlock", (s) => s.achievements.find((a) => a.id === 9002)?.unlocked === true);
  assert.equal(s.progress?.earned, 2);
});

test("a subset unlock refetches the subset, not the core set, and leaves progress alone", async () => {
  // Let the core unlock's own refetch go out first.
  await until("settled", () => ra.count("/API/API_GetGameInfoAndUserProgress.php", String(GAME_ID)) >= 2, 10_000);
  const coreBefore = ra.count("/API/API_GetGameInfoAndUserProgress.php", String(GAME_ID));
  const subsetBefore = ra.count("/API/API_GetGameInfoAndUserProgress.php", String(SUBSET_ID));

  await appendFile(logPath, line("Awarding achievement 9101: Bare Hands"));
  const s = await until("subset unlock", (s) => s.achievements.find((a) => a.id === 9101)?.unlocked === true);
  assert.equal(s.progress?.earned, 2, "progress is the core set's");
  assert.equal(s.subsets[0]?.earned, 1);

  await until("subset refetched", () => ra.count("/API/API_GetGameInfoAndUserProgress.php", String(SUBSET_ID)) > subsetBefore, 10_000);
  assert.equal(ra.count("/API/API_GetGameInfoAndUserProgress.php", String(GAME_ID)), coreBefore);
});

test("hardcore paused in the menu reads softcore from the log", async () => {
  await appendFile(logPath, line("Hardcore disabled"));
  const s = await until("softcore", (s) => s.hardcore === false);
  assert.equal(s.hardcoreSource, "log");
});

test("closing the game hides the panel's game", async () => {
  await appendFile(logPath, line(`Unloading game ${GAME_ID}`));
  retroarch.load(null);
  await until("closed", (s) => s.contentLoaded === false);
});

test("a ROM RetroAchievements does not know is hidden and not recorded", async () => {
  retroarch.load(SEED);
  await appendFile(
    logPath,
    line("Load started, hardcore active") +
      line(`Identifying game: 2097152 bytes at 0x1 (/roms/alttpr/${SEED}.sfc)`) +
      line("Load failed (-29): Unknown game") +
      line("Game not recognized, pausing hardcore") +
      line("Hardcore disabled"),
  );
  await until("suppressed", (s) => s.suppressed === "unrecognized");
  await untilLogged(`unknown to RetroAchievements: ${SEED}, kept under "alttpr" if it lasts`);

  daemon.kill("SIGTERM");
  await new Promise((resolve) => daemon.once("exit", resolve));
  const db = new DatabaseSync(join(dir, "history.db"), { readOnly: true });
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
