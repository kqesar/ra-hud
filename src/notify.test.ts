import { deepStrictEqual } from "node:assert/strict";
import { test } from "node:test";
import { createNotifier, TICK_STALL_MS } from "./notify.ts";

function recorder(env: Record<string, string | undefined>) {
  const sent: string[][] = [];
  const notifier = createNotifier(env, async (args) => {
    sent.push(args);
  });
  return { sent, notifier };
}

const SYSTEMD = { NOTIFY_SOCKET: "/run/user/1000/systemd/notify" };

test("ready is said once, the watchdog as often as asked", () => {
  const { sent, notifier } = recorder(SYSTEMD);
  notifier.ready();
  notifier.alive(250);
  notifier.ready();
  notifier.alive(1_000);
  deepStrictEqual(sent, [["--ready"], ["WATCHDOG=1"], ["WATCHDOG=1"]]);
});

test("a stuck tick stops the pings, so systemd restarts the daemon", () => {
  const { sent, notifier } = recorder(SYSTEMD);
  notifier.alive(TICK_STALL_MS - 1);
  notifier.alive(TICK_STALL_MS);
  deepStrictEqual(sent, [["WATCHDOG=1"]]);
});

test("outside systemd nothing is sent", () => {
  const { sent, notifier } = recorder({});
  notifier.ready();
  notifier.alive(0);
  deepStrictEqual(sent, []);
});

test("a failed send is reported, not thrown", async () => {
  const errors: string[] = [];
  const notifier = createNotifier(SYSTEMD, async () => Promise.reject(new Error("EACCES")), (m) => errors.push(m));
  notifier.alive(0);
  await new Promise((resolve) => setImmediate(resolve));
  deepStrictEqual(errors, ["systemd-notify WATCHDOG=1: Error: EACCES"]);
});
