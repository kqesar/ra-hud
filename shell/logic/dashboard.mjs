/**
 * The dashboard's tabs: which there are, and which one opens.
 *
 * Plain ES module, imported by DashboardContent.qml and tested by
 * `dashboard.test.mjs`.
 */

/** In order. "game" is the loaded game; the other two hold without one. */
export const TABS = [
  { key: "game", label: "Jeu" },
  { key: "evenings", label: "Soirées & bilan" },
  { key: "tech", label: "Technique" },
];

/**
 * The tab the dashboard opens on: the last one chosen, except "Jeu" with no
 * game loaded -- it would open on an empty page -- and anything unknown (a
 * prefs file from another version), which opens the first.
 */
export function openingTab(saved, hasGame) {
  const known = TABS.some(tab => tab.key === saved) ? saved : TABS[0].key;
  return known === "game" && !hasGame ? "evenings" : known;
}

/** "3a0656d", "arbre de travail" when the panel runs from a checkout, which has no REVISION file. */
export function revisionLabel(text) {
  const sha = (text || "").trim();
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 7) : "arbre de travail (dev)";
}

const DETECTION = {
  "command-interface": "interface de commande de RetroArch",
  "rich-presence-freshness": "fraîcheur de la présence enrichie (lent)",
  "none": "rien",
};

const MODE_SOURCE = {
  "log": "le journal de RetroArch",
  "retroarch-config": "retroarch.cfg",
  "unlock-heuristic": "les succès obtenus (déduit)",
};

/**
 * How the daemon sees the game, one line per mechanism, for the "Technique"
 * tab. `warn` marks a mechanism running on its fallback. The parameters are
 * named like HudState's payloads, so src/contract.test.ts checks each field.
 */
export function techLines(data, live) {
  if (!data) return [];
  const lines = [
    { label: "Jeu chargé détecté par", value: DETECTION[data.detection] || data.detection,
      warn: data.detection !== "command-interface" },
    { label: "Succès obtenus vus par", value: data.logTap ? "le journal de RetroArch, à l'instant" : "le serveur seulement, avec retard",
      warn: data.logTap !== true },
    { label: "Mode lu dans", value: MODE_SOURCE[data.hardcoreSource] || data.hardcoreSource, warn: false },
  ];
  if (live) {
    lines.push({ label: "Mémoire émulée",
                 value: live.memory.available ? "lisible" : "illisible" + (live.memory.reason ? " : " + live.memory.reason : ""),
                 warn: live.memory.available !== true });
  }
  return lines;
}

/**
 * "12 affichées · 9 suivies du succès (75 %) · délai médian 2 min", for the
 * "Technique" tab: how "À faire maintenant" has fared over 30 days. A
 * suggestion counts as followed when the achievement came while it was shown or
 * within five minutes (src/history.ts). "" before the first.
 */
export function suggestionLine(stats) {
  if (!stats || stats.shown === 0) return "";
  const share = Math.round((100 * stats.hits) / stats.shown);
  let line = `${stats.shown} affichée${stats.shown > 1 ? "s" : ""} · ${stats.hits} suivie${stats.hits > 1 ? "s" : ""} du succès (${share} %)`;
  if (stats.medianMs !== null) {
    const seconds = Math.round(stats.medianMs / 1000);
    line += " · délai médian " + (seconds < 60 ? `${seconds} s` : `${Math.round(seconds / 60)} min`);
  }
  return line;
}
