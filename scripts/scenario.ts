/**
 * Show the panel in a given situation, with no RetroArch, no network and no
 * account: a made-up game in a separate state directory.
 *
 *   pnpm scenario                  list the scenarios
 *   pnpm scenario <name>           write one into the scenario directory
 *   pnpm scenario <name> --panel   write it, then run a panel on it (Ctrl+C stops)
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
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyScenario, baseState, scenarioPrefs, type Scenario } from "../src/scenario.ts";
import { writeLiveState, writeSlowState } from "../src/state.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCENARIOS = join(ROOT, "src", "fixtures", "scenarios");
const STATE_HOME = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), "ra-hud-scenario");
const STATE_DIR = join(STATE_HOME, "ra-hud");

async function list(): Promise<void> {
  const files = (await readdir(SCENARIOS)).filter((f) => f.endsWith(".json")).sort();
  for (const file of files) {
    const scenario = JSON.parse(await readFile(join(SCENARIOS, file), "utf8")) as Scenario;
    console.log(`${file.replace(/\.json$/, "").padEnd(10)} ${scenario.description}`);
  }
  console.log("\npnpm scenario <name> [--panel]");
}

async function write(name: string): Promise<void> {
  let scenario: Scenario;
  try {
    scenario = JSON.parse(await readFile(join(SCENARIOS, `${name}.json`), "utf8")) as Scenario;
  } catch {
    console.error(`no scenario "${name}" in src/fixtures/scenarios; \`pnpm scenario\` lists them`);
    process.exit(1);
  }
  const now = Date.now();
  const state = applyScenario(baseState(now), scenario, now);
  await mkdir(STATE_DIR, { recursive: true });
  await writeSlowState(join(STATE_DIR, "state.json"), state);
  await writeLiveState(join(STATE_DIR, "live.json"), state);
  await writeFile(join(STATE_DIR, "panel-prefs.json"), `${JSON.stringify(scenarioPrefs(scenario), null, 4)}\n`);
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

const [name, flag] = process.argv.slice(2);
if (!name) {
  await list();
} else {
  await write(name);
  if (flag === "--panel") panel();
}
