import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { GAME_ID } from "./fake-ra.ts";
import { startHarness } from "./harness.ts";

/**
 * Which sittings reach the session log. The short unknown-ROM case is in
 * `daemon.e2e.ts`; this one is a tool's test launch, which a real game and a
 * full set do not make an evening of play.
 */

test("a RetroArch started with --appendconfig shows the panel but records nothing", async () => {
  const appImage = "/home/player/Applications/RetroArch.AppImage";
  const h = await startHarness({
    processes: [
      [appImage, "-L", "core.so", "--appendconfig=/tmp/tool/ra-test.cfg", "/roms/Vault Quest (World).sfc"],
      ["/usr/bin/zsh", "-c", "sleep 1"],
    ],
  });
  try {
    await h.until("game", (s) => s.game?.id === GAME_ID && s.achievements.length >= 4);
    await h.untilLogged("(test launch, not recorded)");
    await h.stop();
    await h.untilLogged("ran in a test launch (--appendconfig)");
    const db = new DatabaseSync(join(h.dir, "history.db"), { readOnly: true });
    const sessions = db.prepare("SELECT COUNT(*) AS n FROM session").get();
    db.close();
    assert.equal(sessions?.n, 0);
  } finally {
    await h.close();
  }
});
