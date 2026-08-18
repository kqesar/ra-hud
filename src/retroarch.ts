import { readdir, readFile } from "node:fs/promises";
import { createSocket } from "node:dgram";

/**
 * What RetroArch is doing right now.
 *
 * The distinction that matters is "sitting in the menu" vs "a game is loaded":
 * the HUD must stay hidden in the menus, and the RA web API cannot tell us --
 * it only ever reports the *last* game, however long ago that was.
 */
export type RetroArchStatus =
  /** No RetroArch process at all. */
  | { kind: "absent" }
  /** Running, content loaded. */
  | { kind: "playing"; system: string; game: string; paused: boolean }
  /** Running, no content (main menu / contentless core). */
  | { kind: "menu" }
  /** Running, but the UDP command interface did not answer: we cannot tell. */
  | { kind: "unknown" };

const NEEDLE = "retroarch";

/**
 * Is a RetroArch process alive?
 *
 * Only argv[0]'s basename is examined, never the whole command line: matching
 * the full cmdline produces false positives from any unrelated process that
 * merely *mentions* RetroArch -- a shell running `pkill retroarch`, an editor
 * with retroarch.cfg open, this project's own tooling. That bug kept the HUD on
 * screen with RetroArch closed.
 *
 * Scanning /proc directly avoids forking `ps`; on a loop that runs for hours,
 * process spawns are the expensive part.
 */
export async function isRetroArchRunning(): Promise<boolean> {
  let entries: string[];
  try {
    entries = await readdir("/proc");
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8");
      const argv0 = cmdline.split("\0")[0];
      if (!argv0) continue;
      const basename = argv0.slice(argv0.lastIndexOf("/") + 1).toLowerCase();
      if (basename.includes(NEEDLE)) return true;
    } catch {
      // Process vanished between readdir and readFile, or permission denied.
      continue;
    }
  }

  return false;
}

/**
 * Ask RetroArch's UDP command interface what it is running.
 *
 * Requires `network_cmd_enable = "true"` in retroarch.cfg. Replies look like:
 *   GET_STATUS PLAYING super_nintendo,Legend of Zelda,crc32=abcd1234
 *   GET_STATUS PAUSED  super_nintendo,Legend of Zelda,crc32=abcd1234
 *   GET_STATUS CONTENTLESS
 *
 * Returns null when nothing answers in time, which is the normal case when the
 * command interface is disabled -- the caller then falls back to a heuristic.
 */
export function queryCommandInterface(
  port: number,
  timeoutMs = 400,
): Promise<RetroArchStatus | null> {
  return new Promise((resolve) => {
    const socket = createSocket("udp4");
    let settled = false;

    const finish = (value: RetroArchStatus | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    socket.on("error", () => finish(null));

    socket.on("message", (message) => {
      const reply = message.toString("utf8").trim();
      const body = reply.startsWith("GET_STATUS")
        ? reply.slice("GET_STATUS".length).trim()
        : reply;

      if (body.startsWith("CONTENTLESS")) {
        finish({ kind: "menu" });
        return;
      }

      const match = /^(PLAYING|PAUSED)\s+(.*)$/.exec(body);
      if (!match) {
        finish({ kind: "unknown" });
        return;
      }

      const [, state, rest] = match;
      const parts = (rest ?? "").split(",");
      finish({
        kind: "playing",
        system: parts[0]?.trim() ?? "",
        game: parts[1]?.trim() ?? "",
        paused: state === "PAUSED",
      });
    });

    socket.send("GET_STATUS", port, "127.0.0.1", (error) => {
      if (error) finish(null);
    });
  });
}

/**
 * Is anything listening on the command port?
 *
 * One small read of /proc/net/udp, versus a few hundred reads to walk every
 * process. This is the daemon's hot path -- it runs every two seconds forever --
 * and making it cheap is what lets the panel stay responsive without the
 * process costing ~1 % of a core around the clock.
 */
async function isCommandPortBound(port: number): Promise<boolean> {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");

  for (const file of ["/proc/net/udp", "/proc/net/udp6"]) {
    let content: string;
    try {
      content = await readFile(file, "utf8");
    } catch {
      continue;
    }

    for (const line of content.split("\n").slice(1)) {
      // Columns: sl local_address rem_address ...
      const local = line.trim().split(/\s+/)[1];
      if (local && local.split(":")[1] === hex) return true;
    }
  }

  return false;
}

/**
 * Re-scan /proc this often even when the port is unbound. The only case that
 * catches is RetroArch running with network_cmd_enable off, so it does not need
 * to be frequent -- and it is the expensive check.
 */
const PROC_RECHECK_MS = 15_000;
let lastProcCheck = 0;

export async function getStatus(port: number): Promise<RetroArchStatus> {
  // Cheapest question first: is the port even bound? When it is not, there is
  // no point creating a socket only to wait out the timeout.
  if (await isCommandPortBound(port)) {
    const answer = await queryCommandInterface(port);
    if (answer) return answer;
    // Bound but not answering: RetroArch is there, just busy or starting up.
    return { kind: "unknown" };
  }

  if (Date.now() - lastProcCheck < PROC_RECHECK_MS) return { kind: "absent" };

  lastProcCheck = Date.now();
  return (await isRetroArchRunning()) ? { kind: "unknown" } : { kind: "absent" };
}
