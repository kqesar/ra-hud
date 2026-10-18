pragma Singleton
import Quickshell
import "logic/format.mjs" as F
import "logic/achievements.mjs" as A

/**
 * Presentation helpers shared by the panels.
 *
 * A facade over logic/format.mjs, where the rules and their reasons live and
 * where `node --test` checks them. Nothing is decided here.
 */
Singleton {
  readonly property string thin: F.thin

  function thousands(value) { return F.thousands(value); }
  function decimal(value) { return F.decimal(value); }
  function percent(value) { return F.percent(value); }
  function playtime(seconds) { return F.playtime(seconds); }
  function clock(milliseconds) { return F.clock(milliseconds); }
  function approximate(figure, exact) { return F.approximate(figure, exact); }
  function placeLabel(places) { return F.placeLabel(places); }
  function ago(milliseconds) { return F.ago(milliseconds); }
  function stepNote(step) { return A.stepNote(step); }
  function stepReason(step) { return A.stepReason(step); }
  function periodLine(period) { return F.periodLine(period); }
  function periodGameLine(game) { return F.periodGameLine(game); }
  function requestsLine(snapshot) { return F.requestsLine(snapshot); }
  function requestEndpointLine(entry) { return F.requestEndpointLine(entry); }
  function attemptNote(attempts, bestMs, medianMs, bestAllMs) { return F.attemptNote(attempts, bestMs, medianMs, bestAllMs); }
  function standing(s) { return F.standing(s); }
}
