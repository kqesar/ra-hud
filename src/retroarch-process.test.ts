import { strictEqual } from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isTestLaunch, retroarchIsTestLaunch } from "./retroarch-process.ts";

const APPIMAGE = "/home/u/Applications/RetroArch.AppImage";
const player = [APPIMAGE, "/roms/alttpr/seed.sfc"];
const tool = [APPIMAGE, "-L", "core.so", "--appendconfig=/tmp/scratch/ra-test.cfg", "/roms/alttpr/seed.sfc"];

test("a RetroArch started with --appendconfig is a test launch", () => {
  strictEqual(isTestLaunch([tool, tool]), true, "an AppImage runs as two processes with one command line");
  strictEqual(isTestLaunch([["/usr/bin/retroarch", "--appendconfig", "/tmp/x.cfg"]]), true, "the flag and its value apart");
});

test("the player's own launch is not, nor is one running next to a test", () => {
  strictEqual(isTestLaunch([player]), false);
  strictEqual(isTestLaunch([tool, player]), false, "the player's evening is never dropped for a test beside it");
});

test("only RetroArch's own command line counts", () => {
  // The shell that started the test carries the whole command in its arguments.
  strictEqual(isTestLaunch([["/usr/bin/zsh", "-c", `${tool.join(" ")}`]]), false);
  strictEqual(isTestLaunch([]), false, "no RetroArch at all");
});

test("read from /proc, skipping what is not a process", async () => {
  const proc = await mkdtemp(join(tmpdir(), "ra-hud-proc-"));
  for (const [pid, argv] of [["100", tool], ["101", ["/usr/bin/zsh", "-c", "x"]]] as const) {
    await mkdir(join(proc, pid));
    await writeFile(join(proc, pid, "cmdline"), `${argv.join("\0")}\0`);
  }
  await mkdir(join(proc, "self"));
  await mkdir(join(proc, "102")); // gone before its cmdline was read
  strictEqual(await retroarchIsTestLaunch(proc), true);
  strictEqual(await retroarchIsTestLaunch(join(proc, "missing")), false);
});
