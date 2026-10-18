import { execFile } from "node:child_process";

/**
 * Telling systemd the daemon is up, and still turning.
 *
 * The unit is `Type=notify` with `WatchdogSec=`: systemd waits for `READY=1`
 * before calling the start a success -- which is what `scripts/deploy.sh`
 * checks, instead of sleeping and hoping -- and restarts the daemon when
 * `WATCHDOG=1` stops arriving. `Restart=on-failure` alone only sees a process
 * that exits; a daemon alive but stuck (an event loop spinning, a promise that
 * never settles) kept the panel frozen until someone noticed.
 *
 * The messages go through `systemd-notify` rather than the socket itself: the
 * notify socket is a unix *datagram* socket, which Node's `dgram` cannot
 * address. `systemd-notify` waits until systemd has processed each message, so
 * a short-lived sender is still attributed to the unit (`NotifyAccess=all`).
 * Outside systemd -- `pnpm dev`, the tests -- `NOTIFY_SOCKET` is unset and
 * nothing is sent.
 */

/** How often the daemon says it is alive. `WatchdogSec=60` leaves two misses of slack. */
export const WATCHDOG_PING_MS = 20_000;

/**
 * A tick that has not finished in this long is stuck, not slow: Node's own
 * HTTP timeouts (300 s) would have ended any request it waited on.
 */
export const TICK_STALL_MS = 300_000;

export type Notifier = {
  /** Once, after the first tick: configuration, lock and history all held. */
  ready(): void;
  /** Every `WATCHDOG_PING_MS`, while ticks keep finishing. */
  alive(msSinceLastTick: number): void;
};

type Send = (args: string[]) => Promise<void>;

const systemdNotify: Send = (args) =>
  new Promise((resolve, reject) => {
    execFile("systemd-notify", args, (error) => (error ? reject(error) : resolve()));
  });

export function createNotifier(
  env: Record<string, string | undefined> = process.env,
  send: Send = systemdNotify,
  onError: (message: string) => void = () => {},
): Notifier {
  const enabled = Boolean(env.NOTIFY_SOCKET);
  let readySent = false;
  const fire = (args: string[]) => {
    if (!enabled) return;
    send(args).catch((error: unknown) => onError(`systemd-notify ${args.join(" ")}: ${String(error)}`));
  };
  return {
    ready() {
      if (readySent) return;
      readySent = true;
      fire(["--ready"]);
    },
    alive(msSinceLastTick) {
      // Silence on a stuck tick is the point: systemd restarts what stops pinging.
      if (msSinceLastTick >= TICK_STALL_MS) return;
      fire(["WATCHDOG=1"]);
    },
  };
}
