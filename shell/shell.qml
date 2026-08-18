import Quickshell
import QtQuick

/**
 * ra-hud: a persistent RetroAchievements panel drawn in the pillarbox bars
 * beside a 4:3 game, using the Wayland layer-shell "overlay" layer so it stays
 * visible over RetroArch's fullscreen surface.
 *
 * Run standalone with:  qs -p shell/shell.qml
 */
ShellRoot {
  Variants {
    model: {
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
