import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SCHEMA_VERSION } from "./state.ts";

/**
 * The panel and the daemon must agree on the state contract's version.
 *
 * `shell/HudState.qml` refuses a payload whose `schemaVersion` it does not
 * recognise, which is the right behaviour -- drawing a field that moved is worse
 * than drawing nothing. The failure mode is that forgetting to bump the QML side
 * blanks the entire HUD, silently, at the next restart: the daemon writes
 * version N, the panel wants N-1, and the only symptom is a warning on a console
 * nobody is watching.
 *
 * A comment on both sides asked people to remember. This asserts it instead.
 */
const GUARD = /parsed\.schemaVersion === (\d+)/g;

test("the QML panel accepts exactly the schema version the daemon writes", () => {
  const qml = readFileSync(new URL("../shell/HudState.qml", import.meta.url), "utf8");
  const versions = [...qml.matchAll(GUARD)].map((match) => Number(match[1]));

  assert.ok(
    versions.length > 0,
    "shell/HudState.qml no longer guards on schemaVersion, or does so in a shape " +
      "this test cannot read. Either is worth knowing about.",
  );

  for (const version of versions) {
    assert.equal(
      version,
      SCHEMA_VERSION,
      `shell/HudState.qml accepts schemaVersion ${version} but src/state.ts writes ` +
        `${SCHEMA_VERSION}. Bump both together, or the panel blanks.`,
    );
  }
});

/**
 * The daemon writes two files and the panel reads two files. A guard that only
 * covered one of them would let the other drift silently -- and a stale `live.json`
 * guard blanks the live half only, which looks like a broken memory read rather
 * than a version mismatch.
 */
test("both payloads are parsed through the same guarded path", () => {
  const qml = readFileSync(new URL("../shell/HudState.qml", import.meta.url), "utf8");

  for (const view of ["stateFile", "liveFile"]) {
    assert.match(
      qml,
      new RegExp(`onLoaded:\\s*root\\.\\w+\\s*=\\s*root\\.parsePayload\\(${view}\\.text\\(`),
      `shell/HudState.qml no longer routes ${view} through parsePayload, so its ` +
        "payload is no longer version-checked.",
    );
  }
});
