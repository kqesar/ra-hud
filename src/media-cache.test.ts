import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cacheRelativePath, openMediaCache } from "./media-cache.ts";

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ra-hud-media-"));
}

/**
 * The mapping is the sanitiser, not just a naming scheme: whatever it returns
 * is a path the daemon will write. `new URL()` normalises `..` away before the
 * parser sees it, so the guard that matters is the allowlist of prefixes RA
 * actually serves -- anything else creates no file at all.
 */
test("only RA's own media URLs map into the cache", () => {
  assert.equal(cacheRelativePath("https://media.retroachievements.org/Badge/129299.png"), "Badge/129299.png");
  assert.equal(cacheRelativePath("https://media.retroachievements.org/Images/022504.png"), "Images/022504.png");
  assert.equal(
    cacheRelativePath("https://static.retroachievements.org/assets/images/system/snes.png"),
    "assets/images/system/snes.png",
  );

  // Not RA.
  assert.equal(cacheRelativePath("https://example.com/Badge/1.png"), null);
  // Not TLS.
  assert.equal(cacheRelativePath("http://media.retroachievements.org/Badge/1.png"), null);
  // Not an image.
  assert.equal(cacheRelativePath("https://media.retroachievements.org/Badge/1.php"), null);
  // Normalised to /etc/passwd.png, which is not a prefix RA serves.
  assert.equal(cacheRelativePath("https://media.retroachievements.org/../../etc/passwd.png"), null);
  // A prefix RA does not serve artwork under.
  assert.equal(cacheRelativePath("https://media.retroachievements.org/tmp/evil.png"), null);
  // An encoded separator must not sneak a segment past the check.
  assert.equal(cacheRelativePath("https://media.retroachievements.org/Badge/..%2F..%2Fx.png"), null);
  assert.equal(cacheRelativePath("https://media.retroachievements.org/"), null);
  assert.equal(cacheRelativePath("not a url"), null);
});

test("a URL with no local copy is handed back untouched", async () => {
  const dir = await scratch();
  const cache = await openMediaCache(dir);
  const remote = "https://media.retroachievements.org/Badge/129299.png";

  assert.equal(cache.localise(remote), remote);
  assert.equal(cache.localise(null), null);
});

test("a cached file is served as a file:// URL", async () => {
  const dir = await scratch();
  await mkdir(join(dir, "Badge"), { recursive: true });
  await writeFile(join(dir, "Badge", "129299.png"), "not really a png");

  const cache = await openMediaCache(dir);
  const localised = cache.localise("https://media.retroachievements.org/Badge/129299.png");

  assert.ok(localised?.startsWith("file://"), `expected a file URL, got ${localised}`);
  assert.ok(localised?.endsWith("/Badge/129299.png"));
  assert.equal(cache.size(), 1);
});

/**
 * A badge id is immutable, so age is the only reason to refetch one. An avatar
 * is not: it lives at a stable path and its owner can replace it, which is the
 * whole reason the two have different clocks.
 */
test("avatars age out long before badges do", async () => {
  const dir = await scratch();
  await mkdir(join(dir, "Badge"), { recursive: true });
  await mkdir(join(dir, "UserPic"), { recursive: true });
  await writeFile(join(dir, "Badge", "1.png"), "x");
  await writeFile(join(dir, "UserPic", "player.png"), "x");

  // Thirty days old: past the avatar TTL, nowhere near the badge one.
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60_000);
  await utimes(join(dir, "Badge", "1.png"), thirtyDaysAgo, thirtyDaysAgo);
  await utimes(join(dir, "UserPic", "player.png"), thirtyDaysAgo, thirtyDaysAgo);

  const cache = await openMediaCache(dir);

  assert.ok(cache.localise("https://media.retroachievements.org/Badge/1.png")?.startsWith("file://"));
  assert.equal(
    cache.localise("https://media.retroachievements.org/UserPic/player.png"),
    "https://media.retroachievements.org/UserPic/player.png",
  );
});

test("a file older than the ceiling is dropped at open", async () => {
  const dir = await scratch();
  await mkdir(join(dir, "Badge"), { recursive: true });
  await writeFile(join(dir, "Badge", "1.png"), "x");

  const ancient = new Date(Date.now() - 200 * 24 * 60 * 60_000);
  await utimes(join(dir, "Badge", "1.png"), ancient, ancient);

  const cache = await openMediaCache(dir);
  assert.equal(cache.size(), 0);
  await assert.rejects(() => readFile(join(dir, "Badge", "1.png")));
});

/**
 * Failure has to be free. If a download that fails were retried on every tick,
 * a single 404 badge would turn the cache into a permanent request loop against
 * RA -- which is worse than the network traffic it exists to remove.
 */
test("a download that fails is not retried, and the panel keeps the remote URL", async () => {
  const dir = await scratch();
  const cache = await openMediaCache(dir);
  const remote = "https://media.retroachievements.org/Badge/000000.png";

  let attempts = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    attempts += 1;
    return new Response(null, { status: 404, statusText: "Not Found" });
  }) as typeof fetch;

  try {
    await cache.prefetch([remote]);
    await cache.prefetch([remote]);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(attempts, 1, "a failed URL must be remembered, not retried every tick");
  assert.equal(cache.localise(remote), remote);
  assert.equal(cache.size(), 0);
});

test("a fetched badge lands on disk and is served locally afterwards", async () => {
  const dir = await scratch();
  const cache = await openMediaCache(dir);
  const remote = "https://media.retroachievements.org/Badge/129299.png";

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 })) as typeof fetch;

  try {
    await cache.prefetch([remote, null, undefined, "https://example.com/nope.png"]);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(cache.size(), 1);
  assert.deepEqual([...(await readFile(join(dir, "Badge", "129299.png")))], [137, 80, 78, 71]);
  assert.ok(cache.localise(remote)?.startsWith("file://"));
});

test("an implausibly large body is refused rather than written", async () => {
  const dir = await scratch();
  const cache = await openMediaCache(dir);
  const remote = "https://media.retroachievements.org/Badge/129299.png";

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(new Uint8Array(3 * 1024 * 1024), { status: 200 })) as typeof fetch;

  try {
    await cache.prefetch([remote]);
  } finally {
    globalThis.fetch = realFetch;
  }

  assert.equal(cache.size(), 0);
  assert.equal(cache.localise(remote), remote);
});
