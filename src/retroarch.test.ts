import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseStatusReply, SILENCE_GRACE_MS, statusDuringSilence } from "./retroarch.ts";

test("a name with commas survives whole", () => {
  assert.deepEqual(
    parseStatusReply(
      "GET_STATUS PLAYING super_nes,Legend of Zelda, The - A Link to the Past (USA),crc32=777aac2f\n",
    ),
    {
      kind: "playing",
      system: "super_nes",
      game: "Legend of Zelda, The - A Link to the Past (USA)",
      paused: false,
    },
  );
});

test("a seed named after its date is not cut at the date's comma", () => {
  const status = parseStatusReply(
    "GET_STATUS PAUSED super_nes,alttpr - Daily Challenge_ Oct 16, 2026_xY12,crc32=1a2b3c4d",
  );
  assert.equal(status.kind, "playing");
  if (status.kind !== "playing") return;
  assert.equal(status.game, "alttpr - Daily Challenge_ Oct 16, 2026_xY12");
  assert.equal(status.paused, true);
});

test("the checksum is optional", () => {
  const status = parseStatusReply("GET_STATUS PLAYING super_nes,Super Metroid (Japan, USA) (En,Ja)");
  assert.equal(status.kind, "playing");
  if (status.kind !== "playing") return;
  assert.equal(status.game, "Super Metroid (Japan, USA) (En,Ja)");
});

test("the menu and anything unreadable", () => {
  assert.deepEqual(parseStatusReply("GET_STATUS CONTENTLESS"), { kind: "menu" });
  assert.deepEqual(parseStatusReply("GET_STATUS SOMETHING_NEW"), { kind: "unknown" });
});

/**
 * RetroArch goes quiet for a couple of seconds while it shuts down, and while a
 * large load blocks its main loop. Neither is "unknown": the daemon used to
 * drop onto the rich presence heuristic there and flash the syncing placeholder.
 */
test("a short silence keeps meaning what RetroArch last said", () => {
  const playing = { kind: "playing", system: "super_nes", game: "Zelda", paused: false } as const;
  const last = { status: playing, at: 1_000 };
  assert.deepEqual(statusDuringSilence(last, 1_000 + 2_000), playing);
  assert.deepEqual(statusDuringSilence(last, 1_000 + SILENCE_GRACE_MS), playing);
});

test("a long silence, or one with nothing said before, is unknown", () => {
  const last = { status: { kind: "menu" } as const, at: 1_000 };
  assert.deepEqual(statusDuringSilence(last, 1_000 + SILENCE_GRACE_MS + 1), { kind: "unknown" });
  assert.deepEqual(statusDuringSilence(null, 5_000), { kind: "unknown" });
});
