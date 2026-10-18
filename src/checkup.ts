/**
 * The checks behind `pnpm checkup`, as pure functions of what was observed.
 *
 * Every pitfall here has cost real time on this project: a systemd unit that
 * still pointed at a Node nvm had replaced, an installed unit older than its
 * template (which fails silently, by denying the sandboxed daemon a directory),
 * a cache directory moved outside the sandbox, RetroArch's log switched off so
 * unlocks arrive a poll late. Each one is invisible from the panel. The script in
 * `scripts/checkup.ts` gathers the facts; this module only judges them, so every
 * verdict and every suggested fix is under test.
 */

import { isAbsolute, relative } from "node:path";
import type { RetroArchStatus } from "./retroarch.ts";
import { parseLogLine } from "./log.ts";

export type CheckStatus = "ok" | "info" | "warn" | "fail";

export type Check = {
  name: string;
  status: CheckStatus;
  detail: string;
  /** The exact thing to do about it, when there is one. */
  fix?: string;
};

/** The highest installed version matching an `.nvmrc` spec like `26` or `v26.12`. */
export function pickNodeVersion(spec: string, installed: string[]): string | null {
  const wanted = spec.trim().replace(/^v/, "");
  if (!/^\d+(\.\d+){0,2}$/.test(wanted)) return null;
  const parts = wanted.split(".");
  const matching = installed.filter((version) => {
    const have = version.replace(/^v/, "").split(".");
    return parts.every((part, index) => have[index] === part);
  });
  if (matching.length === 0) return null;
  const numeric = (v: string) => v.replace(/^v/, "").split(".").map(Number);
  matching.sort((a, b) => {
    const [x, y] = [numeric(a), numeric(b)];
    for (let i = 0; i < 3; i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  });
  return matching.at(-1) ?? null;
}

export function checkNvmrc(spec: string | null, picked: string | null): Check {
  const name = "Node pinned by .nvmrc";
  if (!spec) return { name, status: "warn", detail: "no .nvmrc in the project" };
  if (!picked) {
    return { name, status: "fail", detail: `Node ${spec} is not installed`, fix: `nvm install ${spec}` };
  }
  return { name, status: "ok", detail: `${spec} → ${picked}` };
}

/** The unit `install-service.sh` would write today, by the same substitutions. */
export function renderUnit(template: string, vars: { project: string; node: string; qs: string }): string {
  return template
    .replaceAll("@PROJECT@", vars.project)
    .replaceAll("@NODE@", vars.node)
    .replaceAll("@QS@", vars.qs);
}

export function checkUnitCurrent(unit: string, rendered: string, installed: string | null): Check {
  const name = `${unit} installed`;
  if (installed === null) {
    return { name, status: "fail", detail: "not installed", fix: "./scripts/install-service.sh" };
  }
  if (installed !== rendered) {
    return {
      name,
      status: "fail",
      // The README's warning, made checkable: a stale unit does not fail loudly.
      detail: "differs from what the template renders today",
      fix: "./scripts/install-service.sh && systemctl --user daemon-reload",
    };
  }
  return { name, status: "ok", detail: "matches its template" };
}

/** The node binary an installed unit runs, from its ExecStart line. */
export function nodeOfUnit(unit: string): string | null {
  const line = unit.split("\n").find((l) => l.startsWith("ExecStart="));
  if (!line) return null;
  const binary = line.slice("ExecStart=".length).trim().split(/\s+/)[0];
  return binary && binary.endsWith("/node") ? binary : null;
}

export function checkUnitNode(
  binary: string | null,
  exists: boolean,
  version: string | null,
  spec: string | null,
): Check {
  const name = "daemon's Node";
  if (!binary) return { name, status: "warn", detail: "could not read ExecStart" };
  if (!exists) {
    return {
      name,
      status: "fail",
      detail: `${binary} no longer exists (uninstalled by nvm?)`,
      fix: "./scripts/install-service.sh && systemctl --user restart ra-hud.service",
    };
  }
  const major = version?.replace(/^v/, "").split(".")[0];
  const wanted = spec?.trim().replace(/^v/, "").split(".")[0];
  if (major && wanted && major !== wanted) {
    return {
      name,
      status: "warn",
      detail: `runs Node ${version}, .nvmrc asks for ${spec}`,
      fix: "./scripts/install-service.sh && systemctl --user restart ra-hud.service",
    };
  }
  return { name, status: "ok", detail: version ?? binary };
}

export function checkServiceActive(unit: string, state: string): Check {
  const name = `${unit} running`;
  if (state === "active") return { name, status: "ok", detail: "active" };
  return {
    name,
    status: "fail",
    detail: state || "unknown",
    fix: `systemctl --user enable --now ${unit}; journalctl --user -u ${unit} -n 30`,
  };
}

/** `KEY=value` lines as systemd's EnvironmentFile reads them, quotes dropped. */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

export function checkEnvFile(path: string, mode: number | null, problems: string[] | null): Check[] {
  if (mode === null || problems === null) {
    return [{
      name: "daemon config",
      status: "fail",
      detail: `${path} is missing`,
      fix: `mkdir -p ~/.config/ra-hud && cp .env.example ${path} && chmod 600 ${path}`,
    }];
  }
  const checks: Check[] = [];
  const perms = mode & 0o777;
  checks.push(
    perms === 0o600
      ? { name: "daemon config permissions", status: "ok", detail: "600" }
      : {
          name: "daemon config permissions",
          status: "warn",
          // It holds the RA web API key.
          detail: `${perms.toString(8)}, holds the RA web API key`,
          fix: `chmod 600 ${path}`,
        },
  );
  checks.push(
    problems.length === 0
      ? { name: "daemon config values", status: "ok", detail: "valid" }
      : {
          name: "daemon config values",
          status: "fail",
          detail: problems.join("; "),
          fix: `$EDITOR ${path}   (see .env.example)`,
        },
  );
  return checks;
}

export const RETROARCH_KEYS = [
  "network_cmd_enable",
  "log_to_file",
  "log_verbosity",
  "cheevos_enable",
  "cheevos_auto_screenshot",
] as const;

/** RetroArch's side of the setup. Set through its menu: it rewrites the file on exit. */
export function checkRetroarchConfig(path: string | null, values: Map<string, string> | null): Check[] {
  if (!path || !values) {
    return [{
      name: "retroarch.cfg",
      status: "warn",
      detail: "not found in any standard layout",
      fix: "set RA_RETROARCH_CONFIG in ~/.config/ra-hud/env",
    }];
  }
  const on = (key: string) => values.get(key) === "true";
  const viaMenu = "change it in RetroArch's menu (it rewrites retroarch.cfg on exit)";
  return [
    on("network_cmd_enable")
      ? { name: "command interface", status: "ok", detail: "network_cmd_enable on" }
      : {
          name: "command interface",
          status: "warn",
          detail: "network_cmd_enable off: menu/game detection falls back to rich presence, minutes late",
          fix: `Settings → Network → Network Commands; ${viaMenu}`,
        },
    on("log_to_file") && on("log_verbosity")
      ? { name: "log tap", status: "ok", detail: "log_to_file and log_verbosity on" }
      : {
          name: "log tap",
          status: "warn",
          detail: "RetroArch is not logging to a file: unlocks arrive a poll late, unknown ROMs keep the panel syncing",
          fix: `Settings → Logging → Log to File and Logging Verbosity; ${viaMenu}`,
        },
    values.get("cheevos_enable") === "false"
      ? {
          name: "achievements",
          status: "warn",
          detail: "cheevos_enable off: the panel stays hidden",
          fix: `Settings → Achievements; ${viaMenu}`,
        }
      : { name: "achievements", status: "ok", detail: "enabled" },
    on("cheevos_auto_screenshot")
      ? { name: "unlock pictures", status: "ok", detail: "cheevos_auto_screenshot on" }
      : {
          name: "unlock pictures",
          status: "info",
          detail: "cheevos_auto_screenshot off: no picture beside the latest unlock or in the recap",
          fix: `Settings → Achievements → Automatic Screenshot; ${viaMenu}`,
        },
  ];
}

export function checkCommandAnswers(running: boolean, status: RetroArchStatus | null): Check {
  const name = "RetroArch answers";
  if (!running) return { name, status: "info", detail: "RetroArch is closed; not checked" };
  if (status) return { name, status: "ok", detail: `GET_STATUS → ${status.kind}` };
  return {
    name,
    status: "warn",
    detail: "RetroArch runs but GET_STATUS got no answer",
    fix: "check network_cmd_enable and network_cmd_port against RA_COMMAND_PORT",
  };
}

export function checkRaReachable(error: string | null, user: string | null): Check {
  const name = "RetroAchievements API";
  if (error === null) return { name, status: "ok", detail: `answers for ${user ?? "the configured user"}` };
  return {
    name,
    status: "fail",
    detail: error,
    fix: /401|unauth/i.test(error) ? "check RA_API_KEY and RA_USERNAME" : "check the network, then retry",
  };
}

/**
 * Whether a path is one the sandboxed unit may write: `ProtectHome=read-only`
 * plus `ReadWritePaths=%S/ra-hud %C/ra-hud`. A directory moved elsewhere works
 * from a shell and fails silently under systemd.
 */
export function insideAny(path: string, roots: string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

export function checkWritableDir(
  label: string,
  dir: string,
  writable: boolean,
  sandboxRoots: string[],
): Check {
  const name = `${label} directory`;
  if (!insideAny(dir, sandboxRoots)) {
    return {
      name,
      status: "fail",
      detail: `${dir} is outside the unit's ReadWritePaths; the daemon cannot write it under systemd`,
      fix: "keep it under ~/.local/state/ra-hud or ~/.cache/ra-hud, or extend ReadWritePaths",
    };
  }
  if (!writable) {
    return { name, status: "fail", detail: `${dir} is not writable`, fix: `mkdir -p ${dir}` };
  }
  return { name, status: "ok", detail: dir };
}

/** What the newest session-log copy read back as; null when there is none. */
export type BackupReading = { name: string; ageDays: number; integrity: string; sessions: number };

/**
 * Is the newest copy of the session log usable? Opened read-only and checked,
 * because a backup nobody has restored is a hope, not a backup.
 */
export function checkBackup(enabled: boolean, newest: BackupReading | null, error: string | null): Check {
  const name = "session log backup";
  if (!enabled) return { name, status: "info", detail: "session log is off (RA_HISTORY=false)" };
  if (error !== null) return { name, status: "fail", detail: `newest copy unreadable: ${error}` };
  if (newest === null) {
    return {
      name,
      status: "warn",
      detail: "no copy yet",
      fix: "systemctl --user restart ra-hud.service (it makes one at start)",
    };
  }
  if (newest.integrity !== "ok") {
    return { name, status: "fail", detail: `${newest.name}: integrity check says "${newest.integrity}"` };
  }
  const detail = `${newest.name}: ${newest.sessions} sessions, intact, ${newest.ageDays} day(s) old`;
  if (newest.ageDays > 14) {
    return { name, status: "warn", detail, fix: "a copy is made weekly while the daemon runs; is it running?" };
  }
  return { name, status: "ok", detail };
}

/**
 * Has RetroAchievements throttled the daemon lately? Counted from the journal's
 * last 24 hours ("HTTP 429" in a failure line), since the daemon's own budget
 * only lives in its memory. One is a blip the backoff absorbs; several mean
 * bursts worth looking at.
 */
export function checkThrottling(count: number | null): Check {
  const name = "RetroAchievements throttling";
  if (count === null) return { name, status: "info", detail: "journal not readable; not checked" };
  if (count === 0) return { name, status: "ok", detail: "no 429 in the last 24 h" };
  const detail = `${count} × 429 in the last 24 h`;
  if (count === 1) return { name, status: "info", detail: `${detail}; the backoff absorbs one` };
  return {
    name,
    status: "warn",
    detail,
    fix: "the dashboard's REQUÊTES RA shows which calls; see docs/polling.md (429 is a signal, not a blip)",
  };
}

/**
 * Which commit the services run, against origin/main. Behind is normal between
 * a push and a deploy, so it is information, not a fault; nothing deployed is.
 */
export function checkDeployed(deployed: string | null, main: string | null): Check {
  const name = "deployed release";
  if (deployed === null) {
    return { name, status: "fail", detail: "nothing deployed", fix: "./scripts/deploy.sh" };
  }
  if (main === null || deployed === main) return { name, status: "ok", detail: deployed.slice(0, 7) };
  return {
    name,
    status: "info",
    detail: `${deployed.slice(0, 7)}, main is at ${main.slice(0, 7)}`,
    fix: "./scripts/deploy.sh once CI is green",
  };
}

/**
 * Has systemd's watchdog restarted the daemon lately? Each one means it was
 * alive but stuck -- the event loop blocked, or a tick that never finished --
 * for a minute; see src/notify.ts. Counted from systemd's own lines in the
 * unit's journal over the last 24 hours.
 */
export function checkWatchdog(count: number | null): Check {
  const name = "watchdog restarts";
  if (count === null) return { name, status: "info", detail: "journal not readable; not checked" };
  if (count === 0) return { name, status: "ok", detail: "none in the last 24 h" };
  return {
    name,
    status: "warn",
    detail: `${count} in the last 24 h: the daemon stopped turning and systemd restarted it`,
    fix: 'journalctl --user -u ra-hud.service --since -24h | grep -B20 "Watchdog timeout"',
  };
}

/** systemd's "Watchdog timeout" lines in a stretch of the unit's journal. */
export function countWatchdogTimeouts(lines: string[]): number {
  return lines.filter((line) => /Watchdog timeout/.test(line)).length;
}

/**
 * RA's 429s in a stretch of the daemon's journal: `ra.throttled` events, and,
 * for lines written before the journal turned JSON, the old text. A JSON line
 * is never matched as text -- its failure message mentions the 429 too.
 */
export function countThrottled(lines: string[]): number {
  let count = 0;
  for (const line of lines) {
    const parsed = parseLogLine(line);
    if (parsed) {
      if (parsed.event === "ra.throttled") count += 1;
    } else if (/HTTP 429/.test(line)) {
      count += 1;
    }
  }
  return count;
}
