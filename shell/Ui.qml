pragma Singleton
import Quickshell

/**
 * Panel-wide UI state that is neither data (HudState) nor a saved choice
 * (Prefs). Deliberately not persisted: a dashboard left open must not reappear
 * on top of the next game after a restart.
 */
Singleton {
  /** The on-demand dashboard window. Toggled from the bar or over IPC. */
  property bool dashboardOpen: false

  function toggleDashboard() {
    dashboardOpen = !dashboardOpen;
  }
}
