import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { backupDue, backupIfDue, backupName, backups, backupsToPrune } from "./backup.ts";
import { History } from "./history.ts";

const OCT_18 = new Date(2026, 9, 18, 15, 0);

test("copies are named by local date and only ours are counted, newest first", () => {
  assert.equal(backupName(OCT_18), "history-2026-10-18.db");
  assert.deepEqual(
    backups(["history.db", "history-2026-10-04.db", "history.db.bak-2026-10-17", "history-2026-10-11.db", "notes.txt"]),
    ["history-2026-10-11.db", "history-2026-10-04.db"],
  );
});

test("a copy is due with none yet, or once the newest is a week old", () => {
  assert.equal(backupDue([], OCT_18), true);
  assert.equal(backupDue(["history-2026-10-12.db"], OCT_18), false, "six days");
  assert.equal(backupDue(["history-2026-10-11.db"], OCT_18), true, "seven days");
  assert.equal(backupDue(["history.db.bak-2026-10-01"], OCT_18), true, "a hand-made copy is not ours");
});

test("only the four newest copies are kept", () => {
  const files = ["history-2026-09-13.db", "history-2026-09-20.db", "history-2026-09-27.db", "history-2026-10-04.db", "history-2026-10-11.db", "history.db"];
  assert.deepEqual(backupsToPrune(files), ["history-2026-09-13.db"]);
});

test("a real copy is written through the WAL, then the oldest is pruned", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ra-hud-backup-"));
  const db = join(dir, "history.db");
  const history = History.open(db);
  history.startSession({ gameId: 355, system: "super_nes", game: "Vault Quest", hardcore: true }, 1000);
  history.recordUnlock({ achievementId: 7, points: 5, hardcore: true }, 2000);

  const backupsDir = join(dir, "backups");
  await mkdir(backupsDir);
  for (const old of ["history-2026-09-13.db", "history-2026-09-20.db", "history-2026-09-27.db", "history-2026-10-04.db"]) {
    await writeFile(join(backupsDir, old), "");
  }
  const written = await backupIfDue(backupsDir, (path) => history.backupTo(path), OCT_18);
  assert.equal(written, join(backupsDir, "history-2026-10-18.db"));
  assert.deepEqual((await readdir(backupsDir)).sort(), [
    "history-2026-09-20.db", "history-2026-09-27.db", "history-2026-10-04.db", "history-2026-10-18.db",
  ]);
  assert.equal(await backupIfDue(backupsDir, () => assert.fail("not due"), OCT_18), null);

  // The copy holds what the open session wrote, WAL or not.
  const { DatabaseSync } = await import("node:sqlite");
  const copy = new DatabaseSync(written!, { readOnly: true });
  const row = copy.prepare("SELECT COUNT(*) AS n FROM unlock").get() as { n: number };
  copy.close();
  history.close();
  assert.equal(row.n, 1);
});
