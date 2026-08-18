/**
 * One-shot diagnostic: dump the raw API_GetUserSummary payload so we can confirm
 * the real field shapes (image paths, achievement badges) instead of trusting
 * the docs. Run with: pnpm probe
 */
import { loadConfig } from "./config.ts";
import { buildSummaryUrl, redactUrl, userSummarySchema } from "./ra-api.ts";

const config = loadConfig();
const url = buildSummaryUrl(config);

console.error(`GET ${redactUrl(url)}`);

const response = await fetch(url, {
  headers: { "User-Agent": "ra-hud/0.1 (personal pillarbox HUD)" },
});

if (!response.ok) {
  console.error(`HTTP ${response.status} ${response.statusText}`);
  process.exit(1);
}

const body: unknown = await response.json();

// Show whether our schema holds against the live payload, then dump it.
const parsed = userSummarySchema.safeParse(body);
console.error(
  parsed.success
    ? "schema: OK"
    : `schema: FAILED -> ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
);

console.log(JSON.stringify(body, null, 2));
