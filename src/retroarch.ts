import { readdir, readFile, stat } from "node:fs/promises";
import { createSocket } from "node:dgram";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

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

/** RetroArch's trailing checksum; absent on some launches (seen with `-L`). */
const CRC_FIELD = /,crc32=[0-9a-f]+$/i;

/**
 * Read one `GET_STATUS` reply:
 *   GET_STATUS PLAYING super_nes,Legend of Zelda, The - A Link to the Past (USA),crc32=abcd1234
 *   GET_STATUS PAUSED super_nes,Legend of Zelda, The - A Link to the Past (USA),crc32=abcd1234
 *   GET_STATUS CONTENTLESS
 *
 * The fields are comma-separated but the content name is not escaped, so the
 * name is everything between the first comma and the checksum. Splitting on
 * every comma -- the earlier parser -- reported `Legend of Zelda` for the
 * cartridge above and `alttpr - Daily Challenge_ Oct 16` for a seed whose name
 * carries a date, and that truncated name fed the title match and the session
 * log. A system id never holds a comma, which is what makes the first one safe.
 */
export function parseStatusReply(reply: string): RetroArchStatus {
  const trimmed = reply.trim();
  const body = trimmed.startsWith("GET_STATUS")
    ? trimmed.slice("GET_STATUS".length).trim()
    : trimmed;

  if (body.startsWith("CONTENTLESS")) return { kind: "menu" };

  const match = /^(PLAYING|PAUSED)\s+(.*)$/.exec(body);
  if (!match) return { kind: "unknown" };

  const [, state, rest = ""] = match;
  const comma = rest.indexOf(",");
  return {
    kind: "playing",
    system: (comma === -1 ? rest : rest.slice(0, comma)).trim(),
    game: comma === -1 ? "" : rest.slice(comma + 1).replace(CRC_FIELD, "").trim(),
    paused: state === "PAUSED",
  };
}

/**
 * Ask RetroArch's UDP command interface what it is running.
 *
 * Requires `network_cmd_enable = "true"` in retroarch.cfg; see
 * `parseStatusReply` for what comes back.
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
      finish(parseStatusReply(message.toString("utf8")));
    });

    // Bound to loopback before sending, as in core-memory.ts: an implicit bind
    // would listen on every interface for the reply.
    socket.bind(0, "127.0.0.1", () => {
      socket.send("GET_STATUS", port, "127.0.0.1", (error) => {
        if (error) finish(null);
      });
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

/**
 * How long a silent command interface keeps meaning what it last said.
 *
 * RetroArch stops answering for a couple of seconds while it shuts down, port
 * still bound, and while its main loop is busy -- loading a large ROM, say.
 * Reading that silence as `unknown` dropped the daemon onto the rich presence
 * heuristic, which on a fresh ping flashed the "syncing" placeholder just as
 * the game closed. Reading it as `absent` would be worse: a busy moment would
 * end the session and start a new one. Holding the last answer is right for
 * both, as long as the silence is short.
 */
export const SILENCE_GRACE_MS = 10_000;

export type LastAnswer = { status: RetroArchStatus; at: number };

/** What a bound but silent command interface means, given what it last said. */
export function statusDuringSilence(last: LastAnswer | null, now: number): RetroArchStatus {
  if (last && now - last.at <= SILENCE_GRACE_MS) return last.status;
  return { kind: "unknown" };
}

let lastAnswer: LastAnswer | null = null;

export async function getStatus(port: number): Promise<RetroArchStatus> {
  // Cheapest question first: is the port even bound? When it is not, there is
  // no point creating a socket only to wait out the timeout.
  if (await isCommandPortBound(port)) {
    const answer = await queryCommandInterface(port);
    if (answer) {
      lastAnswer = { status: answer, at: Date.now() };
      return answer;
    }
    // Bound but not answering: RetroArch is there, busy or on its way out.
    return statusDuringSilence(lastAnswer, Date.now());
  }

  // Unbound. RetroArch closes its command socket before its process exits, so an
  // answer moments ago means it is most likely on its way out: keep that answer
  // while the process lingers, checking the process every poll rather than every
  // 15 s so the exit itself still lands within one presence poll. Without this the
  // scan's "still running" read as `unknown`, with the same placeholder flash.
  const now = Date.now();
  if (lastAnswer && now - lastAnswer.at <= SILENCE_GRACE_MS) {
    lastProcCheck = now;
    if (await isRetroArchRunning()) return lastAnswer.status;
    lastAnswer = null;
    return { kind: "absent" };
  }

  lastAnswer = null;
  if (Date.now() - lastProcCheck < PROC_RECHECK_MS) return { kind: "absent" };

  lastProcCheck = Date.now();
  return (await isRetroArchRunning()) ? { kind: "unknown" } : { kind: "absent" };
}

/**
 * Which mode RetroAchievements is running in, per RetroArch's own config.
 *
 * The web API never reports the *session* mode -- only per-mode unlock counts --
 * so the previous heuristic ("any hardcore unlock exists => hardcore") called a
 * freshly started hardcore run softcore until its first unlock, and with it the
 * whole panel: rarity figures, the progress bar, the points line.
 *
 * `cheevos_hardcore_mode_enable` in retroarch.cfg answers it without the log
 * tap. Caveat worth knowing: RetroArch keeps the toggle in memory and only
 * writes the file on exit (with `config_save_on_exit`), so flipping the mode
 * mid-session is picked up at the next launch. With the log tap, the log's own
 * mode lines come first (`applyModeLines`, `sessionMode` in main.ts).
 */
const HARDCORE_KEY = "cheevos_hardcore_mode_enable";

/**
 * Where retroarch.cfg lives, in probe order: native install, Flatpak, then the
 * portable AppImage layout (which keeps its own HOME next to the image).
 */
export function retroarchConfigCandidates(home: string): string[] {
  return [
    `${home}/.config/retroarch/retroarch.cfg`,
    `${home}/.var/app/org.libretro.RetroArch/config/retroarch/retroarch.cfg`,
    `${home}/Applications/RetroArch.AppImage.home/.config/retroarch/retroarch.cfg`,
  ];
}

/** Keys read out of retroarch.cfg. Everything else in the file is ignored. */
const WANTED_KEYS = [
  HARDCORE_KEY,
  // Achievements switched off: rcheevos never runs, so there is nothing for the
  // panel to show. Same caveat as the mode -- the file lags a toggle made in the
  // menu until RetroArch exits.
  "cheevos_enable",
  "log_to_file",
  "log_to_file_timestamp",
  "log_dir",
  // RetroArch's own RetroAchievements credentials. The token is what lets us ask
  // the Connect API for the achievement logic the public web API only hashes.
  // It is a credential: it must never be logged, echoed or written to state.
  "cheevos_username",
  "cheevos_token",
  // RetroArch's own capture of every unlock, named after the achievement. See
  // `src/captures.ts`.
  "cheevos_auto_screenshot",
  "screenshot_directory",
  "sort_screenshots_by_content_enable",
] as const;

export type RetroarchSettings = {
  /** Session mode, or null when the key is absent or the file unreadable. */
  hardcore: boolean | null;
  /** Achievements on at all, or null when the key is absent or the file unreadable. */
  cheevosEnabled: boolean | null;
  /** RetroArch mirrors its log to a file only when this is on. */
  logToFile: boolean;
  /** One timestamped file per launch, instead of a fixed `retroarch.log`. */
  logTimestamped: boolean;
  /** Directory the log lands in, `~` already expanded. Null if undeterminable. */
  logDir: string | null;
  /** RetroArch's RA account name, when it is logged in. */
  cheevosUsername: string | null;
  /** RetroArch saves a capture of every unlock (`cheevos_auto_screenshot`). */
  autoScreenshot: boolean;
  /** Where screenshots land, `~` expanded. Null when RetroArch uses its default. */
  screenshotDir: string | null;
  /** Screenshots sorted into one subdirectory per content. */
  screenshotsByContent: boolean;
  /**
   * RetroArch's Connect token. SECRET -- never log it, never publish it in
   * `state.json`, never put it in a URL. See `src/ra-connect.ts`.
   */
  cheevosToken: string | null;
};

const UNKNOWN_SETTINGS: RetroarchSettings = {
  hardcore: null,
  cheevosEnabled: null,
  logToFile: false,
  logTimestamped: false,
  logDir: null,
  cheevosUsername: null,
  cheevosToken: null,
  autoScreenshot: false,
  screenshotDir: null,
  screenshotsByContent: false,
};

let resolvedConfigPath: string | null = null;
let configMtimeMs = -1;
let cachedSettings: RetroarchSettings = UNKNOWN_SETTINGS;

/**
 * RetroArch's own HOME, which is what it expands a leading `~` against.
 *
 * It is not necessarily the user's: the portable AppImage layout keeps a private
 * home next to the image, so `log_dir = "~/.config/retroarch/logs"` resolves
 * inside `RetroArch.AppImage.home`, not inside `$HOME`. Recover it from the
 * config path we actually found rather than assuming `homedir()`.
 */
function retroarchHome(configPath: string, fallback: string): string {
  const marker = "/.config/retroarch/retroarch.cfg";
  return configPath.endsWith(marker) ? configPath.slice(0, -marker.length) : fallback;
}

function asBool(value: string | undefined): boolean {
  return value === "true";
}

/** A tri-state read: an absent key is "do not know", not "false". */
function asOptionalBool(value: string | undefined): boolean | null {
  return value === "true" ? true : value === "false" ? false : null;
}

/**
 * The values of `keys` in a retroarch.cfg, unquoted; absent keys are absent.
 *
 * One pass over the file for every key at once: the config is ~4000 lines and a
 * regex per key would walk it once per key.
 */
export function readCfgValues(content: string, keys: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of content.split("\n")) {
    const match = /^\s*([a-z0-9_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (key && keys.includes(key)) values.set(key, value ?? "");
  }
  return values;
}

function parseSettings(content: string, configPath: string): RetroarchSettings {
  const values = readCfgValues(content, WANTED_KEYS);

  const home = retroarchHome(configPath, homedir());
  const configDir = dirname(configPath);
  /** A directory as RetroArch resolves it: `~` is its own home, relative is the config's. */
  const expand = (raw: string): string => {
    if (raw.startsWith("~/")) return join(home, raw.slice(2));
    if (isAbsolute(raw)) return raw;
    return join(configDir, raw);
  };
  const rawLogDir = values.get("log_dir")?.trim();
  // RetroArch's own default when the key is empty.
  const logDir = rawLogDir ? expand(rawLogDir) : join(configDir, "logs");
  // "default" puts screenshots next to the content, which is not a place this
  // daemon can know; no directory then means no capture to look up.
  const rawShots = values.get("screenshot_directory")?.trim();
  const screenshotDir = rawShots && rawShots !== "default" ? expand(rawShots) : null;

  return {
    hardcore: asOptionalBool(values.get(HARDCORE_KEY)),
    cheevosEnabled: asOptionalBool(values.get("cheevos_enable")),
    logToFile: asBool(values.get("log_to_file")),
    logTimestamped: asBool(values.get("log_to_file_timestamp")),
    logDir,
    cheevosUsername: values.get("cheevos_username")?.trim() || null,
    cheevosToken: values.get("cheevos_token")?.trim() || null,
    autoScreenshot: asBool(values.get("cheevos_auto_screenshot")),
    screenshotDir,
    screenshotsByContent: asBool(values.get("sort_screenshots_by_content_enable")),
  };
}

/**
 * Read the settings ra-hud cares about, re-parsing only when the mtime moves.
 *
 * Called on the presence loop (every 2 s, forever), so the steady-state cost has
 * to be one `stat` -- not a read and four regexes.
 */
export async function readRetroarchSettings(
  candidates: string[],
): Promise<RetroarchSettings> {
  const paths = resolvedConfigPath ? [resolvedConfigPath] : candidates;

  for (const path of paths) {
    let mtimeMs: number;
    try {
      ({ mtimeMs } = await stat(path));
    } catch {
      // Missing, or a candidate for a layout this machine does not use.
      if (path === resolvedConfigPath) {
        // The file we had settled on vanished; fall back to probing again.
        resolvedConfigPath = null;
        configMtimeMs = -1;
      }
      continue;
    }

    resolvedConfigPath = path;
    if (mtimeMs === configMtimeMs) return cachedSettings;

    try {
      const content = await readFile(path, "utf8");
      configMtimeMs = mtimeMs;
      cachedSettings = parseSettings(content, path);
      return cachedSettings;
    } catch {
      return cachedSettings;
    }
  }

  return UNKNOWN_SETTINGS;
}
