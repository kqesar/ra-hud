/**
 * Show the panel in a given situation, with no RetroArch, no network and no
 * account: a made-up game in a separate state directory.
 *
 *   pnpm scenario                  list the scenarios
 *   pnpm scenario <name>           write one into the scenario directory
 *   pnpm scenario <name> --panel   write it, then run a panel on it (Ctrl+C stops)
 *   pnpm scenario <name> --now <ms>   date it at that instant instead of now
 *                                  (the visual tests freeze the panel's clock there)
 *
 * Scenarios live in `src/fixtures/scenarios/<name>.json`, laid over the base in
 * `src/scenario.ts`. They are written to `$XDG_RUNTIME_DIR/ra-hud-scenario`,
 * never to the daemon's state directory: the panel finds its files and its
 * preferences under `XDG_STATE_HOME`, so pointing that elsewhere gives it a
 * world of its own. The daemon keeps running, and your own filters, sort and
 * pins are never touched. With a scenario panel already running, writing
 * another scenario switches it in place.
 *
 * The real panel hides while no game is loaded; with one loaded, the two would
 * draw on top of each other.
 */

import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readScenario, scenarioNames, writeScenario } from "../src/scenario.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATE_HOME = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "ra-hud-scenario");
const STATE_DIR = join(STATE_HOME, "ra-hud");

async function list(): Promise<void> {
  for (const name of await scenarioNames()) {
    console.log(`${name.padEnd(10)} ${(await readScenario(name))?.description ?? ""}`);
  }
  console.log("\npnpm scenario <name> [--panel] [--now <ms>]");
}

async function write(name: string, now: number): Promise<void> {
  const scenario = await readScenario(name);
  if (!scenario) {
    console.error(`no scenario "${name}" in src/fixtures/scenarios; \`pnpm scenario\` lists them`);
    process.exit(1);
  }
  await writeScenario(STATE_DIR, scenario, now);
  console.log(`${name}: ${scenario.description}`);
  console.log(`written to ${STATE_DIR}`);
}

function panel(): void {
  console.log(`panel on ${STATE_DIR} (Ctrl+C to stop)`);
  const child = spawn("qs", ["-p", join(ROOT, "shell", "shell.qml")], {
    env: { ...process.env, XDG_STATE_HOME: STATE_HOME },
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
}

const args = process.argv.slice(2);
const name = args[0]?.startsWith("--") ? undefined : args[0];
const nowAt = args.indexOf("--now");
const now = nowAt >= 0 ? Number(args[nowAt + 1]) : Date.now();
if (!Number.isFinite(now) || now <= 0) {
  console.error("--now takes milliseconds since the epoch");
  process.exit(1);
}
if (!name) {
  await list();
} else {
  await write(name, now);
  if (args.includes("--panel")) panel();
}
