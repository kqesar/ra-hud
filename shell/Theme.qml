pragma Singleton
import Quickshell
import QtQuick

Singleton {
  // Deliberately dark and low-contrast against the game: the panel sits in the
  // pillarbox, in peripheral vision. It must be readable at a glance without
  // pulling the eye away from the centre of the screen.
  readonly property color bg: "#0a0c10"
  readonly property color surface: "#141821"
  readonly property color border: "#232a37"
  readonly property color text: "#e6edf7"
  readonly property color textDim: "#8b97ab"
  readonly property color accent: "#ffb400"   // RetroAchievements yellow
  readonly property color hardcore: "#ff5c5c"
  readonly property color ok: "#4ade80"
  // Amber, between `accent` and `hardcore` on purpose: the missable radar warns
  // about something that is probably lost, not certainly. Borrowing the red of
  // `hardcore` would assert more than the estimate behind it supports.
  readonly property color warn: "#f59e0b"

  // Sampled from RetroAchievements' own "Progression Status" widget, so the
  // panel reads as an extension of the site rather than an approximation.
  readonly property color raBeaten: "#d4d4d8"
  readonly property color raMastered: "#ffd700"
  readonly property color raSegUnfinished: "#161616"
  readonly property color raSegBeaten: "#252525"
  readonly property color raSegMastered: "#292214"

  // Achievement progress bar, read off the computed styles of RA's own bar
  // (.cprogress-pbar__root). RA draws it in two layers: the whole unlock count
  // in neutral grey, and the hardcore share on top in an amber-to-gold gradient.
  // The 0xcc prefix is the 80 % alpha RA applies to the gradient's amber stop.
  readonly property color raBarTrack: "#09090b"
  readonly property color raBarHardcoreStart: "#ccf59e0b"
  readonly property color raBarHardcoreEnd: "#ffd700"
  readonly property color raBarSoftcore: "#737373"
  readonly property int raBarHeight: 6
  readonly property int raBarRadius: 3

  // Achievement type markers. RA renders these monochrome, leaning on icon
  // shapes the site has room for; a 291 px bar read out of the corner of the eye
  // does not, so each type gets a semantic hue instead: blue = a step on the
  // critical path, red = losable if you walk past it, green = the win condition.
  readonly property color raTypeProgression: "#60a5fa"
  readonly property color raTypeMissable: "#f87171"
  readonly property color raTypeWin: "#4ade80"
  readonly property color raTypeBorder: "#3f3f46"

  /**
   * Colour of an RA achievement type. One mapping for the row badges and the
   * filter chips alike, so the chips double as the legend for the list.
   */
  function typeColor(type) {
    switch (type) {
      case "progression": return raTypeProgression;
      case "missable": return raTypeMissable;
      case "win_condition": return raTypeWin;
      default: return raTypeBorder;
    }
  }

  /**
   * Colour standing for a mode, taken from the two layers of the progress bar:
   * gold for hardcore, neutral grey for softcore. Used by the mode badge and by
   * the points figure of an unlock, so a glance at any of the three says the
   * same thing.
   */
  function modeColor(isHardcore) {
    return isHardcore ? raBarHardcoreEnd : raBarSoftcore;
  }

  /** Same colour, faded, for a chip or badge background. */
  function tinted(base, alpha) {
    return Qt.rgba(base.r, base.g, base.b, alpha);
  }

  readonly property int pad: 14
  readonly property int gap: 10
  readonly property int radius: 8

  readonly property int fontHuge: 30
  readonly property int fontBig: 19
  readonly property int fontBody: 14
  readonly property int fontSmall: 12
  readonly property int fontTiny: 11
}
