pragma Singleton
import Quickshell

/** Opens RA pages in the user's browser. */
Singleton {
  function open(url) {
    if (!url) return;
    Quickshell.execDetached(["xdg-open", url]);
  }
}
