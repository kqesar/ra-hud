import Quickshell
import Quickshell.Io
import QtQuick

/**
 * ra-hud: a persistent RetroAchievements panel drawn in the pillarbox bars
 * beside a 4:3 game, using the Wayland layer-shell "overlay" layer so it stays
 * visible over RetroArch's fullscreen surface.
 *
 * Run standalone with:  qs -p shell/shell.qml
 */
ShellRoot {
  // The dashboard costs nothing until opened: the loader builds the window on
  // demand and tears it down on close. See shell/Dashboard.qml.
  LazyLoader {
    active: Ui.dashboardOpen
    Dashboard {}
  }

  // `qs ipc -p <path to shell.qml> call dashboard toggle` -- for a keyboard
  // shortcut bound in the desktop's own settings, never grabbed by the panel.
  IpcHandler {
    target: "dashboard"
    function toggle(): void { Ui.toggleDashboard(); }
  }

  // Quickshell reloads on a .qml save but does not watch the ES modules under
  // logic/ (observed on 0.3.2): an edit there waited for an unrelated save.
  // Watched here, under the switch that governs its own reload.
  // src/contract.test.ts keeps this list in step with the directory.
  Variants {
    model: ["format", "achievements", "status", "dashboard"]

    delegate: Component {
      FileView {
        required property string modelData
        path: Quickshell.shellDir + "/logic/" + modelData + ".mjs"
        watchChanges: Quickshell.watchFiles
        onFileChanged: Quickshell.reload(false)
      }
    }
  }

  // `pnpm visual`: fixed-size bands written to PNG, instead of the real bars.
  readonly property string captureDir: Quickshell.env("RA_HUD_CAPTURE") ?? ""

  LazyLoader {
    active: captureDir !== ""
    Capture { dir: captureDir }
  }

  Variants {
    model: {
      if (captureDir !== "") return [];
      const wanted = HudState.screenName;
      if (!wanted) return Quickshell.screens;
      return Quickshell.screens.filter(s => s.name === wanted);
    }

    delegate: Component {
      Item {
        required property var modelData

        SideBar {
          screen: modelData
          side: "left"
        }

        SideBar {
          screen: modelData
          side: "right"
        }
      }
    }
  }
}
