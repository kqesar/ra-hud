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
  // "order" | "points" | "rarity" | "date" | "place"
  property alias sortKey: adapter.sortKey
  property alias ascending: adapter.ascending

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
      property string sortKey: "order"
      property bool ascending: true
    }
  }
}
