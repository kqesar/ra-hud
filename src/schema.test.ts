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
const GUARD = /parsed\.schemaVersion === (\d+)/;

test("the QML panel accepts exactly the schema version the daemon writes", () => {
  const qml = readFileSync(new URL("../shell/HudState.qml", import.meta.url), "utf8");
  const match = GUARD.exec(qml);

  assert.ok(
    match,
    "shell/HudState.qml no longer guards on schemaVersion, or does so in a shape " +
      "this test cannot read. Either is worth knowing about.",
  );
  assert.equal(
    Number(match[1]),
    SCHEMA_VERSION,
    `shell/HudState.qml accepts schemaVersion ${match[1]} but src/state.ts writes ` +
      `${SCHEMA_VERSION}. Bump both together, or the panel blanks.`,
  );
});
