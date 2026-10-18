import { parseLogLine } from "./log.ts";

/**
 * What `pnpm session-report` says about one sitting: what was played, what it
 * produced, whether "À faire maintenant" was followed, and what went wrong in
 * the journal meanwhile. Pure: `scripts/session-report.ts` reads the session
 * log and the journal, this only judges them, so every line is under test.
 */

export type ReportSession = {
  id: number;
  startedAt: number;
  endedAt: number | null;
  gameId: number | null;
  game: string;
  title: string | null;
  family: string | null;
  hardcore: boolean;
  lastPresence: string | null;
};

export type ReportInput = {
  session: ReportSession;
  unlocks: { points: number }[];
  attempts: { outcome: string }[];
  suggestions: { unlockedAt: number | null }[];
  /** The daemon's journal over the sitting, as `journalctl -o cat` prints it. */
  journal: string[];
  now: number;
};

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
}

/** Warnings and errors by event, most frequent first: "ra.failed ×3". */
export function journalTrouble(lines: string[]): { event: string; level: string; count: number; last: string }[] {
  const byEvent = new Map<string, { event: string; level: string; count: number; last: string }>();
  for (const line of lines) {
    const entry = parseLogLine(line);
    if (!entry || entry.level === "info") continue;
    const seen = byEvent.get(entry.event) ?? { event: entry.event, level: entry.level, count: 0, last: "" };
    seen.count += 1;
    seen.last = entry.msg;
    byEvent.set(entry.event, seen);
  }
  return [...byEvent.values()].sort((a, b) => b.count - a.count || a.event.localeCompare(b.event));
}

/** The report, one line per fact. */
export function sessionReport(input: ReportInput): string[] {
  const { session } = input;
  const end = session.endedAt ?? input.now;
  const what = session.gameId !== null
    ? (session.title ?? session.game)
    : `${session.family ?? session.game} (unknown to RetroAchievements)`;
  const lines = [
    `#${session.id} ${what}`,
    `  ${new Date(session.startedAt).toLocaleString("fr-FR")}, ${duration(end - session.startedAt)}` +
      `${session.endedAt === null ? " so far (still open)" : ""}, ${session.hardcore ? "hardcore" : "softcore"}`,
  ];
  if (session.lastPresence) lines.push(`  ended at: ${session.lastPresence}`);

  const points = input.unlocks.reduce((sum, u) => sum + u.points, 0);
  lines.push(`  unlocks: ${input.unlocks.length}${input.unlocks.length > 0 ? ` (${points} pts)` : ""}`);
  if (input.attempts.length > 0) {
    const submitted = input.attempts.filter((a) => a.outcome === "submitted").length;
    lines.push(`  leaderboard attempts: ${input.attempts.length}, ${submitted} submitted`);
  }
  const hits = input.suggestions.filter((s) => s.unlockedAt !== null).length;
  lines.push(
    input.suggestions.length === 0
      ? "  \"à faire maintenant\": never shown"
      : `  "à faire maintenant": shown ${input.suggestions.length}, followed by the unlock ${hits}`,
  );

  const throttled = input.journal.filter((line) => parseLogLine(line)?.event === "ra.throttled").length;
  const watchdog = input.journal.filter((line) => /Watchdog timeout/.test(line)).length;
  const trouble = journalTrouble(input.journal);
  if (trouble.length === 0 && watchdog === 0) {
    lines.push("  journal: no warning, no error");
  } else {
    lines.push(`  journal: ${trouble.reduce((sum, t) => sum + t.count, 0)} warning(s)/error(s)` +
      `${throttled > 0 ? `, ${throttled} × 429` : ""}${watchdog > 0 ? `, ${watchdog} watchdog restart(s)` : ""}`);
    for (const t of trouble.slice(0, 8)) lines.push(`    ${t.level} ${t.event} ×${t.count}: ${t.last}`);
  }
  return lines;
}
