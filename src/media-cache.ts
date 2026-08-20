/**
 * A disk cache for RetroAchievements artwork.
 *
 * ## Why this exists
 *
 * Every image in the panel -- ~110 achievement badges per set, the box art, the
 * avatar, the console icons -- was an `https://media.retroachievements.org/...`
 * URL handed straight to a QML `Image`. Quickshell keeps no HTTP disk cache (its
 * cache directory holds a graphics pipeline cache and nothing else), so those
 * requests were reissued on every panel start, and every scroll through the list
 * waited on the network for badges it had already fetched an hour earlier.
 *
 * Worse, it made the panel depend on the CDN to draw at all: with RA
 * unreachable, the achievement list rendered as rows of empty squares even
 * though every byte of text was already on disk.
 *
 * So the daemon fetches them once, and publishes `file://` URLs instead. The QML
 * process then makes no network request of its own -- which was already true of
 * everything else it does.
 *
 * ## What makes this safe to cache aggressively
 *
 * RA's badge and image paths are content-addressed by id: `/Badge/129299.png` is
 * that badge forever, and a set revision publishes a *new* id rather than
 * changing an old one. So there is no revalidation to do and no `Cache-Control`
 * to honour -- the only reason to ever refetch is that we deleted the file.
 *
 * `/UserPic/<name>.png` is the exception: a user can change their avatar under a
 * stable path. That one gets a TTL.
 *
 * ## Failure is not an error
 *
 * A download that fails costs nothing: `localise` keeps returning the remote URL
 * and the panel behaves exactly as it did before this module existed. That is
 * why nothing here throws at the caller and why a failed URL is remembered --
 * retrying a 404 badge on every tick would be the only way this could become
 * expensive.
 */

import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Avatars live under a stable path and can change. Everything else cannot. */
const MUTABLE_PREFIX = "UserPic/";
const MUTABLE_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * Age at which a cached file is dropped at startup.
 *
 * This is age, not use: we never rewrite a cached file, so its mtime is its
 * download date and there is no cheap, portable "last read" to key off (`atime`
 * is `relatime` on every filesystem this runs on). A set you still play just
 * pays one ~1 MB refetch a quarter, which is the right trade for never growing
 * without bound.
 */
const MAX_AGE_MS = 90 * 24 * 60 * 60_000;

/** A badge is ~10 KB. Anything this large is a redirect to something unexpected. */
const MAX_BYTES = 2 * 1024 * 1024;

/** Bounded because these are ~110 requests to one host, issued in one burst. */
const CONCURRENCY = 4;

const FETCH_TIMEOUT_MS = 10_000;

export type MediaCache = {
  /**
   * The `file://` URL when the file is on disk, the original otherwise.
   *
   * Pure and synchronous by design: it sits in the publish path, which must
   * never wait on a download.
   */
  localise: (url: string | null) => string | null;
  /**
   * Fetch anything in `urls` that is not cached yet. Never throws, never blocks
   * the caller on a result -- await it only to keep test output ordered.
   */
  prefetch: (urls: readonly (string | null | undefined)[]) => Promise<void>;
  /** Cached files, for logging. */
  size: () => number;
};

/**
 * The path prefixes RA actually serves artwork under.
 *
 * An allowlist rather than a traversal check, deliberately. `new URL()` already
 * normalises `..` away before we ever see the path, so reasoning about escapes
 * would be reasoning about a hazard that does not reach here -- and reasoning is
 * exactly what stops being true when someone edits the parser. Naming the four
 * prefixes instead means a URL we do not recognise creates no file at all,
 * whatever it contains.
 */
const ALLOWED_PREFIXES = ["Badge/", "Images/", "UserPic/", "assets/"];

/**
 * Map an RA media URL onto a path inside the cache directory.
 *
 * Returns null for anything that is not RA artwork. This is the sanitiser as
 * well as the scope limit: whatever it returns, the daemon will write.
 */
export function cacheRelativePath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (
    parsed.hostname !== "media.retroachievements.org" &&
    parsed.hostname !== "static.retroachievements.org" &&
    parsed.hostname !== "retroachievements.org"
  ) {
    return null;
  }

  const segments = parsed.pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) return null;
  // Plain segments only: no hidden files, no separators smuggled in encoded.
  if (!segments.every((segment) => /^[A-Za-z0-9._-]+$/.test(segment))) return null;
  if (!/\.(png|jpe?g|gif|webp)$/i.test(segments[segments.length - 1]!)) return null;

  const relative = segments.join("/");
  if (!ALLOWED_PREFIXES.some((prefix) => relative.startsWith(prefix))) return null;

  return relative;
}

async function fetchToFile(url: string, destination: string): Promise<void> {
  const response = await fetch(url, {
    headers: { "User-Agent": "ra-hud/0.1 (personal pillarbox HUD)" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);

  const body = Buffer.from(await response.arrayBuffer());
  if (body.byteLength === 0) throw new Error("empty body");
  if (body.byteLength > MAX_BYTES) throw new Error(`${body.byteLength} bytes is not a badge`);

  await mkdir(dirname(destination), { recursive: true });
  // Same tmp + rename as the state file: the panel may be reading this path.
  const tmp = `${destination}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, destination);
}

/** Every file under `dir`, as paths relative to it. */
async function walk(dir: string, prefix = ""): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true });
  } catch {
    return [];
  }

  const found: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await walk(dir, relative)));
    else if (entry.isFile() && !entry.name.endsWith(".tmp")) found.push(relative);
  }
  return found;
}

/**
 * Open the cache, dropping what has aged out.
 *
 * The index is built once, here, from a single directory walk -- a few thousand
 * `stat`s at worst, on startup only. `localise` then answers from memory, which
 * is what lets it stay synchronous on the publish path.
 */
export async function openMediaCache(
  dir: string,
  log: (message: string) => void = () => {},
): Promise<MediaCache> {
  const present = new Set<string>();
  /** Attempted and failed this run. Never retried: a 404 badge stays a 404. */
  const failed = new Set<string>();
  let sweeping = false;

  const now = Date.now();
  let evicted = 0;

  for (const relative of await walk(dir)) {
    const full = join(dir, relative);
    try {
      const info = await stat(full);
      const ttl = relative.startsWith(MUTABLE_PREFIX) ? MUTABLE_TTL_MS : MAX_AGE_MS;
      if (now - info.mtimeMs > ttl) {
        await rm(full, { force: true });
        evicted += 1;
        continue;
      }
      present.add(relative);
    } catch {
      // Raced with something else, or unreadable. Treat it as absent.
    }
  }

  if (evicted > 0) log(`media cache: dropped ${evicted} stale file(s)`);

  return {
    localise(url) {
      if (!url) return url;
      const relative = cacheRelativePath(url);
      if (relative === null || !present.has(relative)) return url;
      return pathToFileURL(join(dir, relative)).href;
    },

    async prefetch(urls) {
      // One pass at a time. Without this, a tick arriving mid-download would
      // start a second burst against the same host for the same files.
      if (sweeping) return;

      const wanted = new Map<string, string>();
      for (const url of urls) {
        if (!url) continue;
        const relative = cacheRelativePath(url);
        if (relative === null) continue;
        if (present.has(relative) || failed.has(relative)) continue;
        wanted.set(relative, url);
      }
      if (wanted.size === 0) return;

      sweeping = true;
      const queue = [...wanted];
      let downloaded = 0;
      let errors = 0;
      let firstError = "";

      const worker = async (): Promise<void> => {
        for (;;) {
          const next = queue.pop();
          if (!next) return;
          const [relative, url] = next;
          try {
            await fetchToFile(url, join(dir, relative));
            present.add(relative);
            downloaded += 1;
          } catch (error) {
            failed.add(relative);
            errors += 1;
            if (!firstError) firstError = `${relative}: ${(error as Error).message}`;
          }
        }
      };

      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      sweeping = false;

      // One line per burst, not per file: a new game is ~110 downloads.
      if (downloaded > 0 || errors > 0) {
        log(
          `media cache: ${downloaded} file(s) fetched, ${present.size} held` +
            (errors > 0 ? `, ${errors} failed (${firstError})` : ""),
        );
      }
    },

    size: () => present.size,
  };
}
