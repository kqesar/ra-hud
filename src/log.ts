/**
 * The daemon's journal, one JSON object per line.
 *
 * Text lines were readable and nothing else: `pnpm checkup` found 429s by
 * matching "HTTP 429" in prose, which a reworded message would have broken
 * silently. Each line now names its **event** (`state`, `ra.failed`,
 * `unlock.local`…), its **level**, a human message, and the fields worth
 * querying:
 *
 *   {"t":"2026-10-18T20:15:00.000Z","level":"warn","event":"ra.throttled","msg":"…","endpoint":"API_GetGameLeaderboards"}
 *
 * Under systemd (`JOURNAL_STREAM` is set for a service whose output goes to
 * the journal), each line starts with the syslog priority in angle brackets --
 * `<3>` error, `<4>` warning, `<6>` info -- which journald reads natively: it
 * strips the prefix and records the priority, so `journalctl -p warning` and
 * the colours in `journalctl` work as they would for any service. Outside
 * systemd (a terminal, the tests) there is no prefix.
 *
 * `pnpm logs` prints the journal back as readable lines (`scripts/logs.ts`).
 * Nothing secret goes in a field: the API key, the Connect token and the URLs
 * carrying them never reach a log call, as before.
 */

export type Level = "info" | "warn" | "error";

const PRIORITY: Record<Level, number> = { error: 3, warn: 4, info: 6 };

export type LogFields = Record<string, string | number | boolean | null>;

/** One line, ready to print. Exported for the tests. */
export function logLine(
  level: Level,
  event: string,
  msg: string,
  fields: LogFields = {},
  now = new Date(),
  journal = process.env.JOURNAL_STREAM !== undefined,
): string {
  const json = JSON.stringify({ t: now.toISOString(), level, event, msg, ...fields });
  return journal ? `<${PRIORITY[level]}>${json}` : json;
}

export type Log = {
  info(event: string, msg: string, fields?: LogFields): void;
  warn(event: string, msg: string, fields?: LogFields): void;
  error(event: string, msg: string, fields?: LogFields): void;
};

export const log: Log = {
  info: (event, msg, fields) => console.log(logLine("info", event, msg, fields)),
  warn: (event, msg, fields) => console.log(logLine("warn", event, msg, fields)),
  error: (event, msg, fields) => console.log(logLine("error", event, msg, fields)),
};

/** A parsed journal line, or null for one that is not ours (pre-migration text). */
export function parseLogLine(line: string): ({ t: string; level: Level; event: string; msg: string } & LogFields) | null {
  const json = line.replace(/^<\d>/, "");
  if (!json.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (typeof parsed.event !== "string" || typeof parsed.level !== "string") return null;
    return parsed as { t: string; level: Level; event: string; msg: string } & LogFields;
  } catch {
    return null;
  }
}
