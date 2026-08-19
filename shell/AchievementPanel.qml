import QtQuick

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

  function sortLabel(key, text) {
    if (root.sortKey !== key) return text;
    return text + (root.ascending ? " ▲" : " ▼");
  }

  readonly property var visibleAchievements: {
    const all = HudState.syncing ? [] : HudState.achievements;
    if (!all || all.length === 0) return [];

    let rows = all.filter(a => {
      if (root.typeFilter !== "" && a.type !== root.typeFilter) return false;
      if (root.filter === "missing") return !a.unlocked;
      if (root.filter === "unlocked") return a.unlocked;
      return true;
    });

    const dir = root.ascending ? 1 : -1;
    // Copy before sorting: the source array is shared with HudState.
    rows = rows.slice().sort((a, b) => {
      switch (root.sortKey) {
        case "points":
          return (a.points - b.points) * dir;
        case "rarity": {
          // Sort on the same figure the row prints, so hardcore mode reorders
          // the list to match its own unlock rates.
          const va = HudState.rarityOf(a);
          const vb = HudState.rarityOf(b);
          // Null rarity (unknown player counts) always sinks to the bottom.
          const ra = va === null ? Infinity : va;
          const rb = vb === null ? Infinity : vb;
          return (ra - rb) * dir;
        }
        case "date": {
          const da = a.unlockedAt || "";
          const db = b.unlockedAt || "";
          return da === db ? 0 : (da < db ? -1 : 1) * dir;
        }
        default:
          return (a.displayOrder - b.displayOrder) * dir;
      }
    });

    return rows;
  }

  readonly property var latestUnlock: {
    const rows = HudState.recent;
    return rows && rows.length > 0 ? rows[0] : null;
  }

  Column {
    id: header
    anchors { left: parent.left; right: parent.right; top: parent.top }
    spacing: Theme.gap

    Text {
      text: "PROGRESSION"
      color: Theme.textDim
      font.pixelSize: Theme.fontTiny
      font.letterSpacing: 1.5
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
      }

      Rectangle {
        height: parent.height
        radius: parent.radius
        width: progressTrack.fillWidth(
          HudState.progress ? HudState.progress.earnedHardcore : 0)
        visible: width > 0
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
        text: {
          const p = HudState.progress;
          if (!p) return "";
          const earned = HudState.hardcore ? p.pointsHardcore : p.points;
          return earned + " / " + p.possiblePoints + " pts";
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
    }

    // ---- latest unlock ----------------------------------------------------
    Rectangle { width: parent.width; height: 1; color: Theme.border }

    Text {
      text: "DERNIER SUCCÈS"
      color: Theme.textDim
      font.pixelSize: Theme.fontTiny
      font.letterSpacing: 1.5
      visible: root.latestUnlock !== null && !HudState.syncing
    }

    AchievementRow {
      width: parent.width
      achievement: root.latestUnlock
      visible: root.latestUnlock !== null && !HudState.syncing
      showRarity: false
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

  Text {
    anchors { left: parent.left; right: parent.right; top: header.bottom; topMargin: Theme.gap }
    text: {
      if (HudState.syncing) return "En attente des données du jeu en cours…";
      if (!HudState.achievements || HudState.achievements.length === 0)
        return "Liste des succès non chargée.";
      if (root.visibleAchievements.length === 0) {
        if (root.typeFilter !== "") return "Aucun succès de ce type dans ce filtre.";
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
