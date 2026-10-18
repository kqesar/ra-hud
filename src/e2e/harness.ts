import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseLogLine } from "../log.ts";
import type { HudSlowState } from "../state.ts";
import { GAME_ID, HASH, startFakeRa, type FakeRa } from "./fake-ra.ts";
import { startFakeRetroArch, type FakeRetroArch } from "./fake-retroarch.ts";

/**
 * One real daemon in a directory of its own, against a fake RetroAchievements
 * and a fake RetroArch: what every integration test starts from. Nothing of
 * the daemon's internals is imported, so the tests hold while it is
 * restructured. See `docs/operations.md`, *Integration tests*.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const CONTENT = "Vault Quest (World)";
export const SEED = "alttpr - seed_e2e";

export const line = (text: string) => `[INFO] [RCHEEVOS] ${text}\n`;

/** The log of a launch with Vault Quest loaded and identified, hardcore on. */
export const VAULT_QUEST_LOADED =
  line("Load started, hardcore active") +
  line(`Identifying game: 1048576 bytes at 0x1 (/roms/${CONTENT}.sfc)`) +
  line(`Identified game: ${GAME_ID} "Vault Quest" (${HASH})`) +
  line(`Game ${GAME_ID} loaded, hardcore enabled`);

/** The log of a launch with a seed RA does not know. */
export const SEED_LOADED =
  line("Load started, hardcore active") +
  line(`Identifying game: 2097152 bytes at 0x1 (/roms/alttpr/${SEED}.sfc)`) +
  line("Load failed (-29): Unknown game") +
  line("Game not recognized, pausing hardcore") +
  line("Hardcore disabled");

export type Harness = {
  dir: string;
  logPath: string;
  ra: FakeRa;
  retroarch: FakeRetroArch;
  daemon: ChildProcess;
  /** Everything the daemon printed so far. */
  output(): string;
  /** The `msg` of every journal line so far: the daemon logs JSON (src/log.ts). */
  messages(): string[];
  /** state.json as last written, or null. */
  state(): Promise<HudSlowState | null>;
  /** Poll state.json until `check` holds, or fail with the last state and the daemon's output. */
  until(what: string, check: (s: HudSlowState) => boolean, timeoutMs?: number): Promise<HudSlowState>;
  /** Wait for a journal line whose message contains `text`. */
  untilLogged(text: string, timeoutMs?: number): Promise<void>;
  /** SIGTERM the daemon and wait for it to exit. */
  stop(): Promise<void>;
  /** Kill whatever is left and close the fakes. */
  close(): Promise<void>;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function messagesOf(output: string): string[] {
  return output
    .split("\n")
    .map((line) => parseLogLine(line)?.msg)
    .filter((msg): msg is string => typeof msg === "string");
}

export async function startHarness(
  options: { content?: string; log?: string; processes?: string[][] } = {},
): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "ra-hud-e2e-"));
  const ra = await startFakeRa();
  const retroarch = await startFakeRetroArch();
  const logPath = join(dir, "retroarch.log");
  await mkdir(join(dir, "proc"));
  // What runs on the fake machine, as /proc lists it: none by default.
  for (const [index, argv] of (options.processes ?? []).entries()) {
    await mkdir(join(dir, "proc", String(1000 + index)));
    await writeFile(join(dir, "proc", String(1000 + index), "cmdline"), `${argv.join("\0")}\0`);
  }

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

  // The content is loaded and identified before the daemon starts: the verdict
  // has to be read from the log's backlog, as it is for real.
  retroarch.load(options.content ?? CONTENT);
  await writeFile(logPath, options.log ?? VAULT_QUEST_LOADED);

  let output = "";
  const daemon = spawn(process.execPath, [join(ROOT, "src", "main.ts")], {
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
      // A process list of its own: a RetroArch running on this machine, a
      // tool's test launch above all, must not decide whether the run is one.
      RA_PROC_DIR: join(dir, "proc"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  daemon.stdout!.on("data", (chunk) => (output += chunk));
  daemon.stderr!.on("data", (chunk) => (output += chunk));

  const state = async (): Promise<HudSlowState | null> => {
    try {
      return JSON.parse(await readFile(join(dir, "state", "state.json"), "utf8")) as HudSlowState;
    } catch {
      return null;
    }
  };

  return {
    dir,
    logPath,
    ra,
    retroarch,
    daemon,
    output: () => output,
    messages: () => messagesOf(output),
    state,
    async until(what, check, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      let last: HudSlowState | null = null;
      while (Date.now() < deadline) {
        last = await state();
        if (last && check(last)) return last;
        await sleep(200);
      }
      assert.fail(
        `${what}: not reached in ${timeoutMs} ms\nlast state: ${JSON.stringify(last)?.slice(0, 800)}\ndaemon:\n${output.slice(-2000)}`,
      );
    },
    async untilLogged(text, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (messagesOf(output).some((msg) => msg.includes(text))) return;
        await sleep(200);
      }
      assert.fail(`daemon never logged "${text}"\n${output.slice(-2000)}`);
    },
    async stop() {
      if (daemon.exitCode !== null) return;
      daemon.kill("SIGTERM");
      await new Promise((resolve) => daemon.once("exit", resolve));
    },
    async close() {
      if (daemon.exitCode === null) daemon.kill("SIGKILL");
      await ra.close();
      await retroarch.close();
    },
  };
}
