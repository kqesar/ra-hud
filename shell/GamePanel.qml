import QtQuick

/** Left bar: what is being played, and who is playing it. */
Item {
  id: root

  Column {
    id: top
    anchors { left: parent.left; right: parent.right; top: parent.top }
    spacing: Theme.gap

    Image {
      id: boxArt
      width: parent.width
      height: Math.min(width * 1.4, 260)
      source: !HudState.syncing && HudState.game && HudState.game.boxArtUrl
        ? HudState.game.boxArtUrl : ""
      visible: source != ""
      fillMode: Image.PreserveAspectFit
      asynchronous: true
      cache: true

      MouseArea {
        anchors.fill: parent
        cursorShape: Qt.PointingHandCursor
        enabled: HudState.game && HudState.game.url
        onClicked: Links.open(HudState.game.url)
      }
    }

    Text {
      id: title
      width: parent.width
      text: HudState.displayTitle
      color: titleHover.containsMouse ? Theme.accent : Theme.text
      font.pixelSize: Theme.fontBig
      font.bold: true
      font.underline: titleHover.containsMouse
      wrapMode: Text.WordWrap
      maximumLineCount: 3
      elide: Text.ElideRight

      MouseArea {
        id: titleHover
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        enabled: HudState.game && HudState.game.url
        onClicked: Links.open(HudState.game.url)
      }
    }

    Text {
      width: parent.width
      text: HudState.displaySubtitle
      color: Theme.textDim
      font.pixelSize: Theme.fontSmall
      elide: Text.ElideRight
    }

    Rectangle {
      width: parent.width
      height: rpText.implicitHeight + Theme.pad * 2
      radius: Theme.radius
      color: Theme.surface
      border.color: Theme.border
      border.width: 1
      visible: rpText.text !== ""

      Rectangle {
        width: 3
        radius: 2
        color: Theme.accent
        anchors { left: parent.left; top: parent.top; bottom: parent.bottom; margins: 6 }
      }

      Text {
        id: rpText
        anchors.fill: parent
        anchors.margins: Theme.pad
        anchors.leftMargin: Theme.pad + 6
        text: HudState.syncing
          ? "Synchronisation avec RetroAchievements…"
          : (HudState.game ? HudState.game.richPresence : "")
        color: HudState.syncing ? Theme.textDim : Theme.text
        font.pixelSize: Theme.fontBody
        wrapMode: Text.WordWrap
      }
    }

    Text {
      width: parent.width
      text: HudState.stale ? "· données figées (API injoignable)" : ""
      color: Theme.hardcore
      font.pixelSize: Theme.fontTiny
      visible: text !== ""
      wrapMode: Text.WordWrap
    }
  }

  // Library breakdown + account, pinned to the bottom of the bar.
  Column {
    anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
    spacing: Theme.gap

    // ---- per-console progression (RA's "Progression Status") --------------
    Column {
      width: parent.width
      spacing: 3
      visible: HudState.consoles.length > 0

      Rectangle { width: parent.width; height: 1; color: Theme.border }
      Item { width: 1; height: 3 }

      Text {
        text: "PROGRESSION PAR CONSOLE"
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        font.letterSpacing: 1.2
      }

      Row {
        spacing: 10
        Repeater {
          model: [
            { label: "Inachevés", color: Theme.textDim, dot: false },
            { label: "Beaten", color: Theme.raBeaten, dot: true },
            { label: "Mastered", color: Theme.raMastered, dot: true },
          ]
          Row {
            spacing: 3
            Rectangle {
              width: 6; height: 6; radius: 3
              color: modelData.color
              visible: modelData.dot
              anchors.verticalCenter: parent.verticalCenter
            }
            Text {
              text: modelData.label
              color: modelData.color
              font.pixelSize: Theme.fontTiny
              font.bold: modelData.dot
            }
          }
        }
      }

      Item { width: 1; height: 2 }

      Repeater {
        // Cap the list: the bar has finite height and the account block below
        // must stay visible. Sorted by library size, so the tail is noise.
        model: HudState.consoles.slice(0, 6)
        ConsoleProgress {
          width: parent.width
          console_: modelData
        }
      }

      Text {
        text: HudState.consoles.length > 6
          ? "+ " + (HudState.consoles.length - 6) + " autres consoles" : ""
        visible: text !== ""
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
      }
    }

    // ---- account ----------------------------------------------------------
    Item {
      width: parent.width
      height: accountCol.implicitHeight
      visible: HudState.profile !== null

      MouseArea {
        id: profileHover
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        enabled: HudState.profile && HudState.profile.url
        onClicked: Links.open(HudState.profile.url)
      }

      Column {
      id: accountCol
      width: parent.width
      spacing: 4

      Rectangle { width: parent.width; height: 1; color: Theme.border }
      Item { width: 1; height: 2 }

      Row {
        width: parent.width
        spacing: 8

        Image {
          id: avatar
          width: 40
          height: 40
          source: HudState.profile && HudState.profile.avatarUrl
            ? HudState.profile.avatarUrl : ""
          visible: source != ""
          fillMode: Image.PreserveAspectFit
          asynchronous: true
          cache: true
        }

        Column {
          width: parent.width - (avatar.visible ? avatar.width + 8 : 0)
          spacing: 1
          anchors.verticalCenter: parent.verticalCenter

          Text {
            width: parent.width
            text: HudState.profile ? HudState.profile.user : ""
            color: profileHover.containsMouse ? Theme.accent : Theme.text
            font.pixelSize: Theme.fontSmall
            font.bold: true
            font.underline: profileHover.containsMouse
            elide: Text.ElideRight
          }

          Text {
            width: parent.width
            text: HudState.profile
              ? Fmt.thousands(HudState.profile.totalPoints) + " pts au total" : ""
            color: Theme.textDim
            font.pixelSize: Theme.fontTiny
          }
        }
      }

      // Same wording as the RA profile page.
      Text {
        width: parent.width
        text: {
          const p = HudState.profile;
          if (!p || !p.rank) return "";
          let line = "Site Rank: #" + Fmt.thousands(p.rank);
          if (p.rankTotal) line += " of " + Fmt.thousands(p.rankTotal);
          if (p.topPct !== null) line += " (Top " + p.topPct.toFixed(2) + "%)";
          return line;
        }
        visible: text !== ""
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        wrapMode: Text.WordWrap
      }
      }
    }
  }
}
