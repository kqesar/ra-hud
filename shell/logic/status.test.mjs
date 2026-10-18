import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { degraded } from "./status.mjs";

const healthy = { logTap: true, detection: "command-interface" };
const labels = (data, live) => degraded(data, live).map(d => d.label);

test("nothing is degraded in the normal case", () => {
  deepStrictEqual(labels(healthy, { richPresenceSource: "local", richPresenceFallback: null }), []);
});

test("server rich presence is flagged only with a known reason", () => {
  deepStrictEqual(labels(healthy, { richPresenceSource: "server", richPresenceFallback: "no-memory" }),
                  ["présence enrichie ~2 min"]);
  // No reason means the server was the plan, not a fallback.
  deepStrictEqual(labels(healthy, { richPresenceSource: "server", richPresenceFallback: null }), []);
  deepStrictEqual(labels(healthy, { richPresenceSource: "server", richPresenceFallback: "something-new" }), []);
});

test("an unread log and the slow detection path are each named", () => {
  deepStrictEqual(labels({ logTap: false, detection: "rich-presence-freshness" }, null),
                  ["journal non lu", "détection lente"]);
});

test("every degradation explains itself", () => {
  const all = degraded({ logTap: false, detection: "rich-presence-freshness" },
                       { richPresenceSource: "server", richPresenceFallback: "distrusted" });
  deepStrictEqual(all.length, 3);
  for (const d of all) deepStrictEqual(d.detail.length > 20, true, d.label);
});
