import QtQuick

/**
 * Left bar: what is being played, and who is playing it.
 *
 * ## Fitting a variable amount of content into a fixed bar
 *
 * The blocks below are all optional and all appear together in the worst case:
 * six progress trackers, five ICI rows, three radar rows and three missable
 * warnings, on top of the box art, the title and the rich presence. On a 1310 px
 * bar that overruns the console breakdown and the account block, which are
 * anchored to the bottom and were simply drawn over.
 *
 * Two mechanisms, in this order, and no scrolling: nobody scrolls a pillarbox
 * bar with a controller in their hands.
 *
 *   1. **The box art yields first.** It is the least informative thing on the
 *      bar -- the title says the same thing in a tenth of the space -- so it
 *      shrinks to fit and disappears below the size where it would read as a
 *      smear rather than as cover art.
 *   2. **What is left clips**, and the blocks are already ordered by how live
 *      they are: what is happening now, then where you are, then what is close,
 *      then what you may have missed. So the content that falls off the bottom
 *      is the content that matters least, and a fade says there is more.
 *
 * The box art is deliberately *outside* the column it used to live in. Sizing it
 * from the column's own `implicitHeight` while sitting inside that column is a
 * binding loop; measuring the rest independently is what makes the budget
 * computable at all.
 */
Item {
  id: root

  Image {
    id: boxArt

    /** Height it would like, before the budget has its say. */
    readonly property real natural: Math.min(width * 1.4, 260)
    /**
     * What is left for it once everything else has been served. Below this,
     * cover art stops being cover art, so it gives up its space entirely rather
     * than sitting there as a 30 px band.
     */
    readonly property real minimumUseful: 90
    readonly property real budget:
      root.height - bottom.height - top.implicitHeight - Theme.gap * 2

    anchors { left: parent.left; right: parent.right; top: parent.top }
    height: {
      if (!hasArt) return 0;
      const fit = Math.min(natural, budget);
      return fit < minimumUseful ? 0 : fit;
    }

    readonly property bool hasArt: !HudState.syncing && HudState.game
      && HudState.game.boxArtUrl
    source: hasArt ? HudState.game.boxArtUrl : ""
    visible: height > 0
    fillMode: Image.PreserveAspectFit
    asynchronous: true
    cache: true

    MouseArea {
      anchors.fill: parent
      cursorShape: Qt.PointingHandCursor
      enabled: HudState.game && HudState.game.url
      onClicked: Links.open(HudState.game.url)
    }
  }

  Item {
    id: topArea
    clip: true
    anchors {
      left: parent.left
      right: parent.right
      top: boxArt.visible ? boxArt.bottom : parent.top
      topMargin: boxArt.visible ? Theme.gap : 0
    }
    height: Math.max(
      0,
      root.height - (boxArt.visible ? boxArt.height + Theme.gap : 0)
        - bottom.height - Theme.gap)

    readonly property bool clipped: top.implicitHeight > topArea.height

    Column {
      id: top
      anchors { left: parent.left; right: parent.right; top: parent.top }
        spacing: Theme.gap

      Text {
        id: title
        width: parent.width
        text: HudState.displayTitle
        color: titleHover.containsMouse ? Theme.accent : Theme.text
        font.pixelSize: Theme.fontBig
        font.bold: true
        font.underline: titleHover.containsMouse
        wrapMode: Text.WordWrap
        maximumLineCount: 3
        elide: Text.ElideRight

        MouseArea {
          id: titleHover
          anchors.fill: parent
          hoverEnabled: true
          cursorShape: Qt.PointingHandCursor
          enabled: HudState.game && HudState.game.url
          onClicked: Links.open(HudState.game.url)
        }
      }

      Text {
        width: parent.width
        text: HudState.displaySubtitle
        color: Theme.textDim
        font.pixelSize: Theme.fontSmall
        elide: Text.ElideRight
      }

      // ---- running below par -------------------------------------------------
      // Each of these used to fail silently: the panel looked the same while
      // showing staler data. One dim line names what is degraded; hovering it
      // says what that costs. Absent in the normal case.
      Column {
        width: parent.width
        visible: HudState.degraded.length > 0
        spacing: 2

        Text {
          width: parent.width
          text: "~ " + HudState.degraded.map(d => d.label).join(" · ")
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          elide: Text.ElideRight

          MouseArea {
            id: degradedHover
            anchors.fill: parent
            hoverEnabled: true
          }
        }

        Text {
          width: parent.width
          text: HudState.degraded.map(d => d.detail).join("\n")
          visible: degradedHover.containsMouse
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          wrapMode: Text.WordWrap
        }
      }

      Rectangle {
        width: parent.width
        height: rpText.implicitHeight + Theme.pad * 2
        radius: Theme.radius
        color: Theme.surface
        border.color: Theme.border
        border.width: 1
        visible: rpText.text !== "" && !HudState.ended

        Rectangle {
          width: 3
          radius: 2
          color: Theme.accent
          anchors { left: parent.left; top: parent.top; bottom: parent.bottom; margins: 6 }
        }

        Text {
          id: rpText
          anchors.fill: parent
          anchors.margins: Theme.pad
          anchors.leftMargin: Theme.pad + 6
          text: HudState.syncing
            ? "Synchronisation avec RetroAchievements…"
            : HudState.richPresence
          color: HudState.syncing ? Theme.textDim : Theme.text
          font.pixelSize: Theme.fontBody
          wrapMode: Text.WordWrap
        }
      }

      // ---- this sitting ------------------------------------------------------
      // The one figure neither RA nor state.json keeps: RA stores lifetime totals
      // and a personal best, the state file is a snapshot. Written by the daemon's
      // local session log -- see src/history.ts.
      Item {
        id: sessionLine
        width: parent.width
        height: visible ? sessionText.implicitHeight : 0
        visible: !HudState.syncing && HudState.sessionStats !== null
          && HudState.session !== null && sessionLine.elapsedMs > 60000

        property double now: Clock.now()
        readonly property double elapsedMs: HudState.session
          ? sessionLine.now - Date.parse(HudState.session.startedAt)
          : 0

        /**
         * The clock is advanced here, not by the daemon, for the same reason the
         * leaderboard timers are: `elapsedMs` in the state file would have to be
         * fingerprinted to be trusted, and a value that moves every tick would
         * rewrite state.json four times a second purely to age a number. The
         * daemon publishes `startedAt`, which does not move.
         *
         * A minute's resolution is all the text has -- "1 h 12" -- so the timer is
         * correspondingly lazy.
         */
        Timer {
          interval: 30000
          repeat: true
          running: HudState.active && HudState.session !== null
          onTriggered: sessionLine.now = Clock.now()
        }

        Text {
          id: sessionText
          width: parent.width
          text: {
            const s = HudState.sessionStats;
            if (!s) return "";
            let line = "Session · " + Fmt.playtime(sessionLine.elapsedMs / 1000);
            // "succès" is invariable; only the points figure needs the count.
            if (s.unlocks > 0) line += " · " + s.unlocks + " succès · " + Fmt.thousands(s.points) + " pts";
            return line;
          }
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          elide: Text.ElideRight
        }
      }

      // ---- where the last sitting ended ---------------------------------------
      // What you ask yourself as a game loads: where was I? The rich presence the
      // last sitting of this game showed as it ended, for the first quarter of an
      // hour -- after that, today's own presence above has answered it.
      Text {
        width: parent.width
        visible: !HudState.syncing && !HudState.ended && HudState.lastTime !== null
          && HudState.session !== null && sessionLine.elapsedMs < 15 * 60000
        text: HudState.lastTime
          ? "La dernière fois, " + Fmt.ago(sessionLine.now - Date.parse(HudState.lastTime.endedAt))
            + " : " + HudState.lastTime.presence
          : ""
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        wrapMode: Text.WordWrap
      }

      // ---- the sitting that just ended ----------------------------------------
      // Held for a few seconds after the game closes -- the moment the evening's
      // tally becomes interesting, and the moment the panel used to vanish. The
      // daemon assembles it from its session log (src/recap.ts) and lets go of
      // it on its own clock.
      Column {
        id: recapBlock
        width: parent.width
        spacing: 6
        visible: HudState.ended

        Item { width: 1; height: 2 }

        Text {
          width: parent.width
          text: HudState.recap
            ? "SESSION TERMINÉE · " + Fmt.playtime(HudState.recap.elapsedMs / 1000)
            : ""
          color: Theme.accent
          font.pixelSize: Theme.fontTiny
          font.letterSpacing: 1.2
          elide: Text.ElideRight
        }

        Text {
          width: parent.width
          readonly property int count: HudState.recap ? HudState.recap.unlocks.length : 0
          text: count === 0
            ? "Aucun succès cette fois."
            : count + " succès · " + Fmt.thousands(HudState.recap.points) + " pts"
          color: Theme.text
          font.pixelSize: Theme.fontSmall
        }

        Repeater {
          model: HudState.recap ? HudState.recap.unlocks : []

          TrackerRow {
            width: recapBlock.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            accent: Theme.modeColor(modelData.hardcore)
            figure: modelData.points + " pts"
            fraction: -1
          }
        }

        Repeater {
          model: HudState.recap ? HudState.recap.boards : []

          TrackerRow {
            width: recapBlock.width
            title: modelData.title
            accent: Theme.raBarHardcoreEnd
            figure: modelData.bestMs !== null ? Fmt.clock(modelData.bestMs) : ""
            note: modelData.attempts + (modelData.attempts > 1 ? " essais" : " essai")
            fraction: -1
          }
        }

        // RetroArch's own pictures of the evening's unlocks. A click opens one.
        Flow {
          width: recapBlock.width
          spacing: 4
          visible: children.length > 1

          Repeater {
            model: HudState.recap ? HudState.recap.unlocks.filter(u => u.capture) : []

            Image {
              required property var modelData
              height: 48
              width: Math.round(height * 256 / 224)
              fillMode: Image.PreserveAspectFit
              smooth: false
              source: modelData.capture

              MouseArea {
                anchors.fill: parent
                cursorShape: Qt.PointingHandCursor
                onClicked: Links.open(modelData.capture)
              }
            }
          }
        }
      }

      // ---- the evening's goal ------------------------------------------------
      // Pinned by right-clicking a row of the list. Answers "what did I sit down
      // to get tonight", which neither the room nor the radar can. A row leaves
      // the moment it is earned; a right click here unpins it.
      Column {
        id: goalBlock
        width: parent.width
        spacing: 6
        visible: !HudState.syncing && !HudState.ended && HudState.pinnedAchievements.length > 0

        Item { width: 1; height: 2 }

        Text {
          text: "OBJECTIF"
          color: Theme.accent
          font.pixelSize: Theme.fontTiny
          font.letterSpacing: 1.2
        }

        Repeater {
          model: HudState.pinnedAchievements

          TrackerRow {
            width: goalBlock.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            subtitle: modelData.description
            url: modelData.url || ""
            accent: modelData.type ? Theme.typeColor(modelData.type) : Theme.accent
            figure: modelData.points + " pts"
            note: modelData.places && modelData.places.length > 0 ? modelData.places[0] : ""
            fraction: -1
            onSecondaryClicked: Prefs.togglePin(HudState.game.id, modelData.id)
          }
        }
      }

      // ---- what is in progress right now -----------------------------------
      // RetroArch draws its own progress indicator and leaderboard trackers in a
      // screen corner the right bar now covers, so the HUD has to carry them. The
      // daemon recomputes both from emulated RAM; see docs/live-memory.md.
      Column {
        id: liveBlock
        width: parent.width
        spacing: 6
        visible: !HudState.syncing
          && (HudState.leaderboards.length > 0 || HudState.trackers.length > 0
              || HudState.challenges.length > 0)

        Item { width: 1; height: 2 }

        Text {
          text: "EN COURS"
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          font.letterSpacing: 1.2
        }

        /**
         * Advances the running timers.
         *
         * The daemon publishes an anchor timestamp rather than a value precisely
         * so this can happen here: rewriting state.json four times a second just
         * to move a clock would defeat the fingerprint that keeps repaints rare.
         * It only runs while something is actually being timed.
         */
        Timer {
          id: ticker
          interval: 100
          repeat: true
          running: liveBlock.visible && HudState.leaderboards.length > 0
          onTriggered: liveBlock.now = Clock.now()
        }
        property double now: Clock.now()

        Repeater {
          model: HudState.leaderboards

          TrackerRow {
            width: liveBlock.width
            title: modelData.title
            subtitle: modelData.description
            accent: modelData.newRecord ? Theme.raMastered : Theme.raBarHardcoreEnd
            // Beat the best RA held for you: the one result worth marking. The
            // daemon judged it the moment it landed, so the standings refetch
            // that follows cannot take it back.
            celebrate: modelData.newRecord
            // A RAM-backed leaderboard reports a real value; a frame-counted one
            // is a wall clock anchored on RetroArch's own "started" log line.
            exact: modelData.value !== null
            figure: modelData.value !== null
              ? modelData.value
              : Fmt.clock(modelData.running
                  ? liveBlock.now - Date.parse(modelData.anchorAt)
                  : modelData.elapsedMs)
            fraction: -1
            /**
             * Green while the attempt is still under your personal best.
             *
             * The only thing on this panel that changes a decision *during* an
             * attempt: a clock says how long this try has taken, this says
             * whether it is still worth finishing. Only where lower wins and RA
             * gave us a best in the same unit -- otherwise the row keeps its
             * ordinary colour rather than implying a comparison nobody made.
             */
            // "transparent", never "": an empty string becomes an *invalid* color,
            // which QML renders opaque black -- the figure then went black on
            // every submitted result and every clock past your best.
            figureColor: {
              const st = modelData.standing;
              if (!st || !st.rankAsc || st.bestMs === null || !modelData.running) return "transparent";
              const elapsed = liveBlock.now - Date.parse(modelData.anchorAt);
              return elapsed < st.bestMs ? Theme.ok : "transparent";
            }
            // How this attempt sits against the evening's others, then where the
            // board stands on RA. The daemon keeps the evening's log; RA only
            // ever knew your all-time best and the world's.
            noteColor: modelData.newRecord ? Theme.raMastered : Theme.textDim
            note: modelData.newRecord
              ? "RECORD PERSONNEL"
              : Fmt.attemptNote(modelData.attempts, modelData.bestMs, modelData.medianMs,
                                modelData.bestAllMs)
            extraNote: Fmt.standing(modelData.standing)
            spark: modelData.recent || []
          }
        }

        // Live attempts: primed achievements. No figure and no bar -- there is
        // nothing to count, the row's presence *is* the information, and it
        // vanishes the instant the attempt becomes impossible.
        Repeater {
          model: HudState.challenges

          TrackerRow {
            width: liveBlock.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            subtitle: modelData.description
            url: modelData.url || ""
            accent: modelData.type ? Theme.typeColor(modelData.type) : Theme.ok
            figure: "EN JEU"
            fraction: -1
          }
        }

        Repeater {
          model: HudState.trackers

          TrackerRow {
            width: liveBlock.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            subtitle: modelData.description
            url: modelData.url || ""
            accent: modelData.type ? Theme.typeColor(modelData.type) : Theme.accent
            figure: modelData.current + "/" + modelData.target
            fraction: modelData.target > 0 ? modelData.current / modelData.target : -1
          }
        }
      }

      // ---- what to do now -----------------------------------------------------
      // One achievement the radar puts a named condition away, picked by what
      // makes it urgent (logic/achievements.mjs, `nextStep`). It states nothing
      // the radar does not already state on its own row, and says nothing when
      // the radar's word is in doubt. A candidate has to hold for three seconds
      // before it shows -- a room transition or a value read mid-change must
      // not flash a suggestion -- and goes the instant it stops holding.
      Column {
        id: stepBlock
        width: parent.width
        spacing: 6

        readonly property var candidate: HudState.nextStep
        readonly property string candidateKey: candidate ? candidate.id + ":" + candidate.missing.join("|") : ""
        property string stableKey: ""
        readonly property var step: stableKey !== "" && candidateKey === stableKey ? candidate : null

        onCandidateKeyChanged: {
          stableKey = "";
          if (candidateKey !== "") settle.restart();
          else settle.stop();
        }
        Timer {
          id: settle
          interval: 3000
          onTriggered: stepBlock.stableKey = stepBlock.candidateKey
        }

        visible: step !== null

        Item { width: 1; height: 2 }

        Text {
          width: parent.width
          text: stepBlock.step && stepBlock.step.reason !== ""
            ? "À FAIRE MAINTENANT · " + stepBlock.step.reason.toUpperCase()
            : "À FAIRE MAINTENANT"
          color: Theme.accent
          font.pixelSize: Theme.fontTiny
          font.letterSpacing: 1.2
          elide: Text.ElideRight
        }

        TrackerRow {
          width: stepBlock.width
          badgeUrl: stepBlock.step ? stepBlock.step.badgeUrl || "" : ""
          title: stepBlock.step ? stepBlock.step.title : ""
          subtitle: stepBlock.step ? stepBlock.step.description : ""
          url: stepBlock.step ? stepBlock.step.url || "" : ""
          accent: Theme.accent
          figure: stepBlock.step ? stepBlock.step.points + " pts" : ""
          note: Fmt.stepNote(stepBlock.step)
          fraction: -1
        }
      }

      // ---- the achievement of the week ----------------------------------------
      // The site's weekly event, when it is on the loaded game (or one of its
      // subsets) and still to earn: then it is within reach in the plainest
      // sense, and the one thing this week everyone else is chasing too.
      Column {
        id: weeklyBlock
        width: parent.width
        spacing: 6
        visible: !HudState.syncing && !HudState.ended && HudState.weeklyRow !== null
                 && HudState.weeklyEarned !== true

        Item { width: 1; height: 2 }

        Text {
          text: "SUCCÈS DE LA SEMAINE"
          color: Theme.accent
          font.pixelSize: Theme.fontTiny
          font.letterSpacing: 1.2
        }

        TrackerRow {
          width: weeklyBlock.width
          badgeUrl: HudState.weeklyRow ? HudState.weeklyRow.badgeUrl || "" : ""
          title: HudState.weeklyRow ? HudState.weeklyRow.title : ""
          subtitle: HudState.weeklyRow ? HudState.weeklyRow.description : ""
          url: HudState.weeklyRow ? HudState.weeklyRow.url || "" : ""
          accent: Theme.accent
          figure: HudState.weeklyRow ? HudState.weeklyRow.points + " pts" : ""
          note: HudState.weeklyRow ? Fmt.placeLabel(HudState.weeklyRow.places) : ""
          fraction: -1
        }
      }

      // ---- within reach ------------------------------------------------------
      // The forward-looking half of the missable story. `SANS RETOUR` below can
      // only say "you have probably walked past this"; this says "these are still
      // in front of you", which is the version you can act on.
      //
      // First what the set ties to the room you are standing in -- the daemon
      // finds the byte the set uses as its place selector and names the place in
      // the set author's own words (src/here.ts) -- then what the proximity radar
      // puts one condition away anywhere else (src/proximity.ts). The two used to
      // be separate blocks, and an achievement both local and imminent was drawn
      // twice. The daemon publishes nothing it cannot back, so this never guesses.
      Column {
        id: reachBlock
        width: parent.width
        spacing: 6
        // The row "what to do now" lifted out is not listed a second time.
        readonly property int lifted: stepBlock.step ? stepBlock.step.id : -1
        readonly property var localRows: HudState.hereLocal.filter(a => a.id !== lifted)
        readonly property var elsewhereRows: HudState.hereElsewhere.filter(a => a.id !== lifted)
        visible: !HudState.syncing && (localRows.length > 0 || elsewhereRows.length > 0)

        Item { width: 1; height: 2 }

        Item {
          width: parent.width
          height: reachTitle.height

          Text {
            id: reachTitle
            anchors { left: parent.left; right: reachTally.left; rightMargin: 6 }
            text: HudState.here && HudState.here.place
              ? "À PORTÉE · " + HudState.here.place.toUpperCase()
              : "À PORTÉE"
            color: Theme.accent
            font.pixelSize: Theme.fontTiny
            font.letterSpacing: 1.2
            elide: Text.ElideRight
          }

          // "2/5 here" -- earned in this room out of everything the set ties to
          // it, which is the question you ask on your way out of a dungeon.
          Text {
            id: reachTally
            anchors.right: parent.right
            text: HudState.placeTally
              ? HudState.placeTally.earned + "/" + HudState.placeTally.total + " ici"
              : ""
            color: Theme.textDim
            font.pixelSize: Theme.fontTiny
          }
        }

        Repeater {
          model: reachBlock.localRows
          delegate: reachRow
        }

        Text {
          width: parent.width
          readonly property int more: HudState.here
            ? HudState.here.remaining - HudState.hereLocal.length : 0
          text: more > 0 ? "+ " + more + (more === 1 ? " autre ici" : " autres ici") : ""
          visible: text !== ""
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
        }

        // Bound to no place, or to another one: here only because the radar puts
        // them a condition away -- "collect 999 rupees" is in reach anywhere.
        Text {
          width: parent.width
          text: reachBlock.localRows.length > 0 ? "ailleurs, à une condition" : "à une condition"
          visible: reachBlock.elsewhereRows.length > 0
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
        }

        Repeater {
          model: reachBlock.elsewhereRows
          delegate: reachRow
        }

        Text {
          width: parent.width
          text: "conditions estimées entre deux lectures mémoire"
          visible: HudState.hereImminent
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          wrapMode: Text.WordWrap
        }

        Component {
          id: reachRow

          TrackerRow {
            required property var modelData
            readonly property bool close: modelData.imminent.length > 0
            width: reachBlock.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            subtitle: modelData.description
            url: modelData.url || ""
            // A missable you can still get is the row worth the warning colour --
            // the same stake `SANS RETOUR` shows late, seen early. A row the radar
            // says is about to fire wears green, the colour this block has always
            // used for "within reach".
            accent: close ? Theme.ok
              : modelData.type ? Theme.typeColor(modelData.type) : Theme.accent
            // Points, because this block is the one place the panel offers a
            // choice rather than a fact, and a choice needs its price.
            figure: modelData.points + " pts"
            // What is still missing, named with the set author's own words for
            // those addresses (RA's code notes). The actionable half of a close
            // row, so it takes the line the unlock rate otherwise has.
            note: close
              ? modelData.imminent.join("   ")
              : modelData.rarityPct !== null
                ? Fmt.percent(modelData.rarityPct) + (HudState.hardcore ? " HC" : "")
                : ""
            fraction: -1
          }
        }
      }

      // ---- missables you are probably past ----------------------------------
      // Deliberately worded as a pace estimate, never as a loss: the daemon
      // compares your position on RA's median clock against when most players
      // unlocked these, which cannot prove the run has closed the door. See the
      // header of src/missables.ts. Overstating it once would make the whole
      // block ignorable forever.
      Column {
        id: missableBlock
        width: parent.width
        spacing: 6
        visible: !HudState.syncing && missableBlock.stillReachable.length > 0

        /**
         * The warnings that are not contradicted by the ICI block above.
         *
         * Announcing an achievement as "probably walked past" while the same panel
         * lists it as playable in this very room is the panel arguing with itself,
         * and the ICI block is the one making the stronger claim: it read the set's
         * own place gate, where this is an estimate off a median.
         */
        readonly property var stillReachable: {
          const here = HudState.hereAchievements;
          if (here.length === 0) return HudState.missablesBehind;
          const playable = here.map(a => a.id);
          return HudState.missablesBehind.filter(m => playable.indexOf(m.id) === -1);
        }

        Item { width: 1; height: 2 }

        Text {
          text: "SANS RETOUR · PROBABLEMENT PASSÉ"
          color: Theme.warn
          font.pixelSize: Theme.fontTiny
          font.letterSpacing: 1.2
        }

        Repeater {
          model: missableBlock.stillReachable

          TrackerRow {
            width: missableBlock.width
            badgeUrl: modelData.badgeUrl || ""
            title: modelData.title
            subtitle: modelData.description
            url: modelData.url || ""
            accent: Theme.warn
            // The median, not a countdown: it says when players usually have it,
            // which is the only thing the underlying statistic supports.
            figure: Fmt.playtime(modelData.medianSeconds)
            // A figure resting on a few dozen players is an approximation, and the
            // row already has a vocabulary for that: `exact: false` prints the
            // "~" (Fmt.approximate, which also refuses to print two).
            exact: false
            // Where it is won: a probable loss without its room is half an
            // answer, and the room is what decides whether a reload is worth it.
            note: Fmt.placeLabel(modelData.places)
            fraction: -1
          }
        }

        Text {
          width: parent.width
          text: "sur " + HudState.missablesRemaining + " manquables restants"
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          wrapMode: Text.WordWrap
        }
      }

      Text {
        width: parent.width
        text: HudState.stale ? "· données figées (API injoignable)" : ""
        color: Theme.hardcore
        font.pixelSize: Theme.fontTiny
        visible: text !== ""
        wrapMode: Text.WordWrap
      }
    }

    // Says "there is more below" rather than letting a row end mid-height and
    // read as a rendering fault. Only drawn when something is actually cut.
    Rectangle {
      anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
      height: Theme.gap * 2
      visible: topArea.clipped
      gradient: Gradient {
        GradientStop { position: 0.0; color: "transparent" }
        GradientStop { position: 1.0; color: Theme.bg }
      }
    }
  }

  // Library breakdown + account, pinned to the bottom of the bar.
  Column {
    id: bottom
    anchors { left: parent.left; right: parent.right; bottom: parent.bottom }
    spacing: Theme.gap

    // ---- this game, across evenings and players ---------------------------
    // Slow information, so it sits low, beside the library breakdown. Every line
    // hides when its figure is unknown; the remaining-time estimate is worded as
    // the median it is, with tonight's own figures a few lines up for contrast.
    Column {
      id: gameBlock
      width: parent.width
      spacing: 2
      readonly property var g: HudState.onThisGame
      visible: !HudState.syncing && !HudState.ended && g !== null && lines.length > 0

      // Minute resolution, like the session line, and for the same reason.
      property double now: Clock.now()
      Timer {
        interval: 30000
        repeat: true
        running: HudState.active && HudState.session !== null
        onTriggered: gameBlock.now = Clock.now()
      }

      readonly property var lines: {
        const g = gameBlock.g;
        if (!g) return [];
        const out = [];
        if (g.evenings !== null && g.pastMs !== null) {
          const tonight = HudState.session ? gameBlock.now - Date.parse(HudState.session.startedAt) : 0;
          const nth = g.evenings === 1 ? "1re" : g.evenings + "e";
          out.push(nth + " soirée · " + Fmt.playtime((g.pastMs + Math.max(0, tonight)) / 1000) + " au total");
        }
        if (g.rank !== null)
          out.push("rang " + Fmt.thousands(g.rank)
                   + (g.players !== null ? " sur " + Fmt.thousands(g.players) : ""));
        if (g.share !== null)
          out.push(Fmt.percent(g.share.pct) + " des joueurs ont " + g.share.atLeast + " succès ou plus");
        if (g.remainingSeconds !== null)
          out.push("~" + Fmt.playtime(g.remainingSeconds) + " restantes au rythme médian");
        // Once the line at the top has gone: where the last sitting ended.
        const tonightMs = HudState.session ? gameBlock.now - Date.parse(HudState.session.startedAt) : 0;
        if (g.lastTime && tonightMs >= 15 * 60000)
          out.push("dernière fois " + Fmt.ago(gameBlock.now - Date.parse(g.lastTime.endedAt)) + " : " + g.lastTime.presence);
        return out;
      }

      Rectangle { width: parent.width; height: 1; color: Theme.border }
      Item { width: 1; height: 3 }

      Text {
        text: "SUR CE JEU"
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        font.letterSpacing: 1.2
      }

      Repeater {
        model: gameBlock.lines

        Text {
          required property string modelData
          width: gameBlock.width
          text: modelData
          color: Theme.textDim
          font.pixelSize: Theme.fontTiny
          elide: Text.ElideRight
        }
      }
    }

    // ---- per-console progression (RA's "Progression Status") --------------
    Column {
      width: parent.width
      spacing: 3
      visible: HudState.consoles.length > 0

      Rectangle { width: parent.width; height: 1; color: Theme.border }
      Item { width: 1; height: 3 }

      Text {
        text: "PROGRESSION PAR CONSOLE"
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        font.letterSpacing: 1.2
      }

      Row {
        spacing: 10
        Repeater {
          model: [
            { label: "Inachevés", color: Theme.textDim, dot: false },
            // RA's "Beaten" and "Mastered", in the site's own colours.
            { label: "Terminés", color: Theme.raBeaten, dot: true },
            { label: "Maîtrisés", color: Theme.raMastered, dot: true },
          ]
          Row {
            spacing: 3
            Rectangle {
              width: 6; height: 6; radius: 3
              color: modelData.color
              visible: modelData.dot
              anchors.verticalCenter: parent.verticalCenter
            }
            Text {
              text: modelData.label
              color: modelData.color
              font.pixelSize: Theme.fontTiny
              font.bold: modelData.dot
            }
          }
        }
      }

      Item { width: 1; height: 2 }

      Repeater {
        // Cap the list: the bar has finite height and the account block below
        // must stay visible. Sorted by library size, so the tail is noise.
        model: HudState.consoles.slice(0, 6)
        ConsoleProgress {
          width: parent.width
          console_: modelData
        }
      }

      Text {
        text: HudState.consoles.length > 6
          ? "+ " + (HudState.consoles.length - 6) + " autres consoles" : ""
        visible: text !== ""
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
      }
    }

    // ---- account ----------------------------------------------------------
    Item {
      width: parent.width
      height: accountCol.implicitHeight
      visible: HudState.profile !== null

      MouseArea {
        id: profileHover
        anchors.fill: parent
        hoverEnabled: true
        cursorShape: Qt.PointingHandCursor
        enabled: HudState.profile && HudState.profile.url
        onClicked: Links.open(HudState.profile.url)
      }

      Column {
      id: accountCol
      width: parent.width
      spacing: 4

      Rectangle { width: parent.width; height: 1; color: Theme.border }
      Item { width: 1; height: 2 }

      Row {
        width: parent.width
        spacing: 8

        Image {
          id: avatar
          width: 40
          height: 40
          source: HudState.profile && HudState.profile.avatarUrl
            ? HudState.profile.avatarUrl : ""
          visible: source != ""
          fillMode: Image.PreserveAspectFit
          asynchronous: true
          cache: true
        }

        Column {
          width: parent.width - (avatar.visible ? avatar.width + 8 : 0)
          spacing: 1
          anchors.verticalCenter: parent.verticalCenter

          Text {
            width: parent.width
            text: HudState.profile ? HudState.profile.user : ""
            color: profileHover.containsMouse ? Theme.accent : Theme.text
            font.pixelSize: Theme.fontSmall
            font.bold: true
            font.underline: profileHover.containsMouse
            elide: Text.ElideRight
          }

          Text {
            width: parent.width
            text: HudState.profile
              ? Fmt.thousands(HudState.profile.totalPoints) + " pts au total" : ""
            color: Theme.textDim
            font.pixelSize: Theme.fontTiny
          }
        }
      }

      // Same wording as the RA profile page.
      Text {
        width: parent.width
        text: {
          const p = HudState.profile;
          if (!p || !p.rank) return "";
          let line = "Rang sur le site : " + Fmt.thousands(p.rank);
          if (p.rankTotal) line += " sur " + Fmt.thousands(p.rankTotal);
          if (p.topPct !== null) line += " (top " + Fmt.percent(Number(p.topPct.toFixed(2))) + ")";
          return line;
        }
        visible: text !== ""
        color: Theme.textDim
        font.pixelSize: Theme.fontTiny
        wrapMode: Text.WordWrap
      }
      }
    }
  }
}
