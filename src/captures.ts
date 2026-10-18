/**
 * The picture of an unlock, as RetroArch itself took it.
 *
 * With `cheevos_auto_screenshot` on, RetroArch saves a capture at the moment of
 * every unlock and names it after the achievement:
 *
 *   <screenshot_directory>/<content basename>-cheevo-<achievementId>.png
 *
 * The plan had been to send `SCREENSHOT` over UDP when the log announced an
 * unlock and claim whichever file appeared next -- correlation by timing, wrong
 * the moment two unlocks cascade or the player takes a capture of their own. The
 * id in the name makes the association exact, so the daemon only ever looks a
 * file up; it never asks for one. With the setting off there is simply no
 * picture.
 */

import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * Which file is this achievement's capture, among `files` (relative paths).
 *
 * One match is the answer. Several -- the same achievement earned on two ROM
 * names -- resolve to the one for the content loaded now; failing that, nothing,
 * because a picture of the wrong run is worse than none.
 */
export function pickCapture(
  files: string[],
  achievementId: number,
  content: string | null,
): string | null {
  const suffix = `-cheevo-${achievementId}.png`;
  const matches = files.filter((file) => {
    const name = basename(file);
    return name.endsWith(suffix) && name.length > suffix.length;
  });
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1 && content) {
    const exact = matches.filter((file) => basename(file) === `${content}${suffix}`);
    if (exact.length === 1) return exact[0]!;
  }
  return null;
}

/**
 * The capture files under RetroArch's screenshot directory, relative to it.
 *
 * One level of subdirectories when RetroArch sorts screenshots by content. An
 * unreadable directory is an empty list: a missing picture is not an error.
 */
export async function listCaptures(dir: string, byContent: boolean): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.includes("-cheevo-")) out.push(entry.name);
    else if (byContent && entry.isDirectory()) {
      try {
        for (const name of await readdir(join(dir, entry.name))) {
          if (name.includes("-cheevo-")) out.push(join(entry.name, name));
        }
      } catch {
        // One unreadable subdirectory costs its own pictures, nothing else.
      }
    }
  }
  return out;
}
