import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listCaptures, pickCapture } from "./captures.ts";

const ZELDA = "Legend of Zelda, The - A Link to the Past (USA)";

test("the capture is found by the id in its name", () => {
  const files = [`${ZELDA}-cheevo-2192.png`, `${ZELDA}-cheevo-2282.png`, "unrelated.png"];
  strictEqual(pickCapture(files, 2282, ZELDA), `${ZELDA}-cheevo-2282.png`);
  strictEqual(pickCapture(files, 9999, ZELDA), null);
});

test("an id that only prefixes another is not a match", () => {
  // -cheevo-22.png must not be taken for 2282, nor 2282 for 22.
  strictEqual(pickCapture([`${ZELDA}-cheevo-2282.png`], 22, ZELDA), null);
  strictEqual(pickCapture([`${ZELDA}-cheevo-22.png`], 2282, ZELDA), null);
});

test("two ROM names for one achievement resolve to the content loaded, or to nothing", () => {
  const files = [`${ZELDA}-cheevo-2192.png`, "Zelda no Densetsu (Japan)-cheevo-2192.png"];
  strictEqual(pickCapture(files, 2192, ZELDA), `${ZELDA}-cheevo-2192.png`);
  strictEqual(pickCapture(files, 2192, "Something else"), null);
  strictEqual(pickCapture(files, 2192, null), null);
});

test("captures sorted by content are found one level down", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ra-hud-captures-"));
  await writeFile(join(dir, `${ZELDA}-cheevo-1.png`), "");
  await writeFile(join(dir, "manual-screenshot.png"), "");
  await mkdir(join(dir, "Snes9x"));
  await writeFile(join(dir, "Snes9x", `${ZELDA}-cheevo-2.png`), "");

  deepStrictEqual((await listCaptures(dir, false)).sort(), [`${ZELDA}-cheevo-1.png`]);
  deepStrictEqual((await listCaptures(dir, true)).sort(), [
    `${ZELDA}-cheevo-1.png`,
    join("Snes9x", `${ZELDA}-cheevo-2.png`),
  ]);
  deepStrictEqual(await listCaptures(join(dir, "missing"), true), []);
});
