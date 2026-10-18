/**
 * How the panel reads, orders and groups the achievement list.
 *
 * Plain ES module, imported by HudState.qml, AchievementPanel.qml and
 * Dashboard.qml, and tested by `achievements.test.mjs`. The bar and the
 * dashboard both sort by place; keeping the rule here is what stops them
 * disagreeing about which dungeon comes first.
 */

/** Earned in the mode being played: the rule every daemon-side block follows. */
export function earnedInMode(a, hardcore) {
  return a.unlocked === true && (!hardcore || a.hardcore === true);
}

/** The unlock rate of `a` for the mode being played, or null when unknown. */
export function rarityOf(a, hardcore) {
  if (!a) return null;
  const value = hardcore ? a.rarityHardcorePct : a.rarityPct;
  return value === undefined ? null : value;
}

/**
 * Whether `a` passes the set filter: "" lets everything through, "core" only
 * the core set's rows, any other value the rows of the subset with that title.
 */
export function inSet(a, setFilter) {
  if (setFilter === "") return true;
  if (setFilter === "core") return !a.set;
  return a.set === setFilter;
}

/**
 * The set filter that applies to this game: the saved one while this game has
 * the subset it names, else none. The choice is kept for the next game that
 * has subsets, like the place filter is kept for the next dungeon; and on a
 * game without any, "core" would only hide that a filter is on.
 */
export function effectiveSetFilter(setFilter, subsets) {
  if (setFilter === "" || subsets.length === 0) return "";
  if (setFilter === "core") return "core";
  return subsets.some(s => s.title === setFilter) ? setFilter : "";
}

/** The place an achievement is filed under: its first one, "" for none. */
export function firstPlace(a) {
  return a.places && a.places.length > 0 ? a.places[0] : "";
}

/**
 * Each place's rank in play order: the display order of the first achievement
 * the set ties to it. Set authors list achievements roughly in play order, so
 * a dungeon's first achievement says where the dungeon falls in the game.
 * Alphabetical "In …" names would not.
 */
export function placeOrder(achievements) {
  const rank = {};
  for (const a of achievements) {
    const p = firstPlace(a);
    if (p !== "" && (rank[p] === undefined || a.displayOrder < rank[p])) rank[p] = a.displayOrder;
  }
  return rank;
}

/**
 * "2/5 here": the question you actually ask on leaving a room. Null when the
 * set ties nothing to where you are.
 */
export function placeTally(achievements, place, hardcore) {
  if (!place) return null;
  const bound = achievements.filter(a => a.places && a.places.indexOf(place) >= 0);
  if (bound.length === 0) return null;
  return { earned: bound.filter(a => earnedInMode(a, hardcore)).length, total: bound.length };
}

/**
 * `rows` sorted by `key` ("order", "place", "points", "rarity", "date").
 * `all` is the whole set, which ranks the places even when a filter hides the
 * achievement that opens one. Returns a copy: the source arrays are shared
 * with HudState.
 */
export function sortAchievements(rows, all, key, ascending, hardcore) {
  const dir = ascending ? 1 : -1;
  const rank = key === "place" ? placeOrder(all) : {};
  return rows.slice().sort((a, b) => {
    switch (key) {
      case "place": {
        // Achievements bound to no place always sink below every place.
        const pa = firstPlace(a) !== "" ? rank[firstPlace(a)] : Infinity;
        const pb = firstPlace(b) !== "" ? rank[firstPlace(b)] : Infinity;
        if (pa !== pb) return pa === Infinity ? 1 : pb === Infinity ? -1 : (pa - pb) * dir;
        return a.displayOrder - b.displayOrder;
      }
      case "points":
        return (a.points - b.points) * dir;
      case "rarity": {
        // Sort on the same figure the row prints, so hardcore mode reorders
        // the list to match its own unlock rates. Unknown rates always sink.
        const va = rarityOf(a, hardcore);
        const vb = rarityOf(b, hardcore);
        const ra = va === null ? Infinity : va;
        const rb = vb === null ? Infinity : vb;
        if (ra === rb) return 0;
        return ra === Infinity ? 1 : rb === Infinity ? -1 : (ra - rb) * dir;
      }
      case "date": {
        const da = a.unlockedAt || "";
        const db = b.unlockedAt || "";
        return da === db ? 0 : (da < db ? -1 : 1) * dir;
      }
      default:
        return (a.displayOrder - b.displayOrder) * dir;
    }
  });
}

/**
 * The achievements still to earn, as the dashboard lists them: the core set's
 * grouped by their first place, places in play order and the unplaced last,
 * then each subset as a group of its own, in the order the list carries them.
 * Each group says how many it holds in all, earned or not; `set` is the
 * subset's title, null for the core's groups.
 */
export function groupForDashboard(achievements, hardcore) {
  const core = achievements.filter(a => !a.set);
  const rank = placeOrder(core);
  const missing = {};
  const total = {};
  for (const a of core) {
    const p = firstPlace(a);
    total[p] = (total[p] || 0) + 1;
    if (!earnedInMode(a, hardcore)) (missing[p] = missing[p] || []).push(a);
  }
  const groups = Object.keys(missing)
    .sort((x, y) => (x === "" ? 1 : y === "" ? -1 : rank[x] - rank[y]))
    .map(p => ({
      set: null,
      place: p,
      rows: missing[p].sort((a, b) => a.displayOrder - b.displayOrder),
      total: total[p],
    }));

  const sets = [];
  for (const a of achievements) if (a.set && sets.indexOf(a.set) < 0) sets.push(a.set);
  for (const set of sets) {
    const mine = achievements.filter(a => a.set === set);
    const rows = mine.filter(a => !earnedInMode(a, hardcore)).sort((a, b) => a.displayOrder - b.displayOrder);
    if (rows.length > 0) groups.push({ set, place: "", rows, total: mine.length });
  }
  return groups;
}

/**
 * The loaded game's row for the achievement of the week, or null when it
 * belongs to another game. A subset's rows count: they are in the list.
 */
export function weeklyRow(weekly, achievements) {
  if (!weekly) return null;
  return achievements.find(a => a.id === weekly.achievementId) || null;
}

/**
 * Whether you have the achievement of the week: its own row on the loaded game,
 * earned in the mode played; else RA's unlock list, which may not know (null).
 */
export function weeklyEarned(weekly, achievements, hardcore) {
  if (!weekly) return null;
  const row = weeklyRow(weekly, achievements);
  return row ? earnedInMode(row, hardcore) : weekly.earned;
}

/**
 * The game's award as the panel names it, in the mode played: "MAÎTRISÉ" for a
 * hardcore mastery, "COMPLÉTÉ" for the softcore one (RA's own distinction),
 * "TERMINÉ" once beaten, "" before. See src/award.ts for the rule.
 */
export function awardLabel(award, hardcore) {
  if (award === "mastered") return hardcore ? "MAÎTRISÉ" : "COMPLÉTÉ";
  if (award === "beaten") return "TERMINÉ";
  return "";
}

/** For telling a step up from anything else: 0 none, 1 beaten, 2 mastered. */
export function awardRank(award) {
  return award === "mastered" ? 2 : award === "beaten" ? 1 : 0;
}

/** Why a step comes first, in the order it is weighed. */
const STEP_REASONS = ["ton objectif", "manquable", "succès de la semaine", "ici", ""];

/**
 * The one thing worth doing now, or null -- and null whenever it cannot be
 * stated as fact.
 *
 * Only an achievement the proximity radar puts **one or two named conditions
 * away** qualifies: the radar publishes such a row only when every missing
 * condition can be named from the set's own code notes, and never for an
 * achievement already earned in the mode played. That is checked again here
 * against the list. The step says nothing the radar does not already say on
 * its row; it only picks one, by what makes it urgent: pinned as the evening's
 * goal, then missable, then the achievement of the week, then tied to the
 * place you are in, then the set's own order.
 *
 * Silent whenever the radar's word is in doubt: emulated memory unreadable,
 * the local evaluator distrusted by the server (the address space is wrong),
 * RA still describing another game, or the sitting over.
 *
 * `s`: { here, achievements, pinnedIds, weeklyId, hardcore, memoryAvailable,
 * distrusted, syncing, ended }.
 */
export function nextStep(s) {
  if (!s.here || !s.memoryAvailable || s.distrusted || s.syncing || s.ended) return null;
  const byId = {};
  for (const a of s.achievements) byId[a.id] = a;
  const candidates = s.here.achievements.filter(row => {
    if (!row.imminent || row.imminent.length === 0) return false;
    const a = byId[row.id];
    return !a || !earnedInMode(a, s.hardcore);
  });
  if (candidates.length === 0) return null;

  const rank = row => {
    if (s.pinnedIds.indexOf(row.id) >= 0) return 0;
    if (row.type === "missable") return 1;
    if (s.weeklyId === row.id) return 2;
    if (row.local) return 3;
    return 4;
  };
  const order = row => (byId[row.id] ? byId[row.id].displayOrder : Infinity);
  const best = candidates.slice().sort((x, y) => rank(x) - rank(y) || order(x) - order(y) || x.id - y.id)[0];
  return {
    id: best.id,
    title: best.title,
    description: best.description,
    badgeUrl: best.badgeUrl,
    url: best.url,
    type: best.type,
    points: best.points,
    reason: STEP_REASONS[rank(best)],
    missing: best.imminent,
  };
}

/** "à une condition : Bombes ↑", "à 2 conditions : A · B". */
export function stepNote(step) {
  if (!step) return "";
  const n = step.missing.length;
  return (n === 1 ? "à une condition : " : "à " + n + " conditions : ") + step.missing.join(" · ");
}
