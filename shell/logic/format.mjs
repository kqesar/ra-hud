/**
 * French number typography and the panel's other text formatting, in one place
 * so the panel cannot mix styles.
 *
 * Plain ES module with no QML in it: `Fmt.qml` re-exports it to the panel, and
 * `node --test` runs `format.test.mjs` against the very same code. Anything
 * that decides what a figure looks like belongs here, where it is tested.
 *
 * Thousands are grouped with a narrow no-break space (U+202F), the French
 * typographic norm, which also keeps "118 378" from breaking across a line.
 * Decimals take a comma, and a percent sign is set off by the same space.
 * Clocks are the one exception -- see `clock`.
 */

export const thin = " ";

/** 153970 -> "153 970". */
export function thousands(value) {
  if (value === null || value === undefined) return "";
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, thin);
}

/** 15.6 -> "15,6"; as many decimals as the daemon published, no more. */
export function decimal(value) {
  if (value === null || value === undefined) return "";
  const [whole, fraction] = String(value).split(".");
  return thousands(whole) + (fraction !== undefined ? "," + fraction : "");
}

/** 15.6 -> "15,6 %". */
export function percent(value) {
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
export function playtime(seconds) {
  if (seconds === null || seconds === undefined) return "";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + " min";
  return Math.floor(minutes / 60) + " h " + String(minutes % 60).padStart(2, "0");
}

/**
 * Elapsed milliseconds as a leaderboard clock: "1:02.35", "1:04:09.20".
 *
 * Mirrors `formatValue` in src/leaderboards.ts, which is what renders the
 * exact figure once RetroArch logs the submitted value. The two must agree, or
 * a timer would visibly jump at the moment an attempt ends.
 *
 * Counted in whole hundredths so a value rounding up carries into the minute:
 * 59 996 ms is "1:00.00", where rounding the seconds alone printed "0:60.00".
 * The daemon's formatter never meets that case (frames, hundredths and seconds
 * are whole numbers); a wall clock read at any millisecond does.
 *
 * The one place a decimal point survives the panel's French typography: it
 * is stopwatch notation, and RA's own records ("0:16.10") sit beside it on the
 * same row. "0:41,20" next to "0:41.20" would read as two different formats.
 */
export function clock(milliseconds) {
  const hundredths = Math.round(Math.max(0, milliseconds) / 10);
  const minutes = Math.floor(hundredths / 6000);
  const rest = hundredths - minutes * 6000;
  const seconds = String(Math.floor(rest / 100)).padStart(2, "0") + "." + String(rest % 100).padStart(2, "0");
  if (minutes < 60) return minutes + ":" + seconds;
  return Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0") + ":" + seconds;
}

/**
 * A figure marked as an approximation: "~10 h 08".
 *
 * The one place a "~" is written. A row once received a figure that already
 * carried one and printed "~~10 h 08"; a figure that is already marked stays
 * as it is.
 */
export function approximate(figure, exact) {
  const text = String(figure);
  return exact || text.startsWith("~") ? text : "~" + text;
}

/**
 * How long ago, coarsely: "à l'instant", "il y a 12 min", "il y a 3 h",
 * "il y a 3 j", "il y a 2 mois". Elapsed time, not calendar days: "hier" would
 * be wrong half the time for a sitting that ended 20 hours ago.
 */
export function ago(milliseconds) {
  const minutes = Math.floor(Math.max(0, milliseconds) / 60000);
  if (minutes < 1) return "à l'instant";
  if (minutes < 60) return "il y a " + minutes + " min";
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return "il y a " + hours + " h";
  const days = Math.floor(hours / 24);
  if (days < 30) return "il y a " + days + " j";
  return "il y a " + Math.floor(days / 30) + " mois";
}

/** The first place and a count for the rest: "Palais de l'Est +1". Almost always there is one. */
export function placeLabel(places) {
  if (!places || places.length === 0) return "";
  return places[0] + (places.length > 1 ? " +" + (places.length - 1) : "");
}

/**
 * How an attempt sits against the others made this session.
 *
 * Nothing is claimed from a single attempt: one result is the figure already
 * on the row, and calling it a record would dress the first try of the evening
 * up as an achievement. The median needs two.
 */
export function attemptNote(attempts, bestMs, medianMs, bestAllMs) {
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
export function standing(s) {
  if (!s) return "";
  const bits = [];
  if (s.best) bits.push("record " + s.best + (s.rank ? " · #" + thousands(s.rank) : ""));
  if (s.top) bits.push("#1 " + s.top + (s.topUser ? " (" + s.topUser + ")" : ""));
  return bits.join("   ");
}

/** "2 h 45 · 2 soirées · 12 succès · 145 pts": one period of the overview. */
export function periodLine(period) {
  if (!period || period.ms <= 0) return "rien de joué";
  let line = playtime(period.ms / 1000) + " · " + period.evenings + (period.evenings > 1 ? " soirées" : " soirée");
  if (period.unlocks > 0) line += " · " + period.unlocks + " succès · " + thousands(period.points) + " pts";
  return line;
}

/** "Vault Quest · 2 h 05 · 4 succès": one game's share of a period. */
export function periodGameLine(game) {
  return game.title + " · " + playtime(game.ms / 1000) + (game.unlocks > 0 ? " · " + game.unlocks + " succès" : "");
}

/** "83 requêtes · 0 × 429": the request budget's last hour. */
export function requestsLine(snapshot) {
  if (!snapshot) return "";
  return thousands(snapshot.total) + (snapshot.total > 1 ? " requêtes" : " requête") + " · " + snapshot.throttled + " × 429";
}

/** "GetUserSummary · 60": one endpoint's share, RA's name without its prefix. */
export function requestEndpointLine(entry) {
  return entry.name.replace(/^API_/, "") + " · " + thousands(entry.count);
}
