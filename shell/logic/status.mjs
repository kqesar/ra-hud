/**
 * What is running below par, read from the two state payloads.
 *
 * Plain ES module, imported by HudState.qml and tested by `status.test.mjs`.
 * The parameters are named `data` and `live` like the payloads in HudState,
 * so src/contract.test.ts checks every field read here against the daemon's.
 */

const RICH_PRESENCE_WHY = {
  "distrusted": "le calcul local contredisait le serveur, il a été écarté",
  "no-script": "aucun script de présence enrichie n'a pu être chargé pour ce jeu",
  "no-memory": "la mémoire émulée est illisible pour l'instant",
};

/**
 * Each degradation with a short label and the explanation shown on hover.
 * Empty is the normal case. Every item here was a silent failure before -- the
 * panel looked the same while showing staler data.
 *
 * `live` is the fast payload once matched to the slow one's game, or null.
 */
export function degraded(data, live) {
  const out = [];
  const source = live ? live.richPresenceSource : "server";
  const fallback = live ? live.richPresenceFallback : null;
  if (source === "server" && fallback && RICH_PRESENCE_WHY[fallback] !== undefined)
    // "Présence enrichie": RetroArch's own French for rich presence.
    out.push({ label: "présence enrichie ~2 min",
               detail: "Présence enrichie du serveur, jusqu'à 2 min de retard : " + RICH_PRESENCE_WHY[fallback] + "." });
  if (data.logTap === false)
    out.push({ label: "journal non lu",
               detail: "RetroArch n'écrit pas son journal : les succès s'affichent au prochain sondage, pas à l'instant." });
  if (data.detection === "rich-presence-freshness")
    out.push({ label: "détection lente",
               detail: "L'interface de commande UDP de RetroArch ne répond pas : menu et jeu sont détectés en minutes." });
  return out;
}
