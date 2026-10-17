import { strict as assert } from "node:assert";
import { test } from "node:test";
import { parseStatusReply } from "./retroarch.ts";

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
