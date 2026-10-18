import QtQuick
import "logic/achievements.mjs" as A

/**
 * Right bar: progress, the latest unlock, and the full achievement list with
 * filtering and sorting. Every row opens its RetroAchievements page on click.
 */
Item {
  id: root

  // Filter and sort live in Prefs so the choice survives a restart.
  readonly property string filter: Prefs.filter
  readonly property string typeFilter: Prefs.typeFilter
  readonly property string sortKey: Prefs.sortKey
  readonly property bool ascending: Prefs.ascending
  /**
   * The place filter only bites while there is a place to filter on: leave the
   * dungeon and the full list comes back, with the choice kept for the next one.
   */
  readonly property bool placeFilter: Prefs.hereOnly && HudState.hasPlaces && HudState.currentPlace !== ""
  /**
   * The core set, one subset, or everything -- only on a game that has
   * subsets, and only for a subset this game has. See `effectiveSetFilter`.
   */
  readonly property string setFilter: A.effectiveSetFilter(Prefs.setFilter, HudState.subsets)
  /** A place sort chosen on a set that names its places falls back to RA's order elsewhere. */
  readonly property string effectiveSort: sortKey === "place" && !HudState.hasPlaces ? "order" : sortKey

  /** Selecting the active type again clears the filter -- no "all" chip needed. */
  function toggleType(type) {
    Prefs.typeFilter = Prefs.typeFilter === type ? "" : type;
  }

  /**
   * One chip per sort key, direction folded into the active one.
   *
   * The direction used to be a fourth row of its own. Clicking the already
   * selected key to flip it is the same two states in one control, and buys back
   * the row the type filter now occupies.
   */
  function chooseSort(key) {
    if (Prefs.sortKey === key) Prefs.ascending = !Prefs.ascending;
    else Prefs.sortKey = key;
  }

  /**
   * The game beaten or mastered during this sitting: said in the latest-unlock
   * header for twenty seconds -- it lands with the deciding unlock, which is
   * already being celebrated there. Never for a game that arrives already
   * beaten: a first sight, or another game, sets the baseline instead, the
   * same guard as the unlock's own celebration.
   */
  property string awardMoment: ""
  readonly property int awardRank: A.awardRank(HudState.award)
  readonly property var awardGame: HudState.game ? HudState.game.id : null
  property int lastAwardRank: -1
  property var lastAwardGame: null
  onAwardRankChanged: noteAward()
  onAwardGameChanged: noteAward()

  function noteAward() {
    if (root.awardGame === null) return;
    if (root.lastAwardRank >= 0 && root.awardGame === root.lastAwardGame && root.awardRank > root.lastAwardRank) {
      root.awardMoment = "JEU " + HudState.awardLabel;
      awardTimer.restart();
    }
    root.lastAwardRank = root.awardRank;
    root.lastAwardGame = root.awardGame;
  }

  Timer {
    id: awardTimer
    interval: 20000
    onTriggered: root.awardMoment = ""
  }

  function sortLabel(key, text) {
    if (root.sortKey !== key) return text;
    return text + (root.ascending ? " ▲" : " ▼");
  }

  readonly property var visibleAchievements: {
    const all = HudState.syncing ? [] : HudState.achievements;
    if (!all || all.length === 0) return [];

    const rows = all.filter(a => {
      if (!A.inSet(a, root.setFilter)) return false;
      if (root.typeFilter !== "" && a.type !== root.typeFilter) return false;
      if (root.placeFilter && a.places.indexOf(HudState.currentPlace) < 0) return false;
      if (root.filter === "missing") return !a.unlocked;
      if (root.filter === "unlocked") return a.unlocked;
      return true;
    });

    // Places rank against the whole set, so a filter hiding a dungeon's first
    // achievement does not move the dungeon.
    return A.sortAchievements(rows, all, root.effectiveSort, root.ascending, HudState.hardcore);
  }

  /**
   * The latest unlock's rarity in the mode played, from the full list (the
   * recent rows carry no rates). Under 5 % it is a rare unlock: a moment worth
   * marking more than the ordinary one, and the threshold the RA site itself
   * reads as rare.
   */
  readonly property real latestRarity: {
    if (!latestUnlock) return -1;
    const full = HudState.achievements.find(a => a.id === latestUnlock.id);
    const value = full ? HudState.rarityOf(full) : null;
    return value === null ? -1 : value;
  }
  readonly property bool latestIsRare: latestRarity >= 0 && latestRarity < 5

  readonly property var latestUnlock: {
    const rows = HudState.recent;
    return rows && rows.length > 0 ? rows[0] : null;
  }

  Column {
    id: header
    anchors { left: parent.left; right: parent.right; top: parent.top }
    spacing: Theme.gap

    Item {
      width: parent.width
      height: progressLabel.implicitHeight

      Text {
        id: progressLabel
        text: "PROGRESSION"
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        font.letterSpacing: 1.5
      }

      // Opens the on-demand dashboard: everything the bar has no room for.
      Text {
        anchors.right: parent.right
        text: Ui.dashboardOpen ? "fermer le tableau" : "tableau de bord ⤢"
        color: dashArea.containsMouse ? Theme.accent : Theme.textDim
        font.pixelSize: Theme.fontTiny

        MouseArea {
          id: dashArea
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: Ui.toggleDashboard()
        }
      }
    }

    Row {
      spacing: 8
      visible: HudState.progress !== null && !HudState.syncing

      Text {
        text: {
          const p = HudState.progress;
          if (!p) return "";
          return (HudState.hardcore ? p.earnedHardcore : p.earned) + "/" + p.total;
        }
        color: Theme.text
        font.pixelSize: Theme.fontHuge
        font.bold: true
      }

      Text {
        text: "succès"
        color: Theme.textDim
        font.pixelSize: Theme.fontSmall
        anchors.bottom: parent.bottom
        anchors.bottomMargin: 6
      }
    }

    // RA draws this bar in two layers rather than two side-by-side segments:
    // the full unlock count in neutral grey underneath, the hardcore share on
    // top in its amber-to-gold gradient. Stacking them the same way keeps the
    // rounded caps and the junction identical to the site at this 6 px height.
    Rectangle {
      id: progressTrack
      width: parent.width
      height: Theme.raBarHeight
      radius: Theme.raBarRadius
      color: Theme.raBarTrack
      visible: HudState.progress !== null && !HudState.syncing

      readonly property real total: HudState.progress ? HudState.progress.total : 0

      function fillWidth(count) {
        if (total <= 0) return 0;
        return progressTrack.width * Math.min(1, count / total);
      }

      Rectangle {
        height: parent.height
        radius: parent.radius
        color: Theme.raBarSoftcore
        width: progressTrack.fillWidth(HudState.progress ? HudState.progress.earned : 0)
        visible: width > 0
        // An unlock is the one moment this panel exists for, and the bar used to
        // teleport to its new length. Growing takes the eye there instead.
        Behavior on width { NumberAnimation { duration: 700; easing.type: Easing.OutCubic } }
      }

      Rectangle {
        height: parent.height
        radius: parent.radius
        width: progressTrack.fillWidth(
          HudState.progress ? HudState.progress.earnedHardcore : 0)
        visible: width > 0
        Behavior on width { NumberAnimation { duration: 700; easing.type: Easing.OutCubic } }
        gradient: Gradient {
          orientation: Gradient.Horizontal
          GradientStop { position: 0.0; color: Theme.raBarHardcoreStart }
          GradientStop { position: 1.0; color: Theme.raBarHardcoreEnd }
        }
      }
    }

    Row {
      width: parent.width
      spacing: 8
      visible: HudState.progress !== null && !HudState.syncing

      Text {
        id: pointsLine

        /**
         * The points figure, counted up rather than swapped.
         *
         * Bound through a `Behavior`, so it rolls whenever the underlying value
         * moves and stays exact at both ends -- the label always settles on the
         * number the daemon published, never on a rounded intermediate.
         */
        property real shown: {
          const p = HudState.progress;
          if (!p) return 0;
          return HudState.hardcore ? p.pointsHardcore : p.points;
        }
        Behavior on shown { NumberAnimation { duration: 900; easing.type: Easing.OutCubic } }

        text: {
          const p = HudState.progress;
          if (!p) return "";
          return Fmt.thousands(Math.round(pointsLine.shown)) + " / " + Fmt.thousands(p.possiblePoints) + " pts";
        }
        color: Theme.textDim
        font.pixelSize: Theme.fontSmall
      }

      // Same colour as the bar layer it describes: gold for hardcore, grey for
      // softcore. Shown in both modes -- "no badge" used to mean softcore, which
      // is indistinguishable from "the daemon has not told us yet".
      Rectangle {
        readonly property color tint: Theme.modeColor(HudState.hardcore)

        width: modeLabel.implicitWidth + 12
        height: modeLabel.implicitHeight + 4
        radius: 3
        color: Theme.tinted(tint, 0.16)
        border.color: tint
        border.width: 1
        visible: HudState.progress !== null

        Text {
          id: modeLabel
          anchors.centerIn: parent
          text: HudState.hardcore ? "HARDCORE" : "SOFTCORE"
          color: parent.tint
          font.pixelSize: Theme.fontTiny
          font.bold: true
        }
      }

      // The game's award, in RA's own colours: silver once beaten, gold once
      // mastered (or completed, in softcore).
      Rectangle {
        readonly property color tint: HudState.award === "mastered" ? Theme.raMastered : Theme.raBeaten

        width: awardText.implicitWidth + 12
        height: awardText.implicitHeight + 4
        radius: 3
        color: Theme.tinted(tint, 0.16)
        border.color: tint
        border.width: 1
        visible: HudState.awardLabel !== "" && HudState.progress !== null

        Text {
          id: awardText
          anchors.centerIn: parent
          text: HudState.awardLabel
          color: parent.tint
          font.pixelSize: Theme.fontTiny
          font.bold: true
        }
      }
    }

    // The bonus sets, one line each under the core set's bar: RA counts them
    // apart, and folding them into 74/109 would misstate both. Clicking opens
    // the subset's own page.
    Repeater {
      model: HudState.syncing ? [] : HudState.subsets

      Text {
        required property var modelData
        width: parent.width
        text: modelData.title.toUpperCase() + " · " + modelData.earned + "/" + modelData.total
        color: subsetArea.containsMouse ? Theme.accent : Theme.textDim
        font.pixelSize: Theme.fontSmall
        elide: Text.ElideRight

        MouseArea {
          id: subsetArea
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          onClicked: Links.open(modelData.url)
        }
      }
    }

    // ---- latest unlock ----------------------------------------------------
    Rectangle { width: parent.width; height: 1; color: Theme.border }

    Text {
      text: root.awardMoment !== "" ? root.awardMoment
        : root.latestIsRare ? "DERNIER SUCCÈS · RARE, " + Fmt.percent(root.latestRarity) : "DERNIER SUCCÈS"
      color: root.awardMoment !== "" || root.latestIsRare ? Theme.raMastered : Theme.textDim
      font.pixelSize: Theme.fontTiny
      font.bold: root.awardMoment !== ""
      font.letterSpacing: 1.5
      visible: root.latestUnlock !== null && !HudState.syncing
    }

    /**
     * The latest unlock, and the only animated thing on the panel.
     *
     * RetroArch's own toast fades after a few seconds; this row is where an
     * unlock *stays*. It used to appear by silently replacing the previous one,
     * which meant the one event the whole HUD exists for was the one event it
     * did not mark. A single gold sweep marks it.
     *
     * Once, never looping: this sits in peripheral vision beside a game, and a
     * repeating animation there is not a celebration, it is a distraction.
     */
    Item {
      id: celebration
      width: parent.width
      height: Math.max(unlockRow.implicitHeight, shot.visible ? shot.height : 0)
      visible: root.latestUnlock !== null && !HudState.syncing
      clip: true

      readonly property int currentId: root.latestUnlock ? root.latestUnlock.id : -1
      property int lastId: -1
      /**
       * False until the first payload has been seen.
       *
       * Without this, starting the panel mid-session would replay a celebration
       * for an achievement unlocked an hour ago -- the id "changes" simply
       * because there was nothing there before.
       */
      property bool armed: false

      onCurrentIdChanged: {
        if (!celebration.armed) {
          celebration.armed = true;
          celebration.lastId = celebration.currentId;
          return;
        }
        if (celebration.currentId !== -1 && celebration.currentId !== celebration.lastId) {
          celebration.lastId = celebration.currentId;
          sweep.x = -sweep.width;
          flash.restart();
        }
      }

      AchievementRow {
        id: unlockRow
        width: parent.width - (shot.visible ? shot.width + 8 : 0)
        achievement: root.latestUnlock
        showRarity: false
      }

      // RetroArch's own picture of the unlock, when it took one -- the moment
      // itself, which the toast forgets. Small, because the list below needs the
      // height; a click opens it full size.
      Image {
        id: shot
        readonly property var capture: HudState.latestCapture
        anchors { right: parent.right; top: parent.top }
        height: 56
        width: Math.round(height * 256 / 224)
        fillMode: Image.PreserveAspectFit
        smooth: false   // native-resolution pixel art: keep the pixels square
        source: capture && root.latestUnlock && capture.achievementId === root.latestUnlock.id
          ? capture.url : ""
        visible: source != "" && status === Image.Ready

        MouseArea {
          anchors.fill: parent
          cursorShape: Qt.PointingHandCursor
          onClicked: Links.open(shot.source.toString())
        }
      }

      Rectangle {
        id: sweep
        width: parent.width * 0.6
        height: parent.height
        x: -width
        opacity: 0
        gradient: Gradient {
          orientation: Gradient.Horizontal
          GradientStop { position: 0.0; color: "transparent" }
          // A rare unlock sweeps brighter and slower: still once, never looping.
          GradientStop { position: 0.5; color: Theme.tinted(Theme.raMastered, root.latestIsRare ? 0.6 : 0.35) }
          GradientStop { position: 1.0; color: "transparent" }
        }
      }

      SequentialAnimation {
        id: flash
        ParallelAnimation {
          NumberAnimation {
            target: sweep; property: "x"
            from: -sweep.width; to: celebration.width
            duration: root.latestIsRare ? 1500 : 900; easing.type: Easing.InOutQuad
          }
          SequentialAnimation {
            NumberAnimation { target: sweep; property: "opacity"; to: 1; duration: 150 }
            PauseAnimation { duration: root.latestIsRare ? 1050 : 450 }
            NumberAnimation { target: sweep; property: "opacity"; to: 0; duration: 300 }
          }
        }
      }
    }

    // ---- filters ----------------------------------------------------------
    Rectangle { width: parent.width; height: 1; color: Theme.border }

    // Three rows, down from four: unlock state (with the result count riding
    // along on the free space at its right), achievement type, then sort.
    Item {
      width: parent.width
      height: stateRow.height

      Row {
        id: stateRow
        anchors { left: parent.left; verticalCenter: parent.verticalCenter }
        spacing: 5

        Chip {
          label: "Manquants"
          active: root.filter === "missing"
          onClicked: Prefs.filter = "missing"
        }
        Chip {
          label: "Obtenus"
          active: root.filter === "unlocked"
          onClicked: Prefs.filter = "unlocked"
        }
        Chip {
          label: "Tous"
          active: root.filter === "all"
          onClicked: Prefs.filter = "all"
        }
      }

      Text {
        anchors { right: parent.right; verticalCenter: parent.verticalCenter }
        text: root.visibleAchievements.length
          + (root.visibleAchievements.length > 1 ? " résultats" : " résultat")
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
      }
    }

    // Doubles as the legend for the badges in the list, which is why these keep
    // their colour when inactive.
    Row {
      spacing: 5

      Chip {
        label: "Progression"
        tint: Theme.raTypeProgression
        alwaysTinted: true
        active: root.typeFilter === "progression"
        onClicked: root.toggleType("progression")
      }
      Chip {
        label: "Manquable"
        tint: Theme.raTypeMissable
        alwaysTinted: true
        active: root.typeFilter === "missable"
        onClicked: root.toggleType("missable")
      }
      Chip {
        label: "Victoire"
        tint: Theme.raTypeWin
        alwaysTinted: true
        active: root.typeFilter === "win_condition"
        onClicked: root.toggleType("win_condition")
      }
      // Only what the set ties to the room you are in. Shown only while there
      // is such a room, so it never filters on a place you have left.
      Chip {
        label: "Ici"
        visible: HudState.hasPlaces && HudState.currentPlace !== ""
        active: root.placeFilter
        onClicked: Prefs.hereOnly = !Prefs.hereOnly
      }
    }

    // Which set: the core one, or a subset, or both as RetroArch runs them.
    // Only on a game that has subsets.
    Row {
      spacing: 5
      visible: HudState.subsets.length > 0 && !HudState.syncing

      Chip {
        label: "Tous"
        active: root.setFilter === ""
        onClicked: Prefs.setFilter = ""
      }
      Chip {
        label: "Principal"
        active: root.setFilter === "core"
        onClicked: Prefs.setFilter = "core"
      }
      Repeater {
        model: HudState.subsets

        Chip {
          required property var modelData
          label: modelData.title.toUpperCase()
          active: root.setFilter === modelData.title
          onClicked: Prefs.setFilter = modelData.title
        }
      }
    }

    Row {
      spacing: 5

      Chip {
        label: root.sortLabel("order", "Ordre")
        active: root.sortKey === "order"
        onClicked: root.chooseSort("order")
      }
      Chip {
        label: root.sortLabel("points", "Points")
        active: root.sortKey === "points"
        onClicked: root.chooseSort("points")
      }
      Chip {
        label: root.sortLabel("rarity", "Rareté")
        active: root.sortKey === "rarity"
        onClicked: root.chooseSort("rarity")
      }
      Chip {
        label: root.sortLabel("date", "Date")
        active: root.sortKey === "date"
        onClicked: root.chooseSort("date")
      }
      Chip {
        label: root.sortLabel("place", "Lieu")
        visible: HudState.hasPlaces
        active: root.sortKey === "place"
        onClicked: root.chooseSort("place")
      }
    }
  }

  // ---- the list -----------------------------------------------------------
  ListView {
    id: list
    anchors {
      left: parent.left
      right: parent.right
      top: header.bottom
      bottom: parent.bottom
      topMargin: Theme.gap
    }
    clip: true
    spacing: 6
    // Delegates are recycled, so only visible badges are ever downloaded --
    // this list can be 100+ entries long.
    cacheBuffer: 200
    model: root.visibleAchievements

    delegate: AchievementRow {
      width: list.width
      achievement: modelData
      showRarity: true
    }
  }

  /**
   * Where you are in a list that is routinely a hundred rows long.
   *
   * Hand-drawn rather than a `ScrollBar` from QtQuick.Controls: the panel pulls
   * in no Controls style today, and two rectangles are less machinery than a
   * theme engine. It fades out when the list settles, so at rest the bar stays
   * as quiet as the rest of the panel.
   */
  Rectangle {
    id: scrollHint
    width: 2
    radius: 1
    color: Theme.textDim
    visible: list.contentHeight > list.height
    anchors.right: list.right

    y: list.y + list.visibleArea.yPosition * list.height
    height: Math.max(24, list.visibleArea.heightRatio * list.height)

    opacity: list.moving || settle.running ? 0.5 : 0
    Behavior on opacity { NumberAnimation { duration: 350 } }

    // `moving` drops the instant a wheel tick ends, which would make the
    // indicator strobe on a slow scroll. Hold it open a moment past the last
    // movement instead.
    Timer { id: settle; interval: 800 }

    Connections {
      target: list
      function onContentYChanged() { settle.restart(); }
    }
  }

  Text {
    anchors { left: parent.left; right: parent.right; top: header.bottom; topMargin: Theme.gap }
    text: {
      if (HudState.syncing) return "En attente des données du jeu en cours…";
      if (!HudState.achievements || HudState.achievements.length === 0)
        return "Liste des succès non chargée.";
      if (root.visibleAchievements.length === 0) {
        if (root.typeFilter !== "") return "Aucun succès de ce type dans ce filtre.";
        if (root.setFilter !== "")
          return root.filter === "missing" ? "Plus rien à faire dans ce set." : "Aucun succès de ce set dans ce filtre.";
        if (root.placeFilter)
          return root.filter === "missing" ? "Plus rien à faire ici." : "Aucun succès ici dans ce filtre.";
        return root.filter === "missing"
          ? "Aucun succès manquant. Jeu maîtrisé !"
          : "Aucun succès dans ce filtre.";
      }
      return "";
    }
    visible: text !== ""
    color: Theme.textDim
    font.pixelSize: Theme.fontTiny
    wrapMode: Text.WordWrap
  }
}
