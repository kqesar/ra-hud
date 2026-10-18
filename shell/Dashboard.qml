import Quickshell
import QtQuick
import "logic/achievements.mjs" as A

/**
 * The on-demand dashboard: what the bars cannot carry in 291 pixels.
 *
 * An ordinary window rather than a third layer-shell surface: the second screen
 * is in use while playing, so this is opened when wanted and moved, resized,
 * parked on another desktop or closed like any window. It reads the same
 * HudState the bars do and reuses their rows; nothing here is computed that the
 * daemon did not publish.
 *
 *   - the whole list with every description, grouped by place in play order,
 *     then by subset;
 *   - the site's achievement of the week, whatever its game;
 *   - what is within reach, without the bar's row cap;
 *   - every leaderboard with where you stand, not only the one running;
 *   - the game evening by evening, from the session log;
 *   - every game over the last week and month;
 *   - the requests sent to RetroAchievements in the last hour.
 */
FloatingWindow {
  id: window

  title: "ra-hud — " + (HudState.game ? HudState.game.title : "tableau de bord")
  implicitWidth: 1040
  implicitHeight: 760
  minimumSize: Qt.size(720, 480)
  color: Theme.bg

  // Closing the window from the window manager must close it here too, or the
  // bar's button would need two clicks to bring it back.
  onVisibleChanged: if (!visible) Ui.dashboardOpen = false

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
    : HudState.achievements.filter(a => !window.earned(a)
                                        && a.places && a.places.indexOf(HudState.currentPlace) >= 0)

  Flickable {
    anchors.fill: parent
    anchors.margins: Theme.pad * 1.5
    contentHeight: page.implicitHeight
    clip: true

    Column {
      id: page
      width: parent.width
      spacing: Theme.gap * 1.5

      // ---- header -------------------------------------------------------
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
            onClicked: Ui.dashboardOpen = false
          }
        }
      }

      Row {
        width: parent.width
        spacing: Theme.pad * 2

        // ---- left: the whole list, by place ---------------------------------
        Column {
          width: (parent.width - parent.spacing) * 0.55
          spacing: Theme.gap

          Text {
            text: "SUCCÈS MANQUANTS, PAR LIEU"
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
          }

          Repeater {
            model: window.groups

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

        // ---- right: reach, boards, evenings -----------------------------------
        Column {
          width: (parent.width - parent.spacing) * 0.45
          spacing: Theme.gap

          // The site's weekly event, whatever its game: the dashboard is where
          // the panel says what is going on beyond the game loaded.
          Text {
            text: "SUCCÈS DE LA SEMAINE"
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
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

          Text {
            text: HudState.currentPlace === "" ? "À PORTÉE" : "À PORTÉE · " + HudState.currentPlace.toUpperCase()
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
            visible: window.hereAll.length > 0 || HudState.hereElsewhere.length > 0
          }

          Repeater {
            model: window.hereAll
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

          Item { width: 1; height: Theme.gap }

          Text {
            text: "CLASSEMENTS"
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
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

          Item { width: 1; height: Theme.gap }

          Text {
            text: "SOIRÉES"
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
            visible: evenings.count > 0 || HudState.lastTime !== null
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

          // Every game, the last week and month: what the session log knows
          // beyond the game loaded. Finished sittings only, like the evenings.
          Repeater {
            model: HudState.overview
              ? [{ label: "BILAN · 7 JOURS", period: HudState.overview.week },
                 { label: "BILAN · 30 JOURS", period: HudState.overview.month }]
              : []

            Column {
              required property var modelData
              width: parent.width
              spacing: 2

              Item { width: 1; height: Theme.gap }

              Text {
                text: modelData.label
                color: Theme.accent
                font.pixelSize: Theme.fontTiny
                font.letterSpacing: 1.2
              }
              Text {
                width: parent.width
                text: Fmt.periodLine(modelData.period)
                color: Theme.text
                font.pixelSize: Theme.fontSmall
                elide: Text.ElideRight
              }
              Repeater {
                model: modelData.period.games.slice(0, 5)
                Text {
                  required property var modelData
                  width: parent.width
                  text: Fmt.periodGameLine(modelData)
                  color: Theme.textDim
                  font.pixelSize: Theme.fontSmall
                  elide: Text.ElideRight
                }
              }
            }
          }

          // What the daemon asked RetroAchievements for in the last hour. RA
          // publishes no limit and answers bursts with 429; seeing the count,
          // and any 429 in amber, beats finding out in the journal.
          Item { width: 1; height: Theme.gap; visible: HudState.requests !== null }

          Text {
            text: "REQUÊTES RA · DERNIÈRE HEURE"
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
            visible: HudState.requests !== null
          }
          Text {
            width: parent.width
            visible: HudState.requests !== null
            text: Fmt.requestsLine(HudState.requests)
            color: HudState.requests && HudState.requests.throttled > 0 ? Theme.warn : Theme.text
            font.pixelSize: Theme.fontSmall
          }
          Repeater {
            model: HudState.requests ? HudState.requests.byEndpoint.slice(0, 6) : []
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
}
