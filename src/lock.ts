import { createServer } from "node:net";

/**
 * Single-instance guard.
 *
 * Two daemons writing the same state file interleave their writes and the panel
 * flickers between two views -- or worse, renders a half-updated shape. An
 * abstract-namespace UNIX socket is the cheapest reliable lock on Linux: it has
 * no filesystem presence, so it cannot be left stale by a kill -9, and the
 * kernel releases it the moment the process dies.
 */
export function acquireSingleInstanceLock(name: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    // A leading NUL selects the Linux abstract namespace.
    server.listen(`\0${name}`, () => {
      server.unref();
      resolve(() => server.close());
    });
    server.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(`another ${name} instance is already running on the same state file`));
      } else {
        reject(error);
      }
    });
  });
}
