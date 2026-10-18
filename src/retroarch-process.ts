import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

/**
 * Whether the RetroArch on screen is a test launch rather than an evening of
 * play.
 *
 * Tools testing against the real RetroArch -- the alltp-tracker session, this
 * repo's own checks -- start it with `--appendconfig=<overrides>` so the
 * player's config, saves and states stay untouched (see the `retroarch` skill).
 * The player's own launcher never passes it (`RetroArch.AppImage %F`). A seed
 * test runs 20 to 30 minutes, well past the two-minute floor that keeps short
 * unknown sittings out of the log, so the flag is what tells them apart.
 *
 * Every RetroArch running has to be one: a test instance next to the player's
 * own must not drop the player's evening.
 */
export function isTestLaunch(cmdlines: readonly (readonly string[])[]): boolean {
  const retroarchs = cmdlines.filter((argv) => argv.length > 0 && /retroarch/i.test(basename(argv[0]!)));
  return retroarchs.length > 0 && retroarchs.every((argv) => argv.some((arg) => arg.startsWith("--appendconfig")));
}

/** `isTestLaunch` over the processes running now. False when /proc cannot be read. */
export async function retroarchIsTestLaunch(proc = "/proc"): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir(proc);
  } catch {
    return false;
  }
  const cmdlines = await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (pid) => {
        try {
          return (await readFile(join(proc, pid, "cmdline"), "utf8")).split("\0").filter((arg) => arg !== "");
        } catch {
          // Gone since the listing, or not ours to read.
          return [];
        }
      }),
  );
  return isTestLaunch(cmdlines);
}
