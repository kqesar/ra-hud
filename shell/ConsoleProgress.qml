import QtQuick

/**
 * One console row of RA's "Progression Status": unfinished / beaten / mastered.
 *
 * Equal thirds rather than width-proportional segments -- at ~290 logical px a
 * proportional bar collapses to a single block as soon as one bucket dominates,
 * which is the normal case for a small library.
 */
Item {
  id: row

  property var console_: null

  implicitHeight: 22

  Image {
    id: icon
    width: 16
    height: 16
    anchors.left: parent.left
    anchors.verticalCenter: parent.verticalCenter
    source: row.console_ && row.console_.iconUrl ? row.console_.iconUrl : ""
    visible: source != ""
    fillMode: Image.PreserveAspectFit
    asynchronous: true
    cache: true
  }

  Text {
    id: label
    anchors.left: icon.visible ? icon.right : parent.left
    anchors.leftMargin: icon.visible ? 5 : 0
    anchors.verticalCenter: parent.verticalCenter
    width: 46
    text: row.console_ ? row.console_.name : ""
    color: Theme.textDim
    font.pixelSize: Theme.fontTiny
    elide: Text.ElideRight
  }

  Row {
    anchors {
      left: label.right
      leftMargin: 6
      right: parent.right
      verticalCenter: parent.verticalCenter
    }
    height: 18
    spacing: 2

    Repeater {
      model: row.console_
        ? [
            {
              value: row.console_.unfinished,
              dotted: false,
              dotColor: "transparent",
              bg: Theme.raSegUnfinished,
              border: Theme.border,
              fg: Theme.textDim,
            },
            {
              value: row.console_.beaten,
              dotted: true,
              dotColor: Theme.raBeaten,
              bg: Theme.raSegBeaten,
              border: Theme.border,
              fg: Theme.text,
            },
            {
              value: row.console_.mastered,
              dotted: true,
              dotColor: Theme.raMastered,
              bg: Theme.raSegMastered,
              border: row.console_.mastered > 0 ? Theme.raMastered : Theme.border,
              fg: Theme.raMastered,
            },
          ]
        : []

      Rectangle {
        width: (parent.width - 4) / 3
        height: parent.height
        radius: 3
        color: modelData.bg
        border.width: 1
        border.color: modelData.border

        Row {
          anchors.centerIn: parent
          spacing: 4

          Rectangle {
            width: 6
            height: 6
            radius: 3
            color: modelData.dotColor
            visible: modelData.dotted
            anchors.verticalCenter: parent.verticalCenter
          }

          Text {
            text: modelData.value
            color: modelData.value > 0 ? modelData.fg : Theme.textDim
            font.pixelSize: Theme.fontTiny
            anchors.verticalCenter: parent.verticalCenter
          }
        }
      }
    }
  }
}
