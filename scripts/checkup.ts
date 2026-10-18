/**
 * Is this machine set up the way the daemon needs? One line per check, with the
 * exact fix for anything that is not.
 *
 *   pnpm checkup
 *
 * Not `pnpm doctor`: pnpm 12 has a built-in of that name, and a built-in wins
 * over a package script with the same name.
 *
 * Reads the same files the daemon and `install-service.sh` read, asks systemd and
 * RetroArch what they are doing, and makes one RA API call. Changes nothing. The
 * verdicts live in `src/checkup.ts`, where they are tested; this file only looks.
 */

import { execFileSync } from "node:child_process";
import { access, constants, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { envProblems, loadConfig } from "../src/config.ts";
import { backups } from "../src/backup.ts";
import {
  checkCommandAnswers,
  checkEnvFile,
  checkNvmrc,
  checkRaReachable,
  checkRetroarchConfig,
  checkServiceActive,
  checkUnitCurrent,
  checkUnitNode,
  checkWritableDir,
  checkBackup,
  checkThrottling,
  checkWatchdog,
  checkDeployed,
  countThrottled,
  countWatchdogTimeouts,
  type BackupReading,
  nodeOfUnit,
  parseEnvFile,
  pickNodeVersion,
  renderUnit,
  RETROARCH_KEYS,
  type Check,
} from "../src/checkup.ts";
import { fetchUserSummary } from "../src/ra-api.ts";
import { isRetroArchRunning, queryCommandInterface, readCfgValues } from "../src/retroarch.ts";

const PROJECT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** What the services run: the release `scripts/deploy.sh` last switched to. */
const DEPLOYED = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "ra-hud", "current");
const HOME = homedir();
const CONFIG_HOME = process.env.XDG_CONFIG_HOME ?? join(HOME, ".config");
const STATE_HOME = process.env.XDG_STATE_HOME ?? join(HOME, ".local", "state");
const CACHE_HOME = process.env.XDG_CACHE_HOME ?? join(HOME, ".cache");
const NVM_NODES = join(process.env.NVM_DIR ?? join(HOME, ".nvm"), "versions", "node");
const ENV_FILE = join(CONFIG_HOME, "ra-hud", "env");
const UNITS = ["ra-hud.service", "ra-hud-panel.service"];

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Writable now, or creatable: the nearest existing ancestor is writable. */
async function writable(dir: string): Promise<boolean> {
  for (let path = dir; ; path = dirname(path)) {
    try {
      await access(path, constants.W_OK);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    if (dirname(path) === path) return false;
  }
}

async function onPath(binary: string): Promise<string | null> {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir && (await exists(join(dir, binary)))) return join(dir, binary);
  }
  return null;
}

function systemctlIsActive(unit: string): string {
  try {
    return execFileSync("systemctl", ["--user", "is-active", unit], { encoding: "utf8" }).trim();
  } catch (error) {
    // is-active exits non-zero for anything but "active", and still prints the state.
    return String((error as { stdout?: string }).stdout ?? "").trim();
  }
}

const sections: [string, Check[]][] = [];

// Runtime and the systemd units.
const spec = (await readOrNull(join(PROJECT, ".nvmrc")))?.trim() || null;
const installed = await readdir(NVM_NODES).catch(() => [] as string[]);
const picked = spec ? pickNodeVersion(spec, installed) : null;
const nodeBin = picked ? join(NVM_NODES, picked, "bin", "node") : await onPath("node");
const qsBin = (await onPath("qs")) ?? "qs";

const unitChecks: Check[] = [];
for (const unit of UNITS) {
  const template = await readOrNull(join(PROJECT, "systemd", `${unit}.in`));
  const current = await readOrNull(join(CONFIG_HOME, "systemd", "user", unit));
  if (template && nodeBin) {
    // The units run the deployed release, not this tree; see scripts/deploy.sh.
    const rendered = renderUnit(template, { project: DEPLOYED, node: nodeBin, qs: qsBin });
    unitChecks.push(checkUnitCurrent(unit, rendered, current));
  }
  if (unit === "ra-hud.service" && current) {
    const binary = nodeOfUnit(current);
    const version = binary?.match(/\/(v\d+\.\d+\.\d+)\//)?.[1] ?? null;
    unitChecks.push(checkUnitNode(binary, binary ? await exists(binary) : false, version, spec));
  }
  unitChecks.push(checkServiceActive(unit, systemctlIsActive(unit)));
}
// Which commit the services run, against what main holds.
const deployedRevision = (await readOrNull(join(DEPLOYED, "REVISION")))?.trim() ?? null;
let mainRevision: string | null = null;
try {
  mainRevision = execFileSync("git", ["-C", PROJECT, "rev-parse", "origin/main"], { encoding: "utf8" }).trim();
} catch {
  mainRevision = null;
}
unitChecks.push(checkDeployed(deployedRevision, mainRevision));

// The daemon's journal over the last day: watchdog restarts here, 429s below.
let journalLines: string[] | null = null;
try {
  const journal = execFileSync("journalctl", ["--user", "-u", "ra-hud.service", "--since", "-24h", "--no-pager", "-o", "cat"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  journalLines = journal.split("\n");
} catch {
  journalLines = null;
}
unitChecks.push(checkWatchdog(journalLines && countWatchdogTimeouts(journalLines)));

sections.push(["Runtime and services", [checkNvmrc(spec, picked), ...unitChecks]]);

// The daemon's own configuration, read the way systemd hands it over.
const envText = await readOrNull(ENV_FILE);
const envMode = envText === null ? null : (await stat(ENV_FILE)).mode;
const fileEnv = envText === null ? null : parseEnvFile(envText);
const problems = fileEnv === null ? null : envProblems(fileEnv);
sections.push(["Daemon configuration", checkEnvFile(ENV_FILE, envMode, problems)]);

if (fileEnv && problems?.length === 0) {
  Object.assign(process.env, fileEnv);
  const config = loadConfig();

  // RetroArch's side.
  let cfgPath: string | null = null;
  for (const candidate of config.retroarchConfigPaths) {
    if (await exists(candidate)) {
      cfgPath = candidate;
      break;
    }
  }
  const cfgText = cfgPath ? await readOrNull(cfgPath) : null;
  const values = cfgText ? readCfgValues(cfgText, RETROARCH_KEYS) : null;
  const running = await isRetroArchRunning();
  const status = running ? await queryCommandInterface(config.commandPort) : null;
  sections.push([
    "RetroArch",
    [...checkRetroarchConfig(cfgPath, values), checkCommandAnswers(running, status)],
  ]);

  // One real API call.
  let raError: string | null = null;
  let raUser: string | null = null;
  try {
    const summary = await fetchUserSummary(config, AbortSignal.timeout(10_000));
    raUser = summary.User ?? config.username;
  } catch (error) {
    // Defence in depth: request errors are redacted at the source, but the key
    // must not reach a terminal by any route.
    raError = String(error instanceof Error ? error.message : error).replaceAll(config.apiKey, "***");
  }
  // RA's 429s over the last day, from the daemon's journal.
  const throttled = journalLines && countThrottled(journalLines);
  sections.push(["RetroAchievements", [checkRaReachable(raError, raUser), checkThrottling(throttled)]]);

  // Where the daemon writes, against what its sandbox allows.
  const roots = [join(STATE_HOME, "ra-hud"), join(CACHE_HOME, "ra-hud")];
  const dirs: [string, string][] = [
    ["state", dirname(config.statePath)],
    ["session log", dirname(config.historyPath)],
    ["patch cache", config.patchCacheDir],
    ["artwork cache", config.mediaCacheDir],
  ];
  const dirChecks: Check[] = [];
  for (const [label, dir] of dirs) {
    dirChecks.push(checkWritableDir(label, dir, await writable(dir), roots));
  }
  sections.push(["Directories", dirChecks]);

  // The newest session-log copy, read back rather than assumed (src/backup.ts).
  let newest: BackupReading | null = null;
  let backupError: string | null = null;
  if (config.history) {
    const dir = join(dirname(config.historyPath), "backups");
    const name = backups(await readdir(dir).catch(() => []))[0];
    if (name) {
      try {
        const copy = new DatabaseSync(join(dir, name), { readOnly: true });
        const integrity = (copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
        const sessions = Number((copy.prepare("SELECT COUNT(*) AS n FROM session").get() as { n: number }).n);
        copy.close();
        const ageDays = Math.floor((Date.now() - (await stat(join(dir, name))).mtimeMs) / 86_400_000);
        newest = { name, ageDays, integrity, sessions };
      } catch (error) {
        backupError = String(error instanceof Error ? error.message : error);
      }
    }
  }
  sections.push(["Session log", [checkBackup(config.history, newest, backupError)]]);
} else {
  sections.push(["RetroArch, RetroAchievements, directories", [
    { name: "skipped", status: "info", detail: "they need a valid daemon configuration first" },
  ]]);
}

const MARK = { ok: "✓", info: "·", warn: "!", fail: "✗" } as const;
let failures = 0;
for (const [title, checks] of sections) {
  console.log(`\n${title}`);
  for (const check of checks) {
    if (check.status === "fail") failures += 1;
    console.log(`  ${MARK[check.status]} ${check.name} — ${check.detail}`);
    if (check.fix && check.status !== "ok") console.log(`      → ${check.fix}`);
  }
}
console.log(failures === 0 ? "\nAll good.\n" : `\n${failures} problem(s) to fix.\n`);
process.exitCode = failures === 0 ? 0 : 1;
