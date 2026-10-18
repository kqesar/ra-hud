pragma Singleton
import Quickshell
import Quickshell.Io
import QtQuick
import "logic/achievements.mjs" as A
import "logic/status.mjs" as S

/**
 * Reads the state files the daemon writes and exposes them to the panels.
 *
 * This is the only place that touches disk. The panel components stay pure
 * rendering: if a field is missing they show a fallback, never a crash.
 *
 * Two files, not one, and the split is the point. `state.json` is ~58 KB of
 * achievement set and moves when an unlock lands; `live.json` is a couple of
 * kilobytes and moves whenever emulated RAM does -- on A Link to the Past the
 * rich presence embeds the heart count, so it moves every time the player takes
 * a hit. Feeding both from one file meant every quarter-heart re-parsed 58 KB on
 * the GUI thread and reset the achievement ListView, rebuilding every delegate.
 * Two FileViews, two payloads, and the list now only rebuilds when the list
 * actually changed. See the "two files" block in src/state.ts.
 */
Singleton {
  id: root

  readonly property string stateDir: {
    const stateHome = Quickshell.env("XDG_STATE_HOME") || (Quickshell.env("HOME") + "/.local/state");
    return stateHome + "/ra-hud";
  }

  readonly property string statePath: {
    const explicit = Quickshell.env("RA_HUD_STATE_PATH");
    return explicit ? explicit : root.stateDir + "/state.json";
  }

  readonly property string livePath: {
    const explicit = Quickshell.env("RA_HUD_LIVE_PATH");
    return explicit ? explicit : root.stateDir + "/live.json";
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
  property var liveData: null

  readonly property bool hasData: data !== null

  /**
   * Whether the fast payload describes the game the slow one does.
   *
   * Two files means two atomic writes, and this singleton can observe the pair
   * mid-swap. Every live field is meaningless against another game's set, so a
   * mismatch discards the whole live payload for one tick rather than painting
   * the previous game's trackers over the new one's panel.
   */
  readonly property bool liveMatches: {
    if (liveData === null || !hasData) return false;
    const slowId = data.game ? data.game.id : null;
    return liveData.gameId === slowId;
  }

  readonly property var live: liveMatches ? liveData : null
  // Visibility is keyed off contentLoaded, not retroarchRunning: no HUD while
  // the user is sitting in the RetroArch menus. Nor while a game RetroAchievements
  // has nothing for is loaded -- an unknown ROM, an empty set (`suppressed`).
  // The one exception is the end-of-session recap, held for a few seconds after
  // the game closes: the daemon clears it, and the panel goes with it.
  readonly property bool active: hasData
    && ((data.contentLoaded === true && !data.suppressed) || !!data.recap)
  /** What the sitting that just finished produced. Null while a game is loaded. */
  readonly property var recap: hasData && data.recap ? data.recap : null
  /** This game across sittings and players. Null until its list has arrived. */
  readonly property var onThisGame: hasData && data.onThisGame ? data.onThisGame : null
  /** Where the latest finished sitting of this game ended, and when; null on a first one. */
  readonly property var lastTime: onThisGame && onThisGame.lastTime ? onThisGame.lastTime : null
  /** Every leaderboard of the game with where you stand; for the dashboard. */
  readonly property var boards: hasData && data.boards ? data.boards : []
  /**
   * The bonus sets the game runs beside its core set ("Low%"), each with its own
   * count in the mode played. `progress` stays the core set's.
   */
  readonly property var subsets: hasData && data.subsets ? data.subsets : []
  /** The site's achievement of the week, whatever its game; null until fetched. */
  readonly property var weekly: hasData && data.weekly ? data.weekly : null
  /** "beaten", "mastered" (completed, in softcore) or null; see src/award.ts. */
  readonly property string award: hasData && data.award ? data.award : ""
  /** The last 7 and 30 days across every game; null without a session log. */
  readonly property var overview: hasData && data.overview ? data.overview : null
  /** Requests to RA in the last hour, by endpoint, and the 429s; refreshed every 5 min. */
  readonly property var requests: hasData && data.requests ? data.requests : null
  /** The same, as the panel names it in the mode played: "MAÎTRISÉ", "TERMINÉ"… */
  readonly property string awardLabel: A.awardLabel(award, hardcore)
  /** Its row on the loaded game's list (subsets included), null on another game. */
  readonly property var weeklyRow: A.weeklyRow(weekly, achievements)
  /** Whether you have it: true, false, or null when RA's list cannot say. */
  readonly property var weeklyEarned: A.weeklyEarned(weekly, achievements, hardcore)
  readonly property bool ended: recap !== null && data.contentLoaded !== true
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
  readonly property var trackers: live ? live.trackers : []
  /** Leaderboard attempts running right now. */
  readonly property var leaderboards: live ? live.leaderboards : []
  /**
   * Achievements primed right now: attempts still winnable. RetroArch calls
   * these challenge indicators. A row disappearing is the information -- it
   * says the attempt is dead (you took a hit, used the wrong weapon).
   */
  readonly property var challenges: live ? live.challenges : []
  /**
   * What is within reach: first what the set ties to the place the player is
   * standing in, named in the set author's own words (src/here.ts), then what
   * the proximity radar puts one condition away anywhere else. Null when there
   * is neither, which is a real outcome and not an error.
   *
   * Each row says whether it is `local`, and its `imminent` list is what is
   * still missing when the radar says it is close -- RA's code notes, resolved
   * daemon-side (src/code-notes.ts). A condition the daemon could not name is
   * never published, so that list is always readable.
   */
  readonly property var here: live && live.here ? live.here : null
  readonly property var hereAchievements: here ? here.achievements : []
  readonly property var hereLocal: hereAchievements.filter(a => a.local)
  readonly property var hereElsewhere: hereAchievements.filter(a => !a.local)
  /** Any row the radar put within reach, which is when its caveat is worth showing. */
  readonly property bool hereImminent: hereAchievements.some(a => a.imminent.length > 0)

  /**
   * Whether this set names its places at all. Without it the place filter, the
   * place sort and every place label stay hidden -- a set with no named places
   * has nothing to offer there, and an empty chip would only be noise.
   */
  readonly property bool hasPlaces: achievements.some(a => a.places && a.places.length > 0)
  /** The place the player stands in, by the name achievements are labelled with. */
  readonly property string currentPlace: here && here.place ? here.place : ""
  /** Earned in the mode being played: the rule every daemon-side block follows. */
  function earnedInMode(a) { return A.earnedInMode(a, root.hardcore); }
  /** "2/5 here", or null when the set ties nothing to where you are. */
  readonly property var placeTally: A.placeTally(achievements, currentPlace, hardcore)
  /**
   * What this sitting has produced: unlocks, points and wall time, from the
   * daemon's local session log. RA keeps none of this.
   */
  readonly property var sessionStats: live ? live.sessionStats : null
  /**
   * The string RetroArch computes and never shows. Lives in the fast payload:
   * it is recomputed from emulated RAM four times a second, which is exactly
   * why it must not sit next to the achievement set.
   */
  readonly property string richPresence: live ? live.richPresence : ""
  readonly property string richPresenceSource: live ? live.richPresenceSource : "server"
  /** RetroArch's picture of the latest unlock, by achievement id. Null without one. */
  readonly property var latestCapture: hasData && data.latestCapture ? data.latestCapture : null

  /**
   * Frames are not advancing. The player is reading the bar rather than playing,
   * so descriptions show without hovering and the daemon lifts its row caps.
   */
  readonly property bool paused: live ? live.paused === true : false

  /**
   * What is running below par, each with a short label and the explanation shown
   * on hover. Empty is the normal case. Every item here was a silent failure
   * before -- the panel looked the same while showing staler data.
   */
  readonly property var degraded: active && !syncing ? S.degraded(data, live) : []

  /** Achievements pinned for this game and not yet earned in the mode played. */
  readonly property var pinnedAchievements: game
    ? achievements.filter(a => Prefs.isPinned(game.id, a.id) && !root.earnedInMode(a))
    : []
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
  /** The local evaluator demoted: the server contradicted it, so the address space is in doubt. */
  readonly property bool distrusted: live ? live.richPresenceFallback === "distrusted" : false
  /**
   * The one thing worth doing now, or null; see `nextStep` in
   * logic/achievements.mjs. Facts the radar already states, or silence.
   */
  readonly property var nextStep: A.nextStep({
    here: here,
    achievements: achievements,
    pinnedIds: pinnedAchievements.map(a => a.id),
    weeklyId: weekly ? weekly.achievementId : null,
    hardcore: hardcore,
    memoryAvailable: memoryAvailable,
    distrusted: distrusted,
    syncing: syncing,
    ended: ended,
  })
  /** True when the daemon can read emulated RAM; false disables both of the above. */
  readonly property bool memoryAvailable: live ? live.memory.available === true : false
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
  function rarityOf(a) { return A.rarityOf(a, root.hardcore); }

  readonly property string displayTitle: {
    if (syncing) return session ? session.game : "";
    return game ? game.title : "";
  }
  readonly property string displaySubtitle: {
    if (syncing) return session ? session.system : "";
    return game ? game.console : "";
  }

  /**
   * Parse one of the two payloads, or return null when it cannot be trusted.
   *
   * Both files carry the same `schemaVersion`. Must move in lockstep with
   * SCHEMA_VERSION in src/state.ts -- the panel refuses a payload it does not
   * understand rather than drawing nonsense, so forgetting this bump blanks the
   * HUD entirely. `src/schema.test.ts` asserts the two stay in step.
   */
  function parsePayload(txt, label) {
    try {
      const parsed = JSON.parse(txt);
      if (parsed && parsed.schemaVersion === 24) return parsed;
      console.warn("ra-hud: unsupported " + label + " schemaVersion, ignoring");
    } catch (e) {
      console.warn("ra-hud: " + label + " file is not valid JSON:", e);
    }
    return null;
  }

  FileView {
    id: stateFile
    path: root.statePath
    watchChanges: true
    printErrors: false

    onFileChanged: stateFile.reload()
    onLoaded: root.data = root.parsePayload(stateFile.text(), "state")
    onLoadFailed: root.data = null
  }

  FileView {
    id: liveFile
    path: root.livePath
    watchChanges: true
    printErrors: false

    onFileChanged: liveFile.reload()
    onLoaded: root.liveData = root.parsePayload(liveFile.text(), "live")
    // A missing or unreadable fast payload is not fatal: the panel keeps the
    // slow half and simply shows no live rows, which is what it did before the
    // live layer existed.
    onLoadFailed: root.liveData = null
  }
}
