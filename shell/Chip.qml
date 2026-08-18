import QtQuick

/** Small toggle button. Pointer-only: the panel never takes keyboard focus. */
Rectangle {
  id: chip

  property string label: ""
  property bool active: false
  signal clicked()

  implicitWidth: text.implicitWidth + 14
  implicitHeight: text.implicitHeight + 8
  radius: 4
  color: chip.active ? Theme.accent : "transparent"
  border.color: chip.active ? Theme.accent : Theme.border
  border.width: 1

  Text {
    id: text
    anchors.centerIn: parent
    text: chip.label
    color: chip.active ? "#101010" : Theme.textDim
    font.pixelSize: Theme.fontTiny
    font.bold: chip.active
  }

  MouseArea {
    anchors.fill: parent
    cursorShape: Qt.PointingHandCursor
    onClicked: chip.clicked()
  }
}
