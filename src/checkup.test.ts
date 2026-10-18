import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  checkBackup,
  countThrottled,
  checkDeployed,
  checkThrottling,
  checkWatchdog,
  countWatchdogTimeouts,
  checkCommandAnswers,
  checkEnvFile,
  checkRaReachable,
  checkRetroarchConfig,
  checkUnitCurrent,
  checkUnitNode,
  checkWritableDir,
  insideAny,
  nodeOfUnit,
  parseEnvFile,
  pickNodeVersion,
  renderUnit,
} from "./checkup.ts";

const INSTALLED = ["v22.23.2", "v24.19.0", "v24.22.0", "v26.12.0"];

test(".nvmrc picks the highest matching install", () => {
  strictEqual(pickNodeVersion("26", INSTALLED), "v26.12.0");
  strictEqual(pickNodeVersion("24", INSTALLED), "v24.22.0");
  strictEqual(pickNodeVersion("v24.19", INSTALLED), "v24.19.0");
  strictEqual(pickNodeVersion("2", INSTALLED), null);
  strictEqual(pickNodeVersion("lts/*", INSTALLED), null);
});

test("an installed unit is judged against the template rendered today", () => {
  const template = "ExecStart=@NODE@ @PROJECT@/src/main.ts\n";
  const rendered = renderUnit(template, { project: "/p", node: "/n/node", qs: "/qs" });
  strictEqual(rendered, "ExecStart=/n/node /p/src/main.ts\n");
  strictEqual(checkUnitCurrent("ra-hud.service", rendered, rendered).status, "ok");
  strictEqual(checkUnitCurrent("ra-hud.service", rendered, "ExecStart=/old/node /p/src/main.ts\n").status, "fail");
  strictEqual(checkUnitCurrent("ra-hud.service", rendered, null).status, "fail");
});

test("the daemon's Node is read from ExecStart, and a vanished one fails", () => {
  const unit = "[Service]\nExecStart=/home/u/.nvm/versions/node/v26.12.0/bin/node /p/src/main.ts\n";
  strictEqual(nodeOfUnit(unit), "/home/u/.nvm/versions/node/v26.12.0/bin/node");
  strictEqual(nodeOfUnit("ExecStart=/usr/bin/qs -p shell.qml"), null);

  strictEqual(checkUnitNode("/x/node", true, "v26.12.0", "26").status, "ok");
  strictEqual(checkUnitNode("/x/node", true, "v24.22.0", "26").status, "warn");
  strictEqual(checkUnitNode("/x/node", false, null, "26").status, "fail");
});

test("the env file is read the way systemd reads it", () => {
  deepStrictEqual(
    parseEnvFile('# comment\nRA_USERNAME=player\nRA_API_KEY="abc"\n\nBROKEN\nRA_X=\'y\'\n'),
    { RA_USERNAME: "player", RA_API_KEY: "abc", RA_X: "y" },
  );
});

test("the env file must exist, be private, and validate", () => {
  strictEqual(checkEnvFile("/e", null, null)[0]?.status, "fail");
  const loose = checkEnvFile("/e", 0o100644, []);
  strictEqual(loose[0]?.status, "warn");
  strictEqual(loose[1]?.status, "ok");
  const invalid = checkEnvFile("/e", 0o100600, ["RA_API_KEY: Invalid input"]);
  strictEqual(invalid[0]?.status, "ok");
  strictEqual(invalid[1]?.status, "fail");
});

test("RetroArch's settings each say what turning them off costs", () => {
  const all = new Map([
    ["network_cmd_enable", "true"],
    ["log_to_file", "true"],
    ["log_verbosity", "true"],
    ["cheevos_enable", "true"],
    ["cheevos_auto_screenshot", "true"],
  ]);
  deepStrictEqual(checkRetroarchConfig("/cfg", all).map((c) => c.status), ["ok", "ok", "ok", "ok"]);

  const noLog = new Map(all);
  noLog.set("log_verbosity", "false");
  deepStrictEqual(checkRetroarchConfig("/cfg", noLog).map((c) => c.status), ["ok", "warn", "ok", "ok"]);
  const noPictures = new Map(all);
  noPictures.set("cheevos_auto_screenshot", "false");
  // Optional: a missing picture is information, not a fault.
  strictEqual(checkRetroarchConfig("/cfg", noPictures)[3]?.status, "info");

  strictEqual(checkRetroarchConfig(null, null)[0]?.status, "warn");
});

test("a closed RetroArch is not a failure, a silent running one is a warning", () => {
  strictEqual(checkCommandAnswers(false, null).status, "info");
  strictEqual(checkCommandAnswers(true, null).status, "warn");
  strictEqual(checkCommandAnswers(true, { kind: "menu" }).status, "ok");
});

test("a rejected key points at the key", () => {
  strictEqual(checkRaReachable(null, "player").status, "ok");
  const rejected = checkRaReachable("HTTP 401 Unauthenticated", null);
  strictEqual(rejected.status, "fail");
  strictEqual(rejected.fix, "check RA_API_KEY and RA_USERNAME");
});

test("a directory outside the sandbox fails even when it is writable from here", () => {
  const roots = ["/home/u/.local/state/ra-hud", "/home/u/.cache/ra-hud"];
  strictEqual(insideAny("/home/u/.cache/ra-hud/media", roots), true);
  strictEqual(insideAny("/home/u/.cache/ra-hud-other", roots), false);
  strictEqual(checkWritableDir("media", "/home/u/.cache/ra-hud/media", true, roots).status, "ok");
  strictEqual(checkWritableDir("media", "/home/u/Pictures/ra", true, roots).status, "fail");
  strictEqual(checkWritableDir("media", "/home/u/.cache/ra-hud/media", false, roots).status, "fail");
});

test("a session-log copy is judged by reading it back", () => {
  strictEqual(checkBackup(false, null, null).status, "info");
  strictEqual(checkBackup(true, null, null).status, "warn", "none yet");
  strictEqual(checkBackup(true, null, "file is not a database").status, "fail");
  const good = { name: "history-2026-10-18.db", ageDays: 2, integrity: "ok", sessions: 33 };
  deepStrictEqual(checkBackup(true, good, null), {
    name: "session log backup",
    status: "ok",
    detail: "history-2026-10-18.db: 33 sessions, intact, 2 day(s) old",
  });
  strictEqual(checkBackup(true, { ...good, integrity: "row 3 missing from index" }, null).status, "fail");
  strictEqual(checkBackup(true, { ...good, ageDays: 20 }, null).status, "warn", "the daemon stopped making them");
});

test("throttling is judged on the journal's last day", () => {
  strictEqual(checkThrottling(null).status, "info");
  strictEqual(checkThrottling(0).status, "ok");
  strictEqual(checkThrottling(1).status, "info", "one is a blip the backoff absorbs");
  strictEqual(checkThrottling(4).status, "warn");
});

test("the deployed release is judged against main", () => {
  strictEqual(checkDeployed(null, "abc1234def").status, "fail");
  strictEqual(checkDeployed("abc1234def", "abc1234def").status, "ok");
  strictEqual(checkDeployed("abc1234def", "fff9999aaa").status, "info", "behind between a push and a deploy");
  strictEqual(checkDeployed("abc1234def", null).status, "ok", "main unknown offline: nothing to compare");
});

test("429s are counted from events, and from the old text lines only", () => {
  const lines = [
    '<4>{"t":"2026-10-18T20:00:00.000Z","level":"warn","event":"ra.throttled","msg":"RetroAchievements answered 429 to API_GetUserProgress","endpoint":"API_GetUserProgress"}',
    // The failure line that follows mentions the 429 as well: not a second one.
    '<4>{"t":"2026-10-18T20:00:00.001Z","level":"warn","event":"ra.failed","msg":"sentinel poll failed (1): HTTP 429 Too Many Requests; next try in 300 s"}',
    "2026-10-17T18:46:04.881Z leaderboard standings unavailable for game 355: HTTP 429 Too Many Requests for …",
    '{"t":"2026-10-18T20:01:00.000Z","level":"info","event":"state","msg":"state: …"}',
  ];
  strictEqual(countThrottled(lines), 2);
});

test("watchdog restarts are counted from systemd's lines, and any is worth a look", () => {
  const lines = [
    "ra-hud.service: Watchdog timeout (limit 1min)!",
    "ra-hud.service: Killing process 4242 (node) with signal SIGABRT.",
    '<6>{"t":"2026-10-18T20:01:00.000Z","level":"info","event":"start","msg":"ra-hud started: …"}',
  ];
  strictEqual(countWatchdogTimeouts(lines), 1);
  strictEqual(checkWatchdog(0).status, "ok");
  strictEqual(checkWatchdog(1).status, "warn");
  strictEqual(checkWatchdog(null).status, "info");
});
