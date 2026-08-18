import QtQuick

/**
 * Right bar: progress, the latest unlock, and the full achievement list with
 * filtering and sorting. Every row opens its RetroAchievements page on click.
 */
Item {
  id: root

  // Filter and sort live in Prefs so the choice survives a restart.
  readonly property string filter: Prefs.filter
  readonly property string sortKey: Prefs.sortKey
  readonly property bool ascending: Prefs.ascending

  readonly property var visibleAchievements: {
    const all = HudState.syncing ? [] : HudState.achievements;
    if (!all || all.length === 0) return [];

    let rows = all.filter(a => {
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
          // Null rarity (unknown player counts) always sinks to the bottom.
          const ra = a.rarityPct === null ? Infinity : a.rarityPct;
          const rb = b.rarityPct === null ? Infinity : b.rarityPct;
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
        text: HudState.progress
          ? HudState.progress.earned + "/" + HudState.progress.total : ""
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

    Rectangle {
      width: parent.width
      height: 6
      radius: 3
      color: Theme.surface
      visible: HudState.progress !== null && !HudState.syncing

      Rectangle {
        height: parent.height
        radius: parent.radius
        color: HudState.progress && HudState.progress.hardcore
          ? Theme.hardcore : Theme.accent
        width: {
          if (!HudState.progress || HudState.progress.total <= 0) return 0;
          return parent.width
            * Math.min(1, HudState.progress.earned / HudState.progress.total);
        }
      }
    }

    Row {
      width: parent.width
      spacing: 8
      visible: HudState.progress !== null && !HudState.syncing

      Text {
        text: HudState.progress
          ? HudState.progress.points + " / " + HudState.progress.possiblePoints + " pts"
          : ""
        color: Theme.textDim
        font.pixelSize: Theme.fontSmall
      }

      Rectangle {
        width: hardcoreLabel.implicitWidth + 12
        height: hardcoreLabel.implicitHeight + 4
        radius: 3
        color: "transparent"
        border.color: Theme.hardcore
        border.width: 1
        visible: HudState.progress !== null && HudState.progress.hardcore

        Text {
          id: hardcoreLabel
          anchors.centerIn: parent
          text: "HARDCORE"
          color: Theme.hardcore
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

    Row {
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

    Row {
      spacing: 5
      Chip {
        label: "Ordre"
        active: root.sortKey === "order"
        onClicked: Prefs.sortKey = "order"
      }
      Chip {
        label: "Points"
        active: root.sortKey === "points"
        onClicked: Prefs.sortKey = "points"
      }
      Chip {
        label: "Rareté"
        active: root.sortKey === "rarity"
        onClicked: Prefs.sortKey = "rarity"
      }
      Chip {
        label: "Date"
        active: root.sortKey === "date"
        onClicked: Prefs.sortKey = "date"
      }
    }

    Row {
      spacing: 5
      Chip {
        label: root.ascending ? "▲ croissant" : "▼ décroissant"
        active: true
        onClicked: Prefs.ascending = !Prefs.ascending
      }
      Text {
        text: root.visibleAchievements.length + " résultat"
          + (root.visibleAchievements.length > 1 ? "s" : "")
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        anchors.verticalCenter: parent.verticalCenter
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
      if (root.visibleAchievements.length === 0)
        return root.filter === "missing"
          ? "Aucun succès manquant. Jeu maîtrisé !"
          : "Aucun succès dans ce filtre.";
      return "";
    }
    visible: text !== ""
    color: Theme.textDim
    font.pixelSize: Theme.fontTiny
    wrapMode: Text.WordWrap
  }
}
