import QtQuick

/** One achievement. Click opens its RetroAchievements page. */
Item {
  id: row

  property var achievement: null
  property bool showRarity: true

  implicitHeight: achievement ? Math.max(badge.height, texts.implicitHeight) : 0
  visible: achievement !== null

  Rectangle {
    anchors.fill: parent
    anchors.margins: -3
    radius: 4
    color: hover.containsMouse ? Theme.surface : "transparent"
  }

  Image {
    id: badge
    width: 34
    height: 34
    anchors.left: parent.left
    anchors.top: parent.top
    source: row.achievement && row.achievement.badgeUrl ? row.achievement.badgeUrl : ""
    visible: source != ""
    asynchronous: true
    cache: true
    // Locked achievements are shown desaturated-ish via opacity: RA serves only
    // the unlocked badge art through this endpoint.
    opacity: row.achievement && row.achievement.unlocked ? 1.0 : 0.38
  }

  Column {
    id: texts
    anchors {
      left: badge.right
      leftMargin: 8
      right: parent.right
      top: parent.top
    }
    spacing: 1

    Text {
      width: parent.width
      text: row.achievement ? row.achievement.title : ""
      color: hover.containsMouse ? Theme.accent : Theme.text
      font.pixelSize: Theme.fontSmall
      font.bold: row.achievement && row.achievement.unlocked
      elide: Text.ElideRight
    }

    Text {
      width: parent.width
      text: {
        if (!row.achievement) return "";
        let bits = [row.achievement.points + " pts"];
        if (row.showRarity && row.achievement.rarityPct !== null)
          bits.push(row.achievement.rarityPct + " %");
        if (row.achievement.type === "missable") bits.push("ratable");
        if (row.achievement.type === "progression") bits.push("progression");
        return bits.join(" · ");
      }
      color: row.achievement && row.achievement.hardcore ? Theme.hardcore : Theme.textDim
      font.pixelSize: Theme.fontTiny
      elide: Text.ElideRight
    }

    Text {
      width: parent.width
      text: hover.containsMouse && row.achievement ? row.achievement.description : ""
      visible: text !== ""
      color: Theme.textDim
      font.pixelSize: Theme.fontTiny
      wrapMode: Text.WordWrap
      maximumLineCount: 3
      elide: Text.ElideRight
    }
  }

  MouseArea {
    id: hover
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: Qt.PointingHandCursor
    onClicked: {
      if (row.achievement && row.achievement.url) Links.open(row.achievement.url);
    }
  }
}
