import QtQuick

/**
 * One thing in progress right now: a measured achievement ("3/5 chests") or a
 * running leaderboard attempt (a boss speedrun timer).
 *
 * Both are the same shape on screen -- a badge, a title, a figure and a bar --
 * so they share one delegate. The difference is where the figure comes from,
 * which the caller resolves before it gets here: this file renders, it does not
 * decide.
 */
Item {
  id: row

  /** Left-hand icon; empty renders a coloured placeholder instead. */
  property string badgeUrl: ""
  property string title: ""
  property string subtitle: ""
  /** Right-hand figure: "3/5", "1:02.35". */
  property string figure: ""
  /** 0-1, or a negative value to hide the bar (a timer has no known total). */
  property real fraction: -1
  property color accent: Theme.accent
  /** Opened on click, when there is one. */
  property string url: ""
  /**
   * False marks a figure that is an approximation rather than a reading -- a
   * wall clock standing in for rcheevos' per-frame counter. Stated on screen
   * with a "~", because a timer silently disagreeing with RetroArch's own by a
   * quarter of a second is exactly the kind of thing that erodes trust in a HUD.
   */
  property bool exact: true

  implicitHeight: content.implicitHeight

  Rectangle {
    anchors.fill: parent
    anchors.margins: -3
    radius: 4
    color: hover.containsMouse && row.url !== "" ? Theme.surface : "transparent"
  }

  Image {
    id: badge
    width: 26
    height: 26
    anchors { left: parent.left; top: parent.top }
    source: row.badgeUrl
    visible: source != ""
    fillMode: Image.PreserveAspectFit
    asynchronous: true
    cache: true
  }

  // Leaderboards have no badge art of their own; a tinted dot keeps the rows
  // aligned instead of letting the text jump left.
  Rectangle {
    width: 26
    height: 26
    radius: 4
    anchors { left: parent.left; top: parent.top }
    visible: !badge.visible
    color: Theme.tinted(row.accent, 0.18)
    border.width: 1
    border.color: Theme.tinted(row.accent, 0.5)
  }

  Column {
    id: content
    anchors { left: parent.left; leftMargin: 34; right: parent.right; top: parent.top }
    spacing: 3

    Item {
      width: parent.width
      implicitHeight: Math.max(titleText.implicitHeight, figureText.implicitHeight)

      Text {
        id: titleText
        anchors { left: parent.left; right: figureText.left; rightMargin: 6 }
        text: row.title
        color: Theme.text
        font.pixelSize: Theme.fontSmall
        elide: Text.ElideRight
      }

      Text {
        id: figureText
        anchors.right: parent.right
        text: (row.exact ? "" : "~") + row.figure
        color: row.accent
        font.pixelSize: Theme.fontSmall
        font.bold: true
      }
    }

    Rectangle {
      width: parent.width
      height: Theme.raBarHeight
      radius: Theme.raBarRadius
      color: Theme.raBarTrack
      visible: row.fraction >= 0

      Rectangle {
        // A minimum width keeps a barely-started bar visible, but zero has to
        // read as zero: a sliver on "0/13" says you have already found one.
        width: row.fraction <= 0
          ? 0
          : Math.max(2, parent.width * Math.min(1, row.fraction))
        height: parent.height
        radius: parent.radius
        color: row.accent
      }
    }

    Text {
      width: parent.width
      text: row.subtitle
      color: Theme.textDim
      font.pixelSize: Theme.fontTiny
      elide: Text.ElideRight
      visible: text !== "" && hover.containsMouse
    }
  }

  MouseArea {
    id: hover
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: row.url !== "" ? Qt.PointingHandCursor : Qt.ArrowCursor
    enabled: row.url !== ""
    onClicked: Links.open(row.url)
  }
}
