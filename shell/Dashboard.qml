import Quickshell
import QtQuick

/**
 * The on-demand dashboard: what the bars cannot carry in 291 pixels, in three
 * tabs (DashboardContent.qml).
 *
 * An ordinary window rather than a third layer-shell surface: the second screen
 * is in use while playing, so this is opened when wanted and moved, resized,
 * parked on another desktop or closed like any window.
 */
FloatingWindow {
  id: window

  title: "ra-hud — " + (HudState.game ? HudState.game.title : "tableau de bord")
  implicitWidth: 1040
  implicitHeight: 760
  minimumSize: Qt.size(720, 480)
  color: Theme.bg

  // Closing the window from the window manager must close it here too, or the
  // bar's button would need two clicks to bring it back.
  onVisibleChanged: if (!visible) Ui.dashboardOpen = false

  DashboardContent {
    anchors.fill: parent
    onCloseRequested: Ui.dashboardOpen = false
  }
}
