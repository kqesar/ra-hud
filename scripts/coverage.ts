/**
 * How much of a set this trigger engine can actually read.
 *
 *   pnpm coverage 355 11278 …        # RA game ids
 *
 * The engine refuses what it cannot model, silently and per achievement -- which
 * is the right behaviour at runtime (an unparseable achievement is the normal
 * case, not an error) and useless when deciding what to build next. Compiling a
 * set here and counting the refusals *by reason* turns "AddAddress is the biggest
 * gap" from a belief into a number.
 *
 * The question it exists to answer: `I:` (AddAddress, pointer chains) is refused
 * outright today, so any achievement using one contributes no tracker, no radar
 * row and no challenge indicator. On the SNES that is rare. On consoles whose
 * games allocate dynamically it may be most of a set -- and implementing a second
 * read pass is a large enough job to be worth measuring before starting.
 *
 * Reads nothing but the Connect API's `r=patch`, cached the same way the daemon
 * caches it. It touches no emulator and needs no game running.
 */

import { homedir } from "node:os";
import { loadConfig } from "../src/config.ts";
import { fetchPatch, readCachedPatch, writeCachedPatch } from "../src/ra-connect.ts";
import { readRetroarchSettings, retroarchConfigCandidates } from "../src/retroarch.ts";
import { UnsupportedExpression, parseConditionGroup, splitAltGroups } from "../src/rcheevos.ts";
import type { PatchAchievement } from "../src/trackers.ts";

const config = loadConfig();

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

const gameIds = process.argv
  .slice(2)
  .map((argument) => Number(argument))
  .filter((id) => Number.isInteger(id) && id > 0);

if (gameIds.length === 0) {
  fail(
    "Usage: pnpm coverage <gameId> [gameId …]\n" +
      "  e.g. pnpm coverage 355        (A Link to the Past, the known baseline)",
  );
}

const settings = await readRetroarchSettings(
  config.retroarchConfigPaths.length > 0
    ? config.retroarchConfigPaths
    : retroarchConfigCandidates(homedir()),
);
if (!settings.cheevosUsername || !settings.cheevosToken) {
  fail("No cheevos_username/cheevos_token in retroarch.cfg. Log in to RA inside RetroArch.");
}
const credentials = { username: settings.cheevosUsername, token: settings.cheevosToken };

/** RA's client-integrity achievements, which are not real achievements. */
const LOCAL_ACHIEVEMENT_ID_FLOOR = 100_000_000;

/**
 * Why one achievement could not be compiled, normalised into a bucket.
 *
 * `UnsupportedExpression` messages name the exact construct (`condition flag
 * "I:"`, `memory size prefix "0xZ"`), which is what makes them groupable at all.
 * Anything else is a bug in the parser rather than a gap in it, and is kept
 * verbatim so it stands out.
 */
function refusalReason(error: unknown): string {
  if (!(error instanceof UnsupportedExpression)) {
    return `PARSER BUG: ${(error as Error).message}`;
  }
  const message = error.message;
  const flag = /condition flag "([A-Z])"/.exec(message);
  if (flag) {
    const named: Record<string, string> = {
      I: "AddAddress (pointer chain)",
      K: "Remember (recall accumulator)",
    };
    return named[flag[1]!] ?? `flag ${flag[1]}:`;
  }
  return message;
}

/**
 * Compile every group of a trigger, reporting the first refusal.
 *
 * Deliberately not `tryCompileTrigger`: that returns null and drops the reason,
 * which is the one thing this script needs.
 */
function compileOrExplain(memAddr: string): string | null {
  try {
    for (const group of splitAltGroups(memAddr)) parseConditionGroup(group);
    return null;
  } catch (error) {
    return refusalReason(error);
  }
}

async function patchFor(gameId: number) {
  const cached = await readCachedPatch(config.patchCacheDir, gameId);
  if (cached) return cached;
  const fetched = await fetchPatch(gameId, credentials);
  try {
    await writeCachedPatch(config.patchCacheDir, gameId, fetched);
  } catch {
    // A cold cache is not worth failing a measurement over.
  }
  return fetched;
}

const totals = new Map<string, number>();
let grandTotal = 0;
let grandCompiled = 0;

for (const gameId of gameIds) {
  let patch;
  try {
    patch = await patchFor(gameId);
  } catch (error) {
    console.log(`\n#${gameId}  UNAVAILABLE: ${(error as Error).message}`);
    continue;
  }

  const achievements = (patch.Achievements as PatchAchievement[]).filter(
    (a) => a.ID < LOCAL_ACHIEVEMENT_ID_FLOOR && (a.Flags == null || a.Flags === 3),
  );

  const reasons = new Map<string, number>();
  let compiled = 0;

  for (const achievement of achievements) {
    const reason = compileOrExplain(achievement.MemAddr ?? "");
    if (reason === null) compiled += 1;
    else {
      reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      totals.set(reason, (totals.get(reason) ?? 0) + 1);
    }
  }

  grandTotal += achievements.length;
  grandCompiled += compiled;

  const pct = achievements.length > 0 ? (compiled / achievements.length) * 100 : 0;
  console.log(
    `\n#${gameId}  ${patch.Title ?? "?"}\n` +
      `  ${compiled}/${achievements.length} achievements compile (${pct.toFixed(1)} %)`,
  );
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) {
    const share = ((count / achievements.length) * 100).toFixed(1);
    console.log(`    ${String(count).padStart(4)}  ${share.padStart(5)} %  ${reason}`);
  }
}

if (gameIds.length > 1) {
  const pct = grandTotal > 0 ? (grandCompiled / grandTotal) * 100 : 0;
  console.log(
    `\n─── all ${gameIds.length} sets ───\n` +
      `  ${grandCompiled}/${grandTotal} achievements compile (${pct.toFixed(1)} %)`,
  );
  for (const [reason, count] of [...totals].sort((a, b) => b[1] - a[1])) {
    const share = ((count / grandTotal) * 100).toFixed(1);
    console.log(`    ${String(count).padStart(4)}  ${share.padStart(5)} %  ${reason}`);
  }
}
console.log("");
