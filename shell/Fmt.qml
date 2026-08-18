pragma Singleton
import Quickshell

/** Presentation helpers shared by the panels. */
Singleton {
  /** 153970 -> "153,970", matching how RA writes ranks. */
  function thousands(value) {
    if (value === null || value === undefined) return "";
    return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }
}
