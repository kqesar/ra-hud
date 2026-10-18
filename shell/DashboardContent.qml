import Quickshell
import Quickshell.Io
import QtQuick
import "logic/achievements.mjs" as A
import "logic/dashboard.mjs" as D

/**
 * What the dashboard shows, in three tabs, without the window around it:
 * Dashboard.qml puts it in a floating window, the capture mode (Capture.qml)
 * in an item of a fixed size for the visual tests.
 *
 *   Jeu              the whole list with every description, grouped by place
 *                    in play order, then by subset; the site's achievement of
 *                    the week; what is within reach, uncapped; every
 *                    leaderboard with where you stand.
 *   Soirées & bilan  where the last sitting ended and the game evening by
 *                    evening; every game over the last week and month.
 *   Technique        how the daemon sees the game, how often "À faire
 *                    maintenant" was followed, the requests sent to
 *                    RetroAchievements in the last hour, the release running.
 *
 * It reads the same HudState the bars do and reuses their rows; nothing here
 * is computed that the daemon did not publish.
 */
Rectangle {
  id: content

  /** Set by the capture mode, which shows each tab in turn. */
  property string forcedTab: ""
  /**
   * The tab shown. Opens where `D.openingTab` says, and follows a game being
   * loaded while open; a click takes over from there.
   */
  property string tab: forcedTab !== "" ? forcedTab : D.openingTab(Prefs.dashboardTab, HudState.game !== null)

  signal closeRequested()

  color: Theme.bg

  /** Earned in the mode played, like every daemon-side block. */
  function earned(a) { return HudState.earnedInMode(a); }

  /**
   * Missing achievements grouped by their first place, places in the order the
   * set first reaches them -- the same rule as the bar's "Lieu" sort -- then
   * each subset as a group of its own.
   */
  readonly property var groups: A.groupForDashboard(HudState.achievements, HudState.hardcore)

  /** Everything the set ties to the room you are in, unearned, uncapped. */
  readonly property var hereAll: HudState.currentPlace === "" ? []
    : HudState.achievements.filter(a => !content.earned(a)
                                        && a.places && a.places.indexOf(HudState.currentPlace) >= 0)

  /** The release the panel runs from; none in a checkout. See scripts/deploy.sh. */
  property string revision: ""

  FileView {
    path: Quickshell.shellDir + "/../REVISION"
    printErrors: false
    onLoaded: content.revision = text()
  }

  // ---- header: title, tabs, close ---------------------------------------------
  Column {
    id: header
    anchors { top: parent.top; left: parent.left; right: parent.right; margins: Theme.pad * 1.5 }
    spacing: Theme.gap

    Item {
      width: parent.width
      height: titleText.implicitHeight

      Text {
        id: titleText
        anchors { left: parent.left; right: closeText.left; rightMargin: Theme.gap }
        text: HudState.game ? HudState.game.title : "Aucun jeu chargé"
        color: Theme.text
        font.pixelSize: Theme.fontBig
        font.bold: true
        elide: Text.ElideRight
      }

      Text {
        id: closeText
        anchors { right: parent.right; verticalCenter: parent.verticalCenter }
        text: "Fermer"
        color: closeArea.containsMouse ? Theme.accent : Theme.textDim
        font.pixelSize: Theme.fontSmall

        MouseArea {
          id: closeArea
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: content.closeRequested()
        }
      }
    }

    Row {
      spacing: 6

      Repeater {
        model: D.TABS

        Chip {
          required property var modelData
          label: modelData.label
          active: content.tab === modelData.key
          onClicked: {
            content.tab = modelData.key;
            Prefs.dashboardTab = modelData.key;
          }
        }
      }
    }
  }

  Flickable {
    anchors {
      top: header.bottom
      left: parent.left
      right: parent.right
      bottom: parent.bottom
      leftMargin: Theme.pad * 1.5
      rightMargin: Theme.pad * 1.5
      topMargin: Theme.gap * 1.5
      bottomMargin: Theme.pad * 1.5
    }
    contentHeight: page.item ? page.item.implicitHeight : 0
    clip: true

    Loader {
      id: page
      width: parent.width
      sourceComponent: content.tab === "game" ? gameTab
        : content.tab === "evenings" ? eveningsTab
        : techTab
    }
  }

  // ---- shared pieces ------------------------------------------------------------
  component Heading: Text {
    color: Theme.accent
    font.pixelSize: Theme.fontTiny
    font.letterSpacing: 1.2
  }

  component Placeholder: Text {
    width: parent.width
    color: Theme.textDim
    font.pixelSize: Theme.fontSmall
    wrapMode: Text.WordWrap
  }

  // ---- Jeu --------------------------------------------------------------------
  Component {
    id: gameTab

    Row {
      spacing: Theme.pad * 2

      // The whole list, by place.
      Column {
        width: (parent.width - parent.spacing) * 0.55
        spacing: Theme.gap

        Placeholder {
          visible: HudState.game === null
          text: "Aucun jeu chargé : la liste des succès et les classements suivent le jeu lancé."
        }

        Placeholder {
          visible: HudState.game !== null && content.groups.length === 0 && HudState.achievements.length > 0
          text: "Tout est obtenu dans ce mode."
        }

        // Only with something under it: a heading over nothing read as a
        // list that failed to load.
        Heading {
          text: "SUCCÈS MANQUANTS, PAR LIEU"
          visible: content.groups.length > 0
        }

        Repeater {
          model: content.groups

          Column {
            required property var modelData
            width: parent.width
            spacing: 6

            Text {
              width: parent.width
              text: (modelData.set !== null ? modelData.set.toUpperCase()
                     : modelData.place === "" ? "SANS LIEU" : modelData.place.toUpperCase())
                + " · " + modelData.rows.length + " sur " + modelData.total
              color: Theme.textDim
              font.pixelSize: Theme.fontTiny
              font.letterSpacing: 1
            }

            Repeater {
              model: modelData.rows

              AchievementRow {
                required property var modelData
                width: parent.width
                achievement: modelData
                describe: true
                showPlace: false
              }
            }
          }
        }
      }

      // The week, reach, boards.
      Column {
        width: (parent.width - parent.spacing) * 0.45
        spacing: Theme.gap

        // The site's weekly event, whatever its game: the dashboard is where
        // the panel says what is going on beyond the game loaded.
        Heading {
          text: "SUCCÈS DE LA SEMAINE"
          visible: HudState.weekly !== null
        }

        TrackerRow {
          width: parent.width
          visible: HudState.weekly !== null
          badgeUrl: HudState.weekly ? HudState.weekly.badgeUrl || "" : ""
          title: HudState.weekly ? HudState.weekly.title : ""
          subtitle: HudState.weekly ? HudState.weekly.description : ""
          url: HudState.weekly ? HudState.weekly.url : ""
          accent: Theme.accent
          figure: HudState.weekly ? HudState.weekly.points + " pts" : ""
          note: {
            const w = HudState.weekly;
            if (!w) return "";
            const where = HudState.weeklyRow !== null ? "ce jeu" : w.gameTitle + " (" + w.console + ")";
            return where + (HudState.weeklyEarned === true ? " · obtenu" : "");
          }
          fraction: -1
        }

        Item { width: 1; height: Theme.gap; visible: HudState.weekly !== null }

        Heading {
          text: HudState.currentPlace === "" ? "À PORTÉE" : "À PORTÉE · " + HudState.currentPlace.toUpperCase()
          visible: content.hereAll.length > 0 || HudState.hereElsewhere.length > 0
        }

        Repeater {
          model: content.hereAll
          AchievementRow {
            required property var modelData
            width: parent.width
            achievement: modelData
            describe: true
          }
        }

        Repeater {
          model: HudState.hereElsewhere
          TrackerRow {
            width: parent.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            subtitle: modelData.description
            url: modelData.url || ""
            accent: Theme.ok
            figure: modelData.points + " pts"
            note: modelData.imminent.join("   ")
            fraction: -1
          }
        }

        Item { width: 1; height: Theme.gap; visible: HudState.boards.length > 0 }

        Heading {
          text: "CLASSEMENTS"
          visible: HudState.boards.length > 0
        }

        Repeater {
          model: HudState.boards

          Item {
            required property var modelData
            width: parent.width
            height: boardTitle.implicitHeight + boardNote.implicitHeight + 2

            Text {
              id: boardTitle
              anchors { left: parent.left; right: boardBest.left; rightMargin: 8 }
              text: modelData.title
              color: Theme.text
              font.pixelSize: Theme.fontSmall
              elide: Text.ElideRight
            }
            Text {
              id: boardBest
              anchors.right: parent.right
              text: modelData.best !== null
                ? modelData.best + (modelData.rank !== null ? " · #" + Fmt.thousands(modelData.rank) : "")
                : "—"
              color: modelData.best !== null ? Theme.raBarHardcoreEnd : Theme.textDim
              font.pixelSize: Theme.fontSmall
              font.bold: modelData.best !== null
            }
            Text {
              id: boardNote
              anchors { left: parent.left; right: parent.right; top: boardTitle.bottom }
              text: modelData.top !== null ? "#1 " + modelData.top + (modelData.topUser ? " (" + modelData.topUser + ")" : "") : ""
              color: Theme.textDim
              font.pixelSize: Theme.fontTiny
              elide: Text.ElideRight
            }
          }
        }
      }
    }
  }

  // ---- Soirées & bilan ----------------------------------------------------------
  Component {
    id: eveningsTab

    Row {
      spacing: Theme.pad * 2

      // This game, evening by evening.
      Column {
        width: (parent.width - parent.spacing) * 0.5
        spacing: Theme.gap

        Heading { text: "SOIRÉES SUR CE JEU" }

        Placeholder {
          visible: HudState.game === null
          text: "Les soirées d'un jeu s'affichent quand il est lancé."
        }

        Placeholder {
          visible: HudState.game !== null && evenings.count === 0 && HudState.lastTime === null
          text: "Première soirée sur ce jeu."
        }

        Text {
          width: parent.width
          visible: HudState.lastTime !== null
          text: HudState.lastTime
            ? "La dernière fois, " + Fmt.ago(Clock.now() - Date.parse(HudState.lastTime.endedAt))
              + " : " + HudState.lastTime.presence
            : ""
          color: Theme.text
          font.pixelSize: Theme.fontSmall
          wrapMode: Text.WordWrap
        }

        Repeater {
          id: evenings
          model: HudState.onThisGame ? HudState.onThisGame.byEvening : []

          Text {
            required property var modelData
            width: parent.width
            text: {
              const d = new Date(modelData.day + "T12:00:00");
              const date = d.toLocaleDateString(Qt.locale("fr_FR"), "d MMM yyyy");
              let line = date + " · " + Fmt.playtime(modelData.ms / 1000);
              if (modelData.sessions > 1) line += " · " + modelData.sessions + " parties";
              if (modelData.unlocks > 0) line += " · " + modelData.unlocks + " succès · " + Fmt.thousands(modelData.points) + " pts";
              return line;
            }
            color: Theme.textDim
            font.pixelSize: Theme.fontSmall
            elide: Text.ElideRight
          }
        }
      }

      // Every game, the last week and month: what the session log knows
      // beyond the game loaded. Finished sittings only, like the evenings.
      Column {
        width: (parent.width - parent.spacing) * 0.5
        spacing: Theme.gap

        Placeholder {
          visible: HudState.overview === null
          text: "Pas encore de séance terminée dans le journal."
        }

        Repeater {
          model: HudState.overview
            ? [{ label: "BILAN · 7 JOURS", period: HudState.overview.week },
               { label: "BILAN · 30 JOURS", period: HudState.overview.month }]
            : []

          Column {
            required property var modelData
            width: parent.width
            spacing: 2

            Heading { text: modelData.label }
            Text {
              width: parent.width
              text: Fmt.periodLine(modelData.period)
              color: Theme.text
              font.pixelSize: Theme.fontSmall
              elide: Text.ElideRight
            }
            Repeater {
              model: modelData.period.games.slice(0, 8)
              Text {
                required property var modelData
                width: parent.width
                text: Fmt.periodGameLine(modelData)
                color: Theme.textDim
                font.pixelSize: Theme.fontSmall
                elide: Text.ElideRight
              }
            }
            Item { width: 1; height: Theme.gap }
          }
        }
      }
    }
  }

  // ---- Technique ----------------------------------------------------------------
  Component {
    id: techTab

    Row {
      spacing: Theme.pad * 2

      Column {
        width: (parent.width - parent.spacing) * 0.5
        spacing: Theme.gap

        Heading { text: "CE QUE VOIT LE DAEMON" }

        Placeholder {
          visible: !HudState.hasData
          text: "Pas encore d'état publié par le daemon."
        }

        Repeater {
          model: D.techLines(HudState.data, HudState.live)

          Text {
            required property var modelData
            width: parent.width
            text: modelData.label + " : " + modelData.value
            color: modelData.warn ? Theme.warn : Theme.text
            font.pixelSize: Theme.fontSmall
            wrapMode: Text.WordWrap
          }
        }

        // The panel's own degradation notes, with their explanation in full.
        Repeater {
          model: HudState.degraded

          Text {
            required property var modelData
            width: parent.width
            text: modelData.detail
            color: Theme.warn
            font.pixelSize: Theme.fontSmall
            wrapMode: Text.WordWrap
          }
        }

        Item { width: 1; height: Theme.gap }

        // Whether "À faire maintenant" earns its place: how often the unlock
        // followed what it showed. A share, not a proof of each condition.
        Heading { text: "À FAIRE MAINTENANT · 30 JOURS" }
        Placeholder {
          text: D.suggestionLine(HudState.suggestions) || "Aucune suggestion affichée sur 30 jours."
          color: Theme.text
        }

        Item { width: 1; height: Theme.gap }

        Heading { text: "VERSION" }
        Text {
          width: parent.width
          text: "Panel : " + D.revisionLabel(content.revision)
          color: Theme.text
          font.pixelSize: Theme.fontSmall
        }
      }

      // What the daemon asked RetroAchievements for in the last hour. RA
      // publishes no limit and answers bursts with 429; seeing the count,
      // and any 429 in amber, beats finding out in the journal.
      Column {
        width: (parent.width - parent.spacing) * 0.5
        spacing: Theme.gap

        Heading { text: "REQUÊTES RA · DERNIÈRE HEURE" }

        Placeholder {
          visible: HudState.requests === null
          text: "Pas encore de relevé : il arrive dans les cinq minutes qui suivent le démarrage."
        }

        Text {
          width: parent.width
          visible: HudState.requests !== null
          text: Fmt.requestsLine(HudState.requests)
          color: HudState.requests && HudState.requests.throttled > 0 ? Theme.warn : Theme.text
          font.pixelSize: Theme.fontSmall
        }
        Repeater {
          model: HudState.requests ? HudState.requests.byEndpoint.slice(0, 10) : []
          Text {
            required property var modelData
            width: parent.width
            text: Fmt.requestEndpointLine(modelData)
            color: Theme.textDim
            font.pixelSize: Theme.fontSmall
            elide: Text.ElideRight
          }
        }
      }
    }
  }
}
