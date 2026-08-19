/**
 * Check the local evaluator against rcheevos itself, on a real session.
 *
 *   pnpm verify:live
 *
 * The committed fixtures are synthetic (see `src/fixtures/README.md`), so they
 * prove the parser and evaluator are self-consistent -- not that they agree with
 * the real thing. This closes that gap without putting anyone else's data in the
 * repository: it runs against *your* account and *your* running game.
 *
 * What it does:
 *
 *   1. asks RetroArch what is loaded, over the UDP command interface;
 *   2. fetches that game's real logic through the Connect API, with the token
 *      RetroArch already stores in retroarch.cfg;
 *   3. reads emulated RAM and evaluates the rich-presence script locally;
 *   4. compares the result against the string the RA servers report for the
 *      session -- which is what real rcheevos computed, a couple of minutes ago.
 *
 * The comparison mirrors the daemon's own oracle rather than comparing once:
 * the server's copy is up to ~2 minutes old, so checking it against the *current*
 * local string would report a difference every time you walked into another room.
 * Instead the script keeps every string it computes and waits for a server value
 * to match one of them. Agreement means the address space, the parser and the
 * evaluator all agree with rcheevos.
 *
 * Nothing here is part of the daemon; it is a diagnostic.
 */

import { homedir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { fetchUserSummary } from "../src/ra-api.ts";
import { fetchPatch } from "../src/ra-connect.ts";
import { getStatus, readRetroarchSettings, retroarchConfigCandidates } from "../src/retroarch.ts";
import { createMemoryReader, peekFrom, planSpans } from "../src/core-memory.ts";
import {
  evaluateRichPresence,
  parseRichPresence,
  richPresenceAddresses,
} from "../src/richpresence.ts";
import { compileTrackers, readTrackers, trackerAddresses } from "../src/trackers.ts";
import { compileLeaderboards } from "../src/leaderboards.ts";

const config = loadConfig();

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

const status = await getStatus(config.commandPort);
if (status.kind !== "playing") {
  fail(
    `RetroArch is not running a game (${status.kind}).\n` +
      `  Start one, then run this again. It also needs network_cmd_enable = "true".`,
  );
}
console.log(`RetroArch : ${status.system} / ${status.game}${status.paused ? " (paused)" : ""}`);

const settings = await readRetroarchSettings(
  config.retroarchConfigPaths.length > 0
    ? config.retroarchConfigPaths
    : retroarchConfigCandidates(homedir()),
);
if (!settings.cheevosUsername || !settings.cheevosToken) {
  fail("No cheevos_username/cheevos_token in retroarch.cfg. Log in to RA inside RetroArch.");
}

const summary = await fetchUserSummary(config);
const gameId = summary.LastGameID;
if (typeof gameId !== "number") fail("RetroAchievements has not registered a game for you yet.");

const serverRichPresence = summary.RichPresenceMsg ?? "";
console.log(`RA game   : ${summary.LastGame?.Title ?? "?"} (#${gameId})`);

const patch = await fetchPatch(gameId, {
  username: settings.cheevosUsername,
  token: settings.cheevosToken,
});

if (!patch.RichPresencePatch) fail("This game has no rich-presence script to check against.");

const script = parseRichPresence(patch.RichPresencePatch);
const trackables = compileTrackers(patch.Achievements);
const boards = compileLeaderboards(patch.Leaderboards);

const addresses = new Map<number, number>();
richPresenceAddresses(script).forEach((width, address) => {
  addresses.set(address, Math.max(addresses.get(address) ?? 0, width));
});
trackerAddresses(trackables, addresses);

const spans = planSpans(addresses);
console.log(
  `compiled  : ${script.display.length} display lines, ` +
    `${trackables.length}/${patch.Achievements.length} measurable achievements, ` +
    `${boards.length} leaderboards`,
);
console.log(`memory    : ${addresses.size} addresses in ${spans.length} requests`);

const reader = createMemoryReader(config.commandPort);

/** Long enough to outlast RetroArch's ~2-minute ping, short enough to sit through. */
const DEADLINE_MS = 200_000;
const SAMPLE_MS = 250;
const RECHECK_MS = 20_000;

try {
  await reader.read(spans);
  await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
  if (!(await reader.read(spans))) {
    fail(`Could not read emulated RAM: ${reader.unavailableReason()}`);
  }

  const firstPeek = peekFrom(reader.snapshot());
  const readings = readTrackers(trackables, firstPeek);
  console.log("");
  if (readings.length === 0) {
    console.log("  trackers : none active in this room");
  } else {
    const byId = new Map(trackables.map((tracker) => [tracker.id, tracker]));
    for (const reading of readings) {
      console.log(`  tracker  : ${reading.current}/${reading.target}  ${byId.get(reading.id)!.title}`);
    }
  }

  const seen = new Set<string>();
  let latest: string | null = null;
  let server = serverRichPresence;

  const started = Date.now();
  let nextRecheck = started + RECHECK_MS;
  let matched = false;

  console.log("");
  console.log("  watching... (stand still; the server's copy lags by up to ~2 min)");

  while (Date.now() - started < DEADLINE_MS) {
    if (await reader.read(spans)) {
      const local = evaluateRichPresence(script, peekFrom(reader.snapshot()));
      if (local !== null && local !== latest) {
        latest = local;
        seen.add(local);
        console.log(`  local  ${new Date().toISOString().slice(11, 19)}  ${JSON.stringify(local)}`);
      }
    }

    if (seen.has(server)) {
      matched = true;
      break;
    }

    if (Date.now() >= nextRecheck) {
      nextRecheck = Date.now() + RECHECK_MS;
      const fresh = await fetchUserSummary(config);
      const value = fresh.RichPresenceMsg ?? "";
      if (value !== server) {
        server = value;
        console.log(`  server ${new Date().toISOString().slice(11, 19)}  ${JSON.stringify(server)}`);
      }
    }

    await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
  }

  console.log("");
  if (matched) {
    console.log(`  MATCH -- the server's ${JSON.stringify(server)} is a string we computed.`);
    console.log("  The address space, the parser and the evaluator agree with rcheevos.");
  } else {
    console.log(`  NO MATCH after ${Math.round((Date.now() - started) / 1000)}s.`);
    console.log(`  server : ${JSON.stringify(server)}`);
    console.log(`  local  : ${[...seen].map((s) => JSON.stringify(s)).join("\n           ")}`);
    console.log("");
    console.log("  If you were moving around, try again standing still. If it persists,");
    console.log("  the address space is likely wrong for this console -- worth reporting.");
    process.exitCode = 1;
  }
} finally {
  reader.close();
}
