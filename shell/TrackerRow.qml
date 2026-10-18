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
  /** A right click on the row, for callers that give it a meaning (unpinning). */
  signal secondaryClicked()
  /** Right-hand figure: "3/5", "1:02.35". */
  property string figure: ""
  /**
   * A always-visible second line, dim and small: "4 essais · record 0:16.10".
   * Distinct from `subtitle`, which only appears on hover -- a note is worth
   * screen space of its own, a description is not.
   */
  property string note: ""
  /** The note's colour; dim unless the note is the news (a personal best). */
  property color noteColor: Theme.textDim
  /**
   * A second dim line, below `note`.
   *
   * Split from it rather than concatenated because the two answer different
   * questions and come from different places: `note` is this evening, kept by
   * the daemon's own session log, while this carries where the board stands on
   * RA. Running them together on one line made a row that read as one fact when
   * it was two.
   */
  property string extraNote: ""
  /**
   * Overrides the figure's colour when it means something beyond the row's
   * accent -- a running clock still under your personal best. Empty keeps the
   * accent, which is the answer whenever no comparison is available.
   */
  property color figureColor: "transparent"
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
  /**
   * Past values for this row, oldest first -- the attempts you have already made
   * at this leaderboard tonight. Fewer than two points is not a trend, so the
   * sparkline stays hidden rather than drawing a single bar that means nothing.
   *
   * A Row of thin Rectangles rather than a Canvas: a Canvas allocates an FBO and
   * repaints through the scene graph's slow path, which is a lot of machinery for
   * eight bars in a 291 px bar that is redrawn whenever an attempt ends.
   */
  property var spark: []
  /**
   * True when a smaller value is the better one, which is every speedrun board.
   * It decides which end of the range gets the accent colour.
   */
  property bool sparkLowerIsBetter: true
  /**
   * Turning true plays one gold sweep across the row -- a personal best landing.
   * Once, never looping, for the same reason as the unlock sweep: this sits in
   * peripheral vision beside a game.
   */
  property bool celebrate: false
  onCelebrateChanged: if (celebrate) recordSweep.restart()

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
        text: Fmt.approximate(row.figure, row.exact)
        color: row.figureColor.a > 0 ? row.figureColor : row.accent
        font.pixelSize: Theme.fontSmall
        font.bold: true
        // A clock crossing your personal best should be noticed, not startle:
        // it happens mid-attempt, in peripheral vision.
        Behavior on color { ColorAnimation { duration: 250 } }
      }
    }

    Text {
      width: parent.width
      text: row.note
      color: row.noteColor
      font.pixelSize: Theme.fontTiny
      // Wraps rather than elides: on a radar row this line carries the actual
      // answer ("Bombs possessed ↑"), and half of it is not an answer. Two lines
      // is the ceiling -- past that the bar has no room for the rows below.
      wrapMode: Text.WordWrap
      maximumLineCount: 2
      elide: Text.ElideRight
      visible: text !== ""
    }

    Text {
      width: parent.width
      text: row.extraNote
      color: Theme.textDim
      font.pixelSize: Theme.fontTiny
      elide: Text.ElideRight
      visible: text !== ""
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

    // Attempt history. Normalised over its own range, so the shape is the
    // information -- these are frames, seconds or points depending on the board,
    // and no shared scale exists between them.
    Row {
      id: sparkline
      width: parent.width
      height: 14
      spacing: 2
      visible: row.spark !== undefined && row.spark.length > 1

      readonly property real lowest: Math.min.apply(null, row.spark)
      readonly property real highest: Math.max.apply(null, row.spark)

      Repeater {
        model: sparkline.visible ? row.spark : []

        Rectangle {
          // Equal share of the width, minus the spacing between bars.
          width: Math.max(2, (sparkline.width - (row.spark.length - 1) * sparkline.spacing)
                             / row.spark.length)
          // A flat run must not collapse to nothing: identical attempts are a
          // real result, and an empty strip would read as missing data.
          readonly property real fraction: sparkline.highest === sparkline.lowest
            ? 1
            : (modelData - sparkline.lowest) / (sparkline.highest - sparkline.lowest)
          height: Math.max(2, sparkline.height * (0.25 + 0.75 * (row.sparkLowerIsBetter
            ? 1 - fraction
            : fraction)))
          anchors.bottom: parent.bottom
          radius: 1
          // The best attempt of the evening is the one worth spotting at a glance.
          color: (row.sparkLowerIsBetter ? modelData === sparkline.lowest
                                         : modelData === sparkline.highest)
            ? row.accent
            : Theme.tinted(row.accent, 0.35)
        }
      }
    }

    Text {
      width: parent.width
      text: row.subtitle
      color: Theme.textDim
      font.pixelSize: Theme.fontTiny
      elide: Text.ElideRight
      // Paused, the bar is being read rather than glanced at.
      visible: text !== "" && (hover.containsMouse || HudState.paused)
    }
  }

  // Clipped on its own, so the sweep stays inside the row without clipping the
  // hover background that deliberately overhangs it.
  Item {
    anchors.fill: parent
    clip: true

    Rectangle {
      id: recordBand
      width: parent.width * 0.6
      height: parent.height
      x: -width
      opacity: 0
      gradient: Gradient {
        orientation: Gradient.Horizontal
        GradientStop { position: 0.0; color: "transparent" }
        GradientStop { position: 0.5; color: Theme.tinted(Theme.raMastered, 0.5) }
        GradientStop { position: 1.0; color: "transparent" }
      }
    }
  }

  SequentialAnimation {
    id: recordSweep
    ParallelAnimation {
      NumberAnimation {
        target: recordBand; property: "x"
        from: -recordBand.width; to: row.width
        duration: 1400; easing.type: Easing.InOutQuad
      }
      SequentialAnimation {
        NumberAnimation { target: recordBand; property: "opacity"; to: 1; duration: 150 }
        PauseAnimation { duration: 950 }
        NumberAnimation { target: recordBand; property: "opacity"; to: 0; duration: 300 }
      }
    }
  }

  MouseArea {
    id: hover
    anchors.fill: parent
    hoverEnabled: true
    cursorShape: row.url !== "" ? Qt.PointingHandCursor : Qt.ArrowCursor
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    onClicked: mouse => {
      if (mouse.button === Qt.RightButton) row.secondaryClicked();
      else if (row.url !== "") Links.open(row.url);
    }
  }
}
