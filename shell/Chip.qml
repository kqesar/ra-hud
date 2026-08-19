import QtQuick

/** Small toggle button. Pointer-only: the panel never takes keyboard focus. */
Rectangle {
  id: chip

  property string label: ""
  property bool active: false
  /** Colour worn when active. Defaults to the panel accent. */
  property color tint: Theme.accent
  /**
   * Keep the tint visible while inactive, at chip-background strength.
   *
   * Used by the achievement-type chips: they are the legend for the badges in
   * the list, so their colour has to mean something even when nothing is
   * filtered. A plain toggle leaves this off and stays neutral until pressed.
   */
  property bool alwaysTinted: false

  signal clicked()

  implicitWidth: text.implicitWidth + 14
  implicitHeight: text.implicitHeight + 8
  radius: 4
  color: chip.active
    ? chip.tint
    : (chip.alwaysTinted ? Theme.tinted(chip.tint, 0.16) : "transparent")
  border.color: chip.active
    ? chip.tint
    : (chip.alwaysTinted ? Theme.tinted(chip.tint, 0.55) : Theme.border)
  border.width: 1

  Text {
    id: text
    anchors.centerIn: parent
    text: chip.label
    color: chip.active ? "#101010" : (chip.alwaysTinted ? chip.tint : Theme.textDim)
    font.pixelSize: Theme.fontTiny
    font.bold: chip.active
  }

  MouseArea {
    anchors.fill: parent
    cursorShape: Qt.PointingHandCursor
    onClicked: chip.clicked()
  }
}
