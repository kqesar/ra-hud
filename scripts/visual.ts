/**
 * The panel, compared picture by picture against approved captures.
 *
 *   pnpm visual                every scenario, against the approved captures
 *   pnpm visual reach next     only these scenarios
 *   pnpm visual --update       approve this run's captures (look at them first)
 *
 * Each scenario is written dated at one fixed instant into a state directory
 * of its own, and `qs` runs the panel in capture mode (`shell/Capture.qml`):
 * both bars at the band widths of a 1080p, a 1440p and a 4K screen, the
 * panel's clock frozen at that same instant (`shell/Clock.qml`), written to PNG.
 * Each capture is then compared with `magick compare` -- a 2 % colour fuzz,
 * which absorbs antialiasing noise between two renders, and not one pixel
 * beyond it.
 *
 * Local only, and the approved captures are not committed: they depend on this
 * machine's fonts, its Qt and its screen scale (captures are rendered at the
 * display's pixel ratio). After a change of any of those, approve a run from a
 * known-good commit. See docs/operations.md, *Visual tests*.
 */

import { spawn } from "node:child_process";
import { copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readScenario, scenarioNames, writeScenario } from "../src/scenario.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINES = join(ROOT, ".visual", "baselines");
const OUT = join(ROOT, ".visual", "out");
/** 2026-10-18 20:00 UTC: any fixed instant does, as long as it never moves. */
const NOW = Date.UTC(2026, 9, 18, 20, 0, 0);
const CAPTURE_TIMEOUT_MS = 30_000;

const args = process.argv.slice(2);
const update = args.includes("--update");
const wanted = args.filter((arg) => !arg.startsWith("--"));
const names = wanted.length > 0 ? wanted : await scenarioNames();

/** Run one panel in capture mode on one scenario; resolves once it has quit. */
function capture(stateHome: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("qs", ["-p", join(ROOT, "shell", "shell.qml")], {
      env: {
        ...process.env,
        XDG_STATE_HOME: stateHome,
        RA_HUD_NOW: String(NOW),
        RA_HUD_CAPTURE: dir,
        // Clock times are rendered in local time.
        TZ: "Europe/Paris",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no capture within ${CAPTURE_TIMEOUT_MS} ms\n${stderr.slice(-1500)}`));
    }, CAPTURE_TIMEOUT_MS);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Differing pixels beyond the fuzz, or null when the two cannot be compared (sizes differ). */
function differingPixels(actual: string, approved: string, diff: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn("magick", ["compare", "-metric", "AE", "-fuzz", "2%", actual, approved, diff], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => {
      // 0 same, 1 different, 2 error; the count is the first figure printed.
      const count = Number(/^[\d.e+-]+/.exec(stderr.trim())?.[0]);
      resolve(code === 2 || !Number.isFinite(count) ? null : Math.round(count));
    });
  });
}

await rm(OUT, { recursive: true, force: true });
let failures = 0;

for (const name of names) {
  const scenario = await readScenario(name);
  if (!scenario) {
    console.log(`${name.padEnd(10)} no such scenario`);
    failures++;
    continue;
  }
  const stateHome = join(OUT, "state", name);
  const dir = join(OUT, name);
  await writeScenario(join(stateHome, "ra-hud"), scenario, NOW);
  await mkdir(dir, { recursive: true });
  try {
    await capture(stateHome, dir);
  } catch (error) {
    console.log(`${name.padEnd(10)} capture failed: ${String(error instanceof Error ? error.message : error)}`);
    failures++;
    continue;
  }
  const shots = (await readdir(dir)).filter((file) => file.endsWith(".png")).sort();
  if (shots.length === 0) {
    console.log(`${name.padEnd(10)} the panel wrote no capture`);
    failures++;
    continue;
  }

  if (update) {
    await rm(join(BASELINES, name), { recursive: true, force: true });
    await mkdir(join(BASELINES, name), { recursive: true });
    for (const shot of shots) await copyFile(join(dir, shot), join(BASELINES, name, shot));
    console.log(`${name.padEnd(10)} approved (${shots.length} captures)`);
    continue;
  }

  const verdicts: string[] = [];
  for (const shot of shots) {
    const approved = join(BASELINES, name, shot);
    const diff = join(dir, shot.replace(/\.png$/, ".diff.png"));
    const pixels = await differingPixels(join(dir, shot), approved, diff);
    if (pixels === 0) continue;
    failures++;
    verdicts.push(pixels === null ? `${shot}: no approved capture, or a different size` : `${shot}: ${pixels} px differ`);
  }
  console.log(`${name.padEnd(10)} ${verdicts.length === 0 ? "ok" : verdicts.join("; ")}`);
}

if (!update && failures > 0) {
  console.log(`\nCaptures and diffs in ${OUT}. If the change is intended: pnpm visual --update`);
  process.exit(1);
}
