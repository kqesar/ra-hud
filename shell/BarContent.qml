import QtQuick

/**
 * What one pillarbox bar draws, without the window around it: SideBar puts it
 * in a layer-shell surface on the black band, the capture mode (Capture.qml)
 * in an item of a fixed size for the visual tests.
 */
Rectangle {
  id: content

  required property string side          // "left" | "right"

  color: Theme.bg

  // Hairline facing the game, so the panel reads as a frame rather than a
  // window floating over the picture.
  Rectangle {
    width: 1
    color: Theme.border
    anchors {
      top: parent.top
      bottom: parent.bottom
      left: content.side === "right" ? parent.left : undefined
      right: content.side === "left" ? parent.right : undefined
    }
  }

  Loader {
    anchors.fill: parent
    anchors.margins: Theme.pad
    sourceComponent: content.side === "left" ? gameSide : achievementSide
  }

  Component { id: gameSide; GamePanel {} }
  Component { id: achievementSide; AchievementPanel {} }
}
