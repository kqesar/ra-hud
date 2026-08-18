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

  // Sampled from RetroAchievements' own "Progression Status" widget, so the
  // panel reads as an extension of the site rather than an approximation.
  readonly property color raBeaten: "#d4d4d8"
  readonly property color raMastered: "#ffd700"
  readonly property color raSegUnfinished: "#161616"
  readonly property color raSegBeaten: "#252525"
  readonly property color raSegMastered: "#292214"

  readonly property int pad: 14
  readonly property int gap: 10
  readonly property int radius: 8

  readonly property int fontHuge: 30
  readonly property int fontBig: 19
  readonly property int fontBody: 14
  readonly property int fontSmall: 12
  readonly property int fontTiny: 11
}
