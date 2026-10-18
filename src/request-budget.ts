/**
 * How many requests the daemon sent RetroAchievements in the last hour, by
 * endpoint, and how many came back 429.
 *
 * RA publishes no rate limit and throttles readily (docs/polling.md): a 429 is
 * the daemon's main operational risk, and until now it was only visible after
 * the fact, in the journal. Every HTTP call to RA -- web API and Connect --
 * notes itself here; the daemon logs a summary once an hour and publishes a
 * snapshot for the dashboard.
 *
 * Bounded: only the last hour is kept, a few hundred entries at the daemon's
 * cadences.
 */

import { log } from "./log.ts";

const HOUR_MS = 60 * 60_000;

export type BudgetSnapshot = {
  /** Requests in the hour before `at`. */
  total: number;
  /** Most used first. */
  byEndpoint: { name: string; count: number }[];
  /** How many of them RA answered with 429. */
  throttled: number;
  /** When it was taken, ISO. */
  at: string;
};

export class RequestBudget {
  private entries: { at: number; name: string; throttled: boolean }[] = [];
  private readonly onThrottled: (name: string) => void;

  /** `onThrottled` hears of every 429, as it happens. */
  constructor(onThrottled: (name: string) => void = () => {}) {
    this.onThrottled = onThrottled;
  }

  /** One request went out; `status` is RA's HTTP answer, 0 when none came back. */
  note(name: string, status: number, now = Date.now()): void {
    this.entries.push({ at: now, name, throttled: status === 429 });
    this.prune(now);
    if (status === 429) this.onThrottled(name);
  }

  private prune(now: number): void {
    const since = now - HOUR_MS;
    let first = 0;
    while (first < this.entries.length && this.entries[first]!.at < since) first += 1;
    if (first > 0) this.entries = this.entries.slice(first);
  }

  /** The last hour, as of `now`. */
  snapshot(now = Date.now()): BudgetSnapshot {
    this.prune(now);
    const counts = new Map<string, number>();
    for (const entry of this.entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    return {
      total: this.entries.length,
      byEndpoint: [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      throttled: this.entries.filter((e) => e.throttled).length,
      at: new Date(now).toISOString(),
    };
  }
}

/**
 * The daemon's one budget: every RA call notes itself here, and every 429 is an
 * `ra.throttled` event in the journal -- what `pnpm checkup` counts.
 */
export const requestBudget = new RequestBudget((endpoint) =>
  log.warn("ra.throttled", `RetroAchievements answered 429 to ${endpoint}`, { endpoint }),
);

/** "API_GetUserSummary" from a web API URL; the path's last part, minus `.php`. */
export function endpointOf(url: string): string {
  const path = new URL(url).pathname;
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.php$/, "");
}

/** The hourly journal line: "RA, last hour: 75 requests (API_GetUserSummary 60, …), 0 × 429". */
export function budgetLine(snapshot: BudgetSnapshot): string {
  const top = snapshot.byEndpoint.slice(0, 5).map((e) => `${e.name} ${e.count}`).join(", ");
  return `RA, last hour: ${snapshot.total} requests${top ? ` (${top})` : ""}, ${snapshot.throttled} × 429`;
}
