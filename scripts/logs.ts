/**
 * The daemon's journal, readable: one line per event instead of raw JSON.
 *
 *   pnpm logs                     today's lines
 *   pnpm logs -f                  follow
 *   pnpm logs --level warn        warnings and errors only
 *   pnpm logs --event ra.         events starting with "ra." (ra.failed, ra.throttled)
 *   pnpm logs --since "-2h"       any journalctl --since value
 *
 * The daemon writes JSON (`src/log.ts`) so that lines can be queried; this
 * turns them back into what a person reads. Lines from before the switch are
 * printed as they are.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { parseLogLine, type Level } from "../src/log.ts";

const RANK: Record<Level, number> = { info: 0, warn: 1, error: 2 };
const COLOUR: Record<Level, string> = { info: "", warn: "\x1b[33m", error: "\x1b[31m" };

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? (args[at + 1] ?? null) : null;
};
const follow = args.includes("-f") || args.includes("--follow");
const minLevel = (option("--level") ?? "info") as Level;
const eventPrefix = option("--event");
const since = option("--since") ?? "today";

const journal = spawn(
  "journalctl",
  ["--user", "-u", "ra-hud.service", "-o", "cat", "--no-pager", "--since", since, ...(follow ? ["-f"] : [])],
  { stdio: ["ignore", "pipe", "inherit"] },
);

const tty = process.stdout.isTTY;
for await (const line of createInterface({ input: journal.stdout! })) {
  const entry = parseLogLine(line);
  if (!entry) {
    // Before the journal turned JSON; shown whole unless filtering asks otherwise.
    if (minLevel === "info" && !eventPrefix) console.log(line);
    continue;
  }
  if ((RANK[entry.level] ?? 0) < RANK[minLevel]) continue;
  if (eventPrefix && !entry.event.startsWith(eventPrefix)) continue;
  const { t, level, event, msg, ...fields } = entry;
  const extra = Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join(" ");
  const time = new Date(t).toLocaleTimeString("fr-FR");
  const text = `${time} ${level.padEnd(5)} ${event.padEnd(20)} ${msg}${extra ? `  [${extra}]` : ""}`;
  console.log(tty && COLOUR[level] ? `${COLOUR[level]}${text}\x1b[0m` : text);
}
