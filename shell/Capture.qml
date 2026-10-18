import Quickshell
import Quickshell.Wayland
import QtQuick

/**
 * Capture mode, for the visual tests (scripts/visual.ts): both bars rendered
 * at the band sizes of the three common screens, and the dashboard's three
 * tabs at its default size, written as PNGs, then quit.
 *
 * The bands are items of a fixed size, not layer-shell surfaces sized by the
 * screen at hand: a 1440p desktop must be able to render the 4K band. They sit
 * in a one-pixel transparent overlay that takes no input -- the surface only
 * exists so the scene is rendered -- and `grabToImage` renders each item at its
 * own size, whatever the window's.
 *
 * Entered when `RA_HUD_CAPTURE` names the output directory (see shell.qml).
 */
PanelWindow {
  id: capture

  required property string dir

  // 1080p, 1440p and 4K at a 4:3 game: (width − height × 4/3) / 2.
  readonly property var bands: [
    { width: 240, height: 1080 },
    { width: 320, height: 1440 },
    { width: 480, height: 2160 },
  ]
  readonly property var shots: {
    const list = [];
    for (const band of bands) {
      for (const side of ["left", "right"]) {
        list.push({ name: `${side}-${band.width}x${band.height}`, side: side, tab: "", width: band.width, height: band.height });
      }
    }
    // The dashboard window's default size, a little taller to show more of each tab.
    for (const tab of ["game", "evenings", "tech"]) {
      list.push({ name: `dashboard-${tab}`, side: "", tab: tab, width: 1040, height: 900 });
    }
    return list;
  }

  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: "ra-hud-capture"
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
  exclusionMode: ExclusionMode.Ignore
  color: "transparent"
  implicitWidth: 1
  implicitHeight: 1
  anchors { top: true; left: true }
  // No input region: the pixel never takes a click.
  mask: Region {}

  Repeater {
    id: bars
    model: capture.shots

    // Off the one-pixel window: drawn only into the grabs.
    delegate: Loader {
      required property var modelData
      x: 2
      width: modelData.width
      height: modelData.height
      sourceComponent: modelData.tab === "" ? bar : dashboard

      Component {
        id: bar
        BarContent { side: modelData.side }
      }
      Component {
        id: dashboard
        DashboardContent { forcedTab: modelData.tab }
      }
    }
  }

  // Long enough for the state files to load and every animation to finish
  // (the longest runs 900 ms, the "à faire maintenant" settle 3 s).
  Timer {
    interval: 4000
    running: HudState.hasData
    onTriggered: capture.grab(0)
  }

  function grab(index) {
    if (index >= bars.count) {
      console.log("ra-hud capture: done");
      Qt.quit();
      return;
    }
    const shot = shots[index];
    bars.itemAt(index).grabToImage(result => {
      const path = `${dir}/${shot.name}.png`;
      if (!result.saveToFile(path)) console.warn(`ra-hud capture: could not write ${path}`);
      capture.grab(index + 1);
    }, Qt.size(shot.width, shot.height));
  }
}
