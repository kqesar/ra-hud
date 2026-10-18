pragma Singleton
import Quickshell
import Quickshell.Io

/**
 * Panel preferences that survive a restart.
 *
 * Kept in the state directory next to state.json, not in the config directory:
 * these are choices the user makes by clicking, not configuration they edit by
 * hand, and losing the file must be harmless.
 */
Singleton {
  id: root

  readonly property string prefsPath: {
    const stateHome = Quickshell.env("XDG_STATE_HOME")
      || (Quickshell.env("HOME") + "/.local/state");
    return stateHome + "/ra-hud/panel-prefs.json";
  }

  // "missing" | "unlocked" | "all"
  property alias filter: adapter.filter
  // RA achievement type, "" = no type filter.
  // "" | "progression" | "missable" | "win_condition"
  property alias typeFilter: adapter.typeFilter
  // Only what the set ties to the place you are standing in.
  property alias hereOnly: adapter.hereOnly
  // "" = every set, "core" = the core set, else a subset's title ("Low%").
  property alias setFilter: adapter.setFilter
  // "order" | "points" | "rarity" | "date" | "place"
  property alias sortKey: adapter.sortKey
  // Achievements pinned as the evening's goal, as "gameId:achievementId".
  property alias pinned: adapter.pinned

  function isPinned(gameId, id) {
    return adapter.pinned.indexOf(gameId + ":" + id) >= 0;
  }

  function togglePin(gameId, id) {
    const key = gameId + ":" + id;
    const list = Array.from(adapter.pinned);
    const at = list.indexOf(key);
    if (at >= 0) list.splice(at, 1);
    else list.push(key);
    adapter.pinned = list;
  }
  property alias ascending: adapter.ascending
  // The dashboard tab last chosen: "game" | "evenings" | "tech". See logic/dashboard.mjs.
  property alias dashboardTab: adapter.dashboardTab

  FileView {
    id: file
    path: root.prefsPath
    watchChanges: true
    printErrors: false

    onFileChanged: file.reload()
    onAdapterUpdated: file.writeAdapter()
    // First run: no file yet, so write the defaults out.
    onLoadFailed: file.writeAdapter()

    JsonAdapter {
      id: adapter
      property string filter: "missing"
      property string typeFilter: ""
      property bool hereOnly: false
      property string setFilter: ""
      property string sortKey: "order"
      property list<string> pinned: []
      property bool ascending: true
      property string dashboardTab: "game"
    }
  }
}
