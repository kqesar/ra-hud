import Quickshell
import Quickshell.Wayland
import QtQuick

/**
 * One pillarbox bar. Width is derived from the screen geometry and the content
 * aspect ratio, so it lands exactly on the black band whatever the display or
 * the core's aspect -- never a hardcoded pixel count.
 */
PanelWindow {
  id: bar

  required property string side          // "left" | "right"

  readonly property real barWidth: {
    const w = bar.screen ? bar.screen.width : 0;
    const h = bar.screen ? bar.screen.height : 0;
    const gameWidth = h * HudState.contentAspect;
    return Math.max(0, Math.floor((w - gameWidth) / 2));
  }

  // Nothing to sit on: the content already fills the screen horizontally.
  visible: HudState.active && barWidth > 60

  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: "ra-hud-" + side
  // Pointer input works regardless; keeping keyboard focus at None means typing
  // and controller input always reach the game, never the panel.
  WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
  // Never reserve screen space: reserving would shrink other windows and could
  // push RetroArch's surface off-centre, moving the very bars we draw into.
  exclusionMode: ExclusionMode.Ignore

  color: "transparent"
  implicitWidth: barWidth

  anchors {
    top: true
    bottom: true
    left: side === "left"
    right: side === "right"
  }

  BarContent {
    anchors.fill: parent
    side: bar.side
  }
}
