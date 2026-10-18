import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * Weekly copies of the session log, kept beside it.
 *
 * `history.db` runs in WAL mode: recent writes live in `history.db-wal` until a
 * checkpoint folds them in, so a plain `cp` of the main file can miss them --
 * on 2026-10-18 one happened to be complete, which is luck, not a method. The
 * copy is made with SQLite's own `VACUUM INTO` (`History.backupTo`), which
 * writes a consistent, compacted database whatever the WAL holds.
 *
 * The daemon does it, rather than a systemd timer: a 28 KB file does not earn
 * a unit of its own to install and watch, and the daemon is the one process
 * that always has the database open. `pnpm checkup` reads the newest copy back,
 * because a backup nobody has restored is a hope, not a backup.
 */

/** A new copy once the newest is this old. */
export const BACKUP_EVERY_MS = 7 * 24 * 60 * 60_000;
/** How many copies are kept; older ones are removed after each new one. */
export const BACKUPS_KEPT = 4;
/** How often the daemon asks whether one is due. */
export const BACKUP_CHECK_MS = 6 * 60 * 60_000;

/** Only files this module wrote: anything else in the directory is left alone. */
const NAME = /^history-(\d{4})-(\d{2})-(\d{2})\.db$/;

/** `history-2026-10-18.db`, by the local date. */
export function backupName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `history-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.db`;
}

/** Our copies among `files`, newest first. The names sort by date. */
export function backups(files: string[]): string[] {
  return files.filter((f) => NAME.test(f)).sort().reverse();
}

/** Whether a new copy is due: none yet, or the newest dates from a week ago or more. */
export function backupDue(files: string[], now: Date): boolean {
  const newest = backups(files)[0];
  if (!newest) return true;
  const [, y, m, d] = NAME.exec(newest)!;
  const taken = new Date(Number(y), Number(m) - 1, Number(d)).getTime();
  return now.getTime() - taken >= BACKUP_EVERY_MS;
}

/** The copies to remove so that only the newest `BACKUPS_KEPT` remain. */
export function backupsToPrune(files: string[]): string[] {
  return backups(files).slice(BACKUPS_KEPT);
}

/**
 * Make a copy if one is due, then prune. Returns the new copy's path, or null
 * when none was due. Throws, and the caller logs: a failing backup must be seen.
 */
export async function backupIfDue(
  directory: string,
  write: (path: string) => void,
  now = new Date(),
): Promise<string | null> {
  await mkdir(directory, { recursive: true });
  const files = await readdir(directory);
  if (!backupDue(files, now)) return null;
  const name = backupName(now);
  // VACUUM INTO refuses an existing file; today's copy already being there
  // means it is not due after all.
  if (files.includes(name)) return null;
  const path = join(directory, name);
  write(path);
  for (const old of backupsToPrune([...files, name])) await rm(join(directory, old), { force: true });
  return path;
}
