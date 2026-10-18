pragma Singleton
import Quickshell

/**
 * The panel's "now". The wall clock, except under `RA_HUD_NOW` (milliseconds
 * since the epoch), which freezes it: the visual tests (`pnpm visual`) render
 * a scenario written at that instant, so "il y a 3 min" reads the same every
 * run. Every time the panel reads goes through here; src/contract.test.ts
 * refuses a `Date.now()` anywhere else.
 */
Singleton {
  readonly property double frozen: {
    const raw = Number(Quickshell.env("RA_HUD_NOW"));
    return raw > 0 ? raw : 0;
  }

  function now() {
    return frozen > 0 ? frozen : Date.now();
  }
}
