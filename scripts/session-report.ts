/**
 * The last sitting, in a few lines: what was played, what it produced,
 * whether "À faire maintenant" was followed, and what the journal said
 * meanwhile. For the morning after an evening of play.
 *
 *   pnpm session-report             the latest sitting, open or finished
 *   pnpm session-report 54          that one
 *
 * Reads the session log read-only and the daemon's journal over the sitting's
 * window; changes nothing. The verdicts are in `src/session-report.ts`, where
 * they are tested. `pnpm checkup` is the other half: the setup, not the evening.
 */

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sessionReport, type ReportSession } from "../src/session-report.ts";

const path =
  process.env.RA_HISTORY_PATH ??
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "ra-hud", "history.db");
const wanted = process.argv[2] ? Number(process.argv[2]) : null;

let db: DatabaseSync;
try {
  db = new DatabaseSync(path, { readOnly: true });
} catch (error) {
  console.error(`cannot open the session log at ${path}: ${String(error instanceof Error ? error.message : error)}`);
  process.exit(1);
}

const row = (
  wanted !== null
    ? db.prepare("SELECT * FROM session WHERE id = ?").get(wanted)
    : db.prepare("SELECT * FROM session ORDER BY id DESC LIMIT 1").get()
) as Record<string, number | string | null> | undefined;
if (!row) {
  console.error(wanted !== null ? `no session #${wanted}` : "no session recorded yet");
  process.exit(1);
}

const session: ReportSession = {
  id: Number(row.id),
  startedAt: Number(row.started_at),
  endedAt: row.ended_at === null ? null : Number(row.ended_at),
  gameId: row.game_id === null ? null : Number(row.game_id),
  game: String(row.game),
  title: (row.game_title as string | null) ?? null,
  family: (row.family as string | null) ?? null,
  hardcore: Number(row.hardcore) === 1,
  lastPresence: (row.last_presence as string | null) ?? null,
};
const unlocks = db.prepare("SELECT points FROM unlock WHERE session_id = ?").all(session.id) as { points: number }[];
const attempts = db.prepare("SELECT outcome FROM attempt WHERE session_id = ?").all(session.id) as { outcome: string }[];
const suggestions = db.prepare("SELECT unlocked_at AS unlockedAt FROM suggestion WHERE session_id = ?").all(session.id) as {
  unlockedAt: number | null;
}[];
db.close();

// The journal over the sitting, a minute either side for its first and last lines.
const now = Date.now();
const seconds = (ms: number) => `@${Math.floor(ms / 1000)}`;
let journal: string[] = [];
try {
  journal = execFileSync(
    "journalctl",
    ["--user", "-u", "ra-hud.service", "--since", seconds(session.startedAt - 60_000), "--until",
     seconds((session.endedAt ?? now) + 60_000), "--no-pager", "-o", "cat"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).split("\n");
} catch {
  console.log("(journal not readable: its part of the report is missing)");
}

for (const line of sessionReport({ session, unlocks, attempts, suggestions, journal, now })) console.log(line);
