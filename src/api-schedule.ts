/**
 * When each RA call may next go out, and how failures push them back.
 *
 * The daemon spends a request budget RA does not publish: three polled calls
 * (summary, the cheap counter "sentinel", the expensive game set) plus two lazy
 * ones (the library breakdown and the console icons). This holds their due
 * times, the shared backoff and the post-unlock burst. The clock is always a
 * parameter, so the curve that keeps the daemon off RA's rate limiter is tested
 * rather than trusted. See docs/polling.md.
 */

/** Ceiling of the ordinary exponential backoff. */
export const MAX_BACKOFF_MS = 10 * 60_000;
/** Floor applied when RA answers 429, regardless of how few failures preceded it. */
export const THROTTLED_BACKOFF_MS = 5 * 60_000;
/**
 * Unlocks arrive in clusters: one trigger often cascades into two or three.
 * After any unlock, run the sentinel hard for a while so the follow-ups land
 * without waiting out a full interval.
 */
export const BURST_SENTINEL_MS = 5_000;
export const BURST_DURATION_MS = 60_000;
/** The library breakdown barely moves; refresh it far more lazily. */
export const CONSOLES_POLL_MS = 5 * 60_000;
/** The console list is effectively static. */
export const CONSOLE_ICONS_POLL_MS = 24 * 60 * 60_000;

export class ApiSchedule {
  /** Due times, epoch ms. A task is due when `now >=` its time. */
  summaryAt = 0;
  sentinelAt = 0;
  gameSetAt = 0;
  consolesAt = 0;
  consoleIconsAt = 0;

  private failures = 0;
  private failing = false;
  private burstUntil = 0;
  private readonly pollIntervalMs: number;
  private readonly sentinelIntervalMs: number;

  constructor(pollIntervalMs: number, sentinelIntervalMs: number) {
    this.pollIntervalMs = pollIntervalMs;
    this.sentinelIntervalMs = sentinelIntervalMs;
  }

  /** Consecutive failures so far; 0 after any success. */
  get consecutiveFailures(): number {
    return this.failures;
  }

  /** RA did not answer last time: the panel says its data is stale. */
  get apiFailing(): boolean {
    return this.failing;
  }

  /**
   * Push every polled task out by the same backoff, and return the delay.
   *
   * A failure means RA is unreachable, not that one endpoint is unhappy, so all
   * three schedules move together rather than each retrying on its own and
   * multiplying the traffic against a server that is already struggling.
   *
   * A 429 is not a blip. RA publishes no rate limit and sends no `Retry-After`,
   * and it throttles readily -- a handful of daemon restarts inside a few
   * minutes is enough to earn one. Retrying that on the ordinary curve is what
   * turns a brief throttle into a sustained one, so it gets its own floor.
   */
  failed(throttled: boolean, now: number): number {
    this.failures += 1;
    this.failing = true;
    const delay = Math.max(
      throttled ? THROTTLED_BACKOFF_MS : 0,
      Math.min(this.pollIntervalMs * 2 ** (this.failures - 1), MAX_BACKOFF_MS),
    );
    const until = now + delay;
    this.summaryAt = Math.max(this.summaryAt, until);
    this.sentinelAt = Math.max(this.sentinelAt, until);
    this.gameSetAt = Math.max(this.gameSetAt, until);
    return delay;
  }

  succeeded(): void {
    this.failures = 0;
    this.failing = false;
  }

  /** Something unlocked: expect neighbours, so poll the counters hard for a while. */
  burst(now: number): void {
    this.burstUntil = now + BURST_DURATION_MS;
  }

  /** Interval between sentinel calls, tightened while unlocks are cascading. */
  sentinelInterval(now: number): number {
    return now < this.burstUntil
      ? Math.min(BURST_SENTINEL_MS, this.sentinelIntervalMs)
      : this.sentinelIntervalMs;
  }

  /**
   * New content: ask RA promptly instead of waiting out the current intervals,
   * and forget the previous game's burst. The failure count survives, so if RA
   * is still down the next failure continues the curve rather than restarting
   * it from one poll interval.
   */
  newContent(): void {
    this.summaryAt = 0;
    this.sentinelAt = 0;
    this.gameSetAt = 0;
    this.burstUntil = 0;
  }
}
