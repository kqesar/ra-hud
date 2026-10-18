import { readFile, stat } from "node:fs/promises";
import { z } from "zod";

/**
 * The panel's saved choices (`panel-prefs.json`, written by shell/Prefs.qml),
 * read by the daemon for one thing: the achievements pinned as the evening's
 * goal, which "À faire maintenant" puts first (src/next-step.ts).
 *
 * For the daemon this file is input from another process -- written by
 * whichever version of the panel is running, editable by hand, caught half
 * written -- so it is validated at this boundary. Trusting its shape would
 * mean a `pinned` that is not a list of strings throwing inside the publish
 * path, on every tick. An invalid file is reported once and its pins ignored
 * until it changes; the suggestion then simply ranks without them.
 */

// A file written by a panel older than pins has no `pinned` at all: nothing
// pinned, not a fault (seen on the real file, 2026-10-18).
const prefsSchema = z.object({ pinned: z.array(z.string()).default([]) });

export class PanelPrefs {
  private readonly path: string;
  private readonly onInvalid: (message: string) => void;
  private mtimeMs = -1;
  private pinned: string[] = [];
  private reported = false;

  constructor(path: string, onInvalid: (message: string) => void) {
    this.path = path;
    this.onInvalid = onInvalid;
  }

  /** Re-read when the file has moved: one stat() otherwise. */
  async refresh(): Promise<void> {
    let mtimeMs: number;
    try {
      mtimeMs = (await stat(this.path)).mtimeMs;
    } catch {
      // No file yet: the panel writes it on its first run.
      this.mtimeMs = -1;
      this.pinned = [];
      return;
    }
    if (mtimeMs === this.mtimeMs) return;
    this.mtimeMs = mtimeMs;

    let raw: unknown = null;
    try {
      raw = JSON.parse(await readFile(this.path, "utf8"));
    } catch {
      // Unreadable or not JSON: the schema below says so.
    }
    const parsed = prefsSchema.safeParse(raw);
    if (!parsed.success) {
      this.pinned = [];
      if (!this.reported) {
        this.reported = true;
        this.onInvalid(`${this.path} is not what the panel writes; pins ignored until it changes`);
      }
      return;
    }
    this.reported = false;
    this.pinned = parsed.data.pinned;
  }

  /** The achievement ids pinned for this game; the panel keys them "gameId:achievementId". */
  pinnedFor(gameId: number): number[] {
    const prefix = `${gameId}:`;
    return this.pinned
      .filter((key) => key.startsWith(prefix))
      .map((key) => Number(key.slice(prefix.length)))
      .filter(Number.isInteger);
  }
}
