pragma Singleton
import Quickshell

/** Presentation helpers shared by the panels. */
Singleton {
  /** 153970 -> "153,970", matching how RA writes ranks. */
  function thousands(value) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  /**
   * Elapsed milliseconds as a leaderboard clock: "1:02.35", "1:04:09.20".
   *
   * Mirrors `formatValue` in src/leaderboards.ts, which is what renders the
   * exact figure once RetroArch logs the submitted value. The two must agree, or
   * a timer would visibly jump at the moment an attempt ends.
   */
  function clock(milliseconds) {
    const total = Math.max(0, milliseconds) / 1000;
    const minutes = Math.floor(total / 60);
    const rest = (total - minutes * 60).toFixed(2);
    const padded = rest.length < 5 ? "0" + rest : rest;
    if (minutes < 60) return minutes + ":" + padded;
    const mm = String(minutes % 60);
    return Math.floor(minutes / 60) + ":" + (mm.length < 2 ? "0" + mm : mm) + ":" + padded;
  }
}
