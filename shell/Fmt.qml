pragma Singleton
import Quickshell

/** Presentation helpers shared by the panels. */
Singleton {
  /**
   * French number typography, in one place so the panel cannot mix styles.
   *
   * Thousands are grouped with a narrow no-break space (U+202F), the French
   * typographic norm, which also keeps "118 378" from breaking across a line.
   * Decimals take a comma, and a percent sign is set off by the same space.
   * Clocks are the one exception -- see `clock`.
   */
  readonly property string thin: "\u202f"

  /** 153970 -> "153 970". */
  function thousands(value) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, thin);
  }

  /** 15.6 -> "15,6"; as many decimals as the daemon published, no more. */
  function decimal(value) {
    if (value === null || value === undefined) return "";
    const [whole, fraction] = String(value).split(".");
    return thousands(whole) + (fraction !== undefined ? "," + fraction : "");
  }

  /** 15.6 -> "15,6 %". */
  function percent(value) {
    if (value === null || value === undefined) return "";
    return decimal(value) + thin + "%";
  }

  /**
   * Seconds as a coarse playtime: "42 min", "5 h 25".
   *
   * Deliberately blunt. These are medians drawn from a few dozen players, and
   * rendering one as "5 h 24 min 36 s" would dress a rough statistic up as a
   * measurement.
   */
  function playtime(seconds) {
    if (seconds === null || seconds === undefined) return "";
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + " min";
    const mm = String(minutes % 60);
    return Math.floor(minutes / 60) + " h " + (mm.length < 2 ? "0" + mm : mm);
  }

  /**
   * How an attempt sits against the others made this session.
   *
   * Nothing is claimed from a single attempt: one result is the figure already
   * on the row, and calling it a record would dress the first try of the evening
   * up as an achievement. The median needs two.
   */
  function attemptNote(attempts, bestMs, medianMs, bestAllMs) {
    if (!attempts || attempts < 2) return "";
    let line = attempts + " essais";
    if (bestMs !== null && bestMs !== undefined) line += " · record " + clock(bestMs);
    if (medianMs !== null && medianMs !== undefined) line += " · médiane " + clock(medianMs);
    // An earlier evening was better than anything tonight: worth knowing while
    // chasing it. Equal or absent says nothing the evening's record does not.
    if (bestAllMs !== null && bestAllMs !== undefined && bestAllMs !== bestMs)
      line += " · toutes soirées " + clock(bestAllMs);
    return line;
  }

  /**
   * Where a board stands: your best, your rank, the current #1.
   *
   * Every figure here is RA's own `FormattedScore`, passed straight through --
   * RA formats per board (`TIME` counts frames, `MILLISECS` counts hundredths)
   * and a second formatter that disagrees with the site in one corner is a bug
   * waiting to be written. See `mergeStandings` in src/leaderboards.ts.
   */
  function standing(s) {
    if (!s) return "";
    const bits = [];
    if (s.best) bits.push("record " + s.best + (s.rank ? " · #" + thousands(s.rank) : ""));
    if (s.top) bits.push("#1 " + s.top + (s.topUser ? " (" + s.topUser + ")" : ""));
    return bits.join("   ");
  }

  /**
   * Elapsed milliseconds as a leaderboard clock: "1:02.35", "1:04:09.20".
   *
   * Mirrors `formatValue` in src/leaderboards.ts, which is what renders the
   * exact figure once RetroArch logs the submitted value. The two must agree, or
   * a timer would visibly jump at the moment an attempt ends.
   *
   * The one place a decimal point survives the panel's French typography: it
   * is stopwatch notation, and RA's own records ("0:16.10") sit beside it on the
   * same row. "0:41,20" next to "0:41.20" would read as two different formats.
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
