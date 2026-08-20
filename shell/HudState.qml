pragma Singleton
import Quickshell
import Quickshell.Io
import QtQuick

/**
 * Reads the state file the daemon writes and exposes it to the panels.
 *
 * This is the only place that touches disk. The panel components stay pure
 * rendering: if a field is missing they show a fallback, never a crash.
 */
Singleton {
  id: root

  readonly property string statePath: {
    const explicit = Quickshell.env("RA_HUD_STATE_PATH");
    if (explicit) return explicit;
    const stateHome = Quickshell.env("XDG_STATE_HOME") || (Quickshell.env("HOME") + "/.local/state");
    return stateHome + "/ra-hud/state.json";
  }

  // Aspect ratio of the emulated content. 4:3 by default; override for other
  // cores (e.g. 8/7 for some Mega Drive setups) without touching the code.
  readonly property real contentAspect: {
    const raw = Quickshell.env("RA_HUD_ASPECT");
    const parsed = raw ? Number(raw) : NaN;
    return isNaN(parsed) || parsed <= 0 ? 4 / 3 : parsed;
  }

  // Restrict the HUD to one output, e.g. RA_HUD_SCREEN=DP-1. Empty = all screens.
  readonly property string screenName: Quickshell.env("RA_HUD_SCREEN") || ""

  property var data: null

  readonly property bool hasData: data !== null
  // Visibility is keyed off contentLoaded, not retroarchRunning: no HUD while
  // the user is sitting in the RetroArch menus.
  readonly property bool active: hasData && data.contentLoaded === true
  readonly property bool stale: hasData && data.stale === true

  readonly property var game: hasData && data.game ? data.game : null
  readonly property var progress: hasData && data.progress ? data.progress : null
  readonly property var profile: hasData && data.profile ? data.profile : null
  readonly property var recent: hasData && data.recent ? data.recent : []
  /** Full achievement set of the current game, unlocked and missing alike. */
  readonly property var achievements: hasData && data.achievements ? data.achievements : []
  /** Per-console completion breakdown, RA's "Progression Status". */
  readonly property var consoles: hasData && data.consoles ? data.consoles : []
  /**
   * Measured achievements in progress -- RetroArch's own "Progress Indicator",
   * recomputed by the daemon from emulated RAM. The right bar covers the corner
   * RetroArch draws these in, which is why they are mirrored here.
   */
  readonly property var trackers: hasData && data.trackers ? data.trackers : []
  /** Leaderboard attempts running right now. */
  readonly property var leaderboards: hasData && data.leaderboards ? data.leaderboards : []
  /**
   * Achievements primed right now: attempts still winnable. RetroArch calls
   * these challenge indicators. A row disappearing is the information -- it
   * says the attempt is dead (you took a hit, used the wrong weapon).
   */
  readonly property var challenges: hasData && data.challenges ? data.challenges : []
  /**
   * Achievements the proximity radar puts within reach: every condition of the
   * trigger holds but one or two. Empty unless RA_PROXIMITY is on.
   *
   * `conditions` on each row is what is still missing, in the set author's own
   * words -- RA's code notes, resolved daemon-side (src/code-notes.ts). A row the
   * daemon could not name is never published, so this is always readable.
   */
  readonly property var nearby: hasData && data.nearby ? data.nearby : []
  /**
   * What this sitting has produced: unlocks, points and wall time, from the
   * daemon's local session log. RA keeps none of this.
   */
  readonly property var sessionStats:
    hasData && data.session && data.session.stats ? data.session.stats : null
  /**
   * One-shot achievements most players already had by the point you have
   * reached. A pace estimate, not proof the run has lost them -- the wording on
   * screen has to stay as careful as `src/missables.ts` is.
   */
  readonly property var missablesBehind:
    hasData && data.missables ? data.missables.behind : []
  /** Un-earned missables in total, whatever the radar concludes about them. */
  readonly property int missablesRemaining:
    hasData && data.missables ? data.missables.remaining : 0
  /** True when the daemon can read emulated RAM; false disables both of the above. */
  readonly property bool memoryAvailable: hasData && data.memory ? data.memory.available === true : false
  readonly property var session: hasData && data.session ? data.session : null
  // RA still describes the previous game: show what RetroArch reports, and say
  // we are waiting, rather than confidently displaying the wrong game.
  readonly property bool syncing: hasData && data.syncing === true

  /**
   * Mode of the current session, as RetroArch itself reports it. Every per-mode
   * figure in the panel keys off this: unlock rates, the progress bar split, the
   * points line. Defaults to softcore when there is no state yet, which is the
   * conservative choice -- softcore figures are the superset.
   */
  readonly property bool hardcore: hasData && data.hardcore === true

  /**
   * The unlock rate of `a` for the mode being played.
   *
   * Kept here rather than in the delegates so the list's rarity sort and the row
   * label can never disagree about which of the two figures is on screen.
   */
  function rarityOf(a) {
    if (!a) return null;
    const value = root.hardcore ? a.rarityHardcorePct : a.rarityPct;
    return value === undefined ? null : value;
  }

  readonly property string displayTitle: {
    if (syncing) return session ? session.game : "";
    return game ? game.title : "";
  }
  readonly property string displaySubtitle: {
    if (syncing) return session ? session.system : "";
    return game ? game.console : "";
  }

  function parseText(txt) {
    try {
      const parsed = JSON.parse(txt);
      // Must move in lockstep with SCHEMA_VERSION in src/state.ts. The panel
      // refuses a payload it does not understand rather than drawing nonsense,
      // so forgetting this bump blanks the HUD entirely.
      if (parsed && parsed.schemaVersion === 8) {
        root.data = parsed;
      } else {
        console.warn("ra-hud: unsupported state schemaVersion, ignoring");
      }
    } catch (e) {
      console.warn("ra-hud: state file is not valid JSON:", e);
    }
  }

  FileView {
    id: stateFile
    path: root.statePath
    watchChanges: true
    printErrors: false

    onFileChanged: stateFile.reload()
    onLoaded: root.parseText(stateFile.text())
    onLoadFailed: root.data = null
  }
}
