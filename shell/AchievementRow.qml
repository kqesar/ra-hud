import QtQuick

/** One achievement. Click opens its RetroAchievements page. */
Item {
  id: row

  property var achievement: null
  property bool showRarity: true
  /** Always show the description, as the dashboard does; the bar keeps it on hover. */
  property bool describe: false
  /** Off where the place is already the heading the row sits under. */
  property bool showPlace: true
  /** Pinned as the evening's goal; a right click toggles it. */
  readonly property bool pinned: achievement && HudState.game
    ? Prefs.isPinned(HudState.game.id, achievement.id) : false

  /**
   * RA's three achievement types, in French. Anything else RA may add later
   * falls through to an empty label and simply renders no badge, rather than
   * putting a raw API string like "win_condition" in front of the player.
   */
  /**
   * The "latest unlock" row is fed a recent-unlock record, whose shape carries
   * no `unlocked` field -- it is unlocked by construction. Normalising here
   * keeps every binding below from having to know which of the two shapes it got.
   */
  readonly property bool isUnlocked: {
    if (!achievement) return false;
    return achievement.unlocked === undefined ? true : achievement.unlocked === true;
  }

  /** Gold for a hardcore unlock, grey for a softcore one -- the progress bar's
   *  own two colours. A still-locked achievement stays neutral: it has no mode. */
  readonly property color metaColor: {
    if (!achievement) return Theme.textDim;
    if (!isUnlocked) return Theme.textDim;
    return Theme.modeColor(achievement.hardcore === true);
  }

  readonly property string typeLabel: {
    if (!achievement) return "";
    switch (achievement.type) {
      case "missable": return "MANQUABLE";
      case "progression": return "PROGRESSION";
      case "win_condition": return "VICTOIRE";
      default: return "";
    }
  }
  /** The site's achievement of the week: worth knowing on the row itself. */
  readonly property bool isWeekly: achievement !== null && HudState.weekly !== null
    && HudState.weekly.achievementId === achievement.id
  /** The subset it belongs to ("LOW%"), empty for the core set. */
  readonly property string setLabel: achievement && achievement.set ? achievement.set.toUpperCase() : ""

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
    opacity: row.isUnlocked ? 1.0 : 0.38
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
      text: row.achievement ? (row.pinned ? "★ " : "") + row.achievement.title : ""
      color: hover.containsMouse ? Theme.accent : Theme.text
      font.pixelSize: Theme.fontSmall
      font.bold: row.isUnlocked
      elide: Text.ElideRight
    }

    Row {
      width: parent.width
      spacing: 5

      // Colour, not shape, is what survives peripheral vision at 10 px. Same
      // hue as the matching filter chip, so the chips read as this badge's key.
      Rectangle {
        readonly property color tint: Theme.typeColor(
          row.achievement ? row.achievement.type : "")

        anchors.verticalCenter: parent.verticalCenter
        width: typeText.implicitWidth + 8
        height: typeText.implicitHeight + 2
        radius: 2
        visible: row.typeLabel !== ""
        color: Theme.tinted(tint, 0.18)
        border.width: 1
        border.color: Theme.tinted(tint, 0.6)

        Text {
          id: typeText
          anchors.centerIn: parent
          text: row.typeLabel
          color: parent.tint
          font.pixelSize: Theme.fontTiny - 1
          font.bold: true
          font.letterSpacing: 0.5
        }
      }

      Rectangle {
        anchors.verticalCenter: parent.verticalCenter
        width: weekText.implicitWidth + 8
        height: weekText.implicitHeight + 2
        radius: 2
        visible: row.isWeekly
        color: Theme.tinted(Theme.accent, 0.18)
        border.width: 1
        border.color: Theme.tinted(Theme.accent, 0.6)

        Text {
          id: weekText
          anchors.centerIn: parent
          text: "SEMAINE"
          color: Theme.accent
          font.pixelSize: Theme.fontTiny - 1
          font.bold: true
          font.letterSpacing: 0.5
        }
      }

      // Which subset, in the neutral grey of everything that is context rather
      // than state: the type's colour already carries the meaning.
      Rectangle {
        anchors.verticalCenter: parent.verticalCenter
        width: setText.implicitWidth + 8
        height: setText.implicitHeight + 2
        radius: 2
        visible: row.setLabel !== ""
        color: "transparent"
        border.width: 1
        border.color: Theme.border

        Text {
          id: setText
          anchors.centerIn: parent
          text: row.setLabel
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny - 1
          font.bold: true
          font.letterSpacing: 0.5
        }
      }

      Text {
        anchors.verticalCenter: parent.verticalCenter
        text: {
          if (!row.achievement) return "";
          let bits = [row.achievement.points + " pts"];
          if (row.showRarity) {
            const rarity = HudState.rarityOf(row.achievement);
            // "HC" spells out that this is the hardcore population, not the
            // softcore figure the RA game page shows by default.
            if (rarity !== null)
              bits.push(Fmt.percent(rarity) + (HudState.hardcore ? " HC" : ""));
          }
          // Last, so it is what elides when the line runs out of room. The first
          // place and a count for the rest: almost always there is only one.
          const place = row.showPlace ? Fmt.placeLabel(row.achievement.places) : "";
          if (place !== "") bits.push(place);
          return bits.join(" · ");
        }
        color: row.metaColor
        font.pixelSize: Theme.fontTiny
        elide: Text.ElideRight
      }
    }

    Text {
      width: parent.width
      // Paused, the player is reading the bar: every description shows. On
      // hover, the right-click action is spelled out, since nothing else on a
      // pointer-only panel would reveal it.
      text: {
        if (!row.achievement) return "";
        if (hover.containsMouse)
          return row.achievement.description
            + (row.achievement.unlocked ? "" : (row.pinned ? "\nClic droit : retirer de l'objectif"
                                                           : "\nClic droit : épingler comme objectif"));
        return HudState.paused || row.describe ? row.achievement.description : "";
      }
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
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    onClicked: mouse => {
      if (!row.achievement) return;
      if (mouse.button === Qt.RightButton) {
        if (HudState.game && !row.achievement.unlocked) Prefs.togglePin(HudState.game.id, row.achievement.id);
        return;
      }
      if (row.achievement.url) Links.open(row.achievement.url);
    }
  }
}
