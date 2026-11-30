# The panel

Part of the [architecture docs](README.md): rendering, interaction, bar geometry.

## Rendering: why the overlay layer

The requirement was a **centred** game with **both** black bars used. That rules
out the naive approach of running RetroArch in a borderless window offset to one
side with a normal window in the gap.

`wlr-layer-shell` defines stacking layers independent of the normal window
stack. A surface on the `overlay` layer draws above everything, including a
fullscreen window, so RetroArch keeps exclusive fullscreen — no compromise on
VRR or latency — and the panel paints on top of the bars.

**This was verified, not assumed.** On KWin 6.7.4 (Plasma 6.7.4, Wayland), a
probe panel on the `overlay` layer stayed visible above RetroArch in both
`video_windowed_fullscreen = true` and `false`.

Two properties matter as much as the layer:

- `exclusionMode: ExclusionMode.Ignore` — without it the panel reserves screen
  space, which shrinks the usable area and can push RetroArch's surface
  off-centre, moving the very bars we are drawing into.
- `WlrKeyboardFocus.None` — the panel must never take keyboard or controller
  input away from the game.

### Fallback, if a future KWin stops honouring this

Set `video_windowed_fullscreen = "true"` and run RetroArch as a centred
borderless window, then replace `PanelWindow` with plain windows pinned by KWin
window rules (position + keep-above + no focus). The QML content components are
unchanged; only the window type differs.

## Interaction

<img src="media/missing-list.png" alt="The right bar: progress, latest unlock, filter and sort chips, and the missing list" width="260" align="right">

The panel is clickable, and deliberately **pointer-only**:
`WlrKeyboardFocus.None` means keyboard and controller input always reach the
game, never the HUD. Layer-shell keyboard interactivity is independent of
pointer input, so clicks and wheel scrolling still work.

- each row is badged with its RA type — *Progression*, *Manquable*, *Victoire*
  (RA's `win_condition`, shortened to fit the bar). RA renders these markers
  monochrome and leans on icon shapes; at 10 px in peripheral vision only colour
  survives, so each type carries a hue instead: blue for the critical path, red
  for losable, green for the win condition;
- an **EN COURS** block under the rich presence card carries what RetroArch would
  be drawing in the corner the right bar now covers: running leaderboard timers
  first, then measured progress closest-to-done first. It hides itself when there
  is nothing in progress, and a `~` marks a figure that is an anchored clock
  rather than a reading;
- a tracker row opens its achievement's RA page; a timer row is not a link,
  because a leaderboard page mid-attempt is not what anyone wants;
- clicking the box art or the game title opens the game's RA page;
- clicking any achievement row opens that achievement's RA page;
- hovering a row reveals its description;
- filter chips: missing / unlocked / all — missing is the default, since that is
  the list you actually act on while playing;
- type chips: progression / missable / win condition, wearing the same colours as
  the row badges so they double as the list's legend. Clicking the active one
  clears the filter, which is why there is no *all* chip;
- sort chips: RA display order, points, rarity, unlock date, and place — the
  last only on a set that names its places. The rarity sort reads the same
  per-mode figure the row prints, so switching modes reorders the list
  consistently with its labels;
- an **Ici** chip beside the type chips, while the player stands in a named
  place: the list narrows to what the set ties to it. Each row ends with its
  place, which is the part that elides when the line runs short. See *Places,
  everywhere* in `radars.md`;
- set chips, **Tous · Principal · LOW%**, only on a game with subsets. RetroArch
  runs a game's core set and its subsets at once, so the list holds both, and in
  a rarity or points sort they interleave; one click narrows it to one set. The
  choice is kept for the next game that has that subset and ignored on the
  others (`effectiveSetFilter` in `shell/logic/achievements.mjs`). See
  [subsets](subsets.md).

The direction toggle used to be a control of its own on a fourth row. Clicking
the already selected sort key to flip it is the same two states in one control,
and the row it frees pays for the type filter: the block is three rows now, as it
was before the filter existed -- four on a game with subsets, the only case where
the set row has anything to choose.

**Right-clicking** a row of the list pins it as the evening's goal: an
**OBJECTIF** block heads the left bar with the pinned achievements not yet
earned in the mode played, and a right click there unpins. Pins live in
`panel-prefs.json`, keyed by game, and a pinned row carries a ★ in the list.
Nothing else on a pointer-only panel would reveal a right click, so hovering a
row says what it does.

**Paused**, the bar is read rather than glanced at — `GET_STATUS` reports
`PAUSED` whenever frames stop, including RetroArch's own menu and losing focus
with `pause_nonactive`. Descriptions then show without hovering, and the daemon
publishes the in-progress and within-reach blocks without their row caps, the
bar's height still clipping what does not fit.

**A degraded line** under the console name names whatever runs below par —
rich presence from the server, RetroArch's log not followed, the command
interface silent — and hovering it says what each costs. All three used to fail
silently: the panel looked the same while showing staler data. In the normal
case the line is absent.

**A figure's colour** is `"transparent"` when nothing overrides it, never `""`:
an empty string becomes an *invalid* colour, which QML draws opaque black. That
was how every submitted result, and every clock past your best, went black.

**A rare unlock** — under 5 % of players in the mode played — sweeps brighter and
slower than an ordinary one, still exactly once, and the header reads
"DERNIER SUCCÈS · RARE, 2.9 %".

Links open through `xdg-open`, launched with `Quickshell.execDetached`.

Filter and sort choices persist across restarts via `shell/Prefs.qml`, a
`FileView` + `JsonAdapter` bound to `~/.local/state/ra-hud/panel-prefs.json`.
They live in the state directory rather than the config directory on purpose:
they are clicked, not hand-edited, and losing the file must be harmless — it is
recreated with defaults on first run.

Filtering and sorting are chip-driven rather than typed, on purpose: a text
field would require taking keyboard focus, which is exactly what the panel must
never do mid-game.

The achievement list is a `ListView`, so delegates are recycled and only the
badges of visible rows are ever downloaded — the list is routinely 100+ entries.

## The moment of the unlock

<img src="media/rare.png" alt="A rare unlock: the latest-unlock heading names its rarity" width="260" align="right">

**The picture.** With `cheevos_auto_screenshot` on, RetroArch saves a capture of
every unlock, named `<content>-cheevo-<achievementId>.png`. The daemon looks the
latest unlock's file up by that id (`src/captures.ts`) and the panel shows it
beside DERNIER SUCCÈS; a click opens it full size. The original plan was to
send `SCREENSHOT` over UDP and claim whichever file appeared next — timing
correlation, wrong the moment two unlocks cascade or the player takes a capture
of their own. The id in the name makes the association exact, so the daemon
never asks for a picture, only finds one. Off, there is simply no picture, and
`pnpm checkup` says so.

**A personal best.** A submission is judged against the best RA held for you
the moment it lands, and the row says RECORD PERSONNEL in gold with one sweep,
for fifteen seconds instead of eight. Judged then and frozen, because the
standings are refetched right after a submission and the new best would
otherwise erase the comparison it came from. Timed boards only: they are the
ones RA gives a best in milliseconds for.

**The recap.** The panel used to vanish the instant RetroArch closed — exactly
when the evening's tally becomes interesting. When a session ends, the daemon
assembles a recap from its session log before closing it (`src/recap.ts`): time,
unlocks with their pictures, points, attempts per board with the session's
best. It publishes it with an `until` twenty seconds out; `HudState.active` keeps
the bars up while it is set, and the daemon clears it on its own clock, which
hides them. Loading other content clears it at once, so the next game never
shows the last one's recap, and a sitting that produced nothing in under a
minute gets none.

## What to do now

<img src="media/next-step.png" alt="À faire maintenant: the pinned goal, one named condition away, heads the bar" width="260" align="right">

One achievement heads the within-reach block when there is something worth
doing right now -- and nothing when it cannot be said as fact. The rule
(`nextStep` in `src/next-step.ts`; the panel only draws `live.next`):

- **Only what the proximity radar puts a named condition or two away.** The
  radar publishes such a row only when every missing condition can be named
  from the set's own code notes ("Bombs possessed ↑"), and never for an
  achievement earned in the mode played -- checked a second time against the
  list. The step states nothing the radar does not already state on its row:
  « À FAIRE MAINTENANT · TON OBJECTIF — Sigil Collector — à une condition :
  Sigils held ↑ ».
- **Picked by urgency:** pinned as the evening's goal, then missable, then the
  achievement of the week, then tied to the place you are in, then the set's own
  order. The reason is the header.
- **Silent when the radar's word is in doubt:** emulated memory unreadable, the
  local evaluator distrusted by the server (its address space is wrong, so is
  every reading), RA still describing another game, the sitting over -- or
  simply nothing within reach.
- **Stable before it speaks.** A candidate must hold for three seconds before it
  shows: a room transition, or a byte read mid-change, must not flash a
  suggestion. It goes the instant it stops holding -- a stale suggestion is the
  one kind that would be wrong.
- **Listed once.** While suggested, it is left out of the within-reach rows below.

The known limit is the radar's own: it samples emulated RAM a few times a
second, so a `ResetIf` true for a single frame can escape it. The three-second
window and the refusal of any condition it cannot name narrow that further, and
the wording promises no more than the radar's row does. Every rule above has a
test, the silences included. `pnpm scenario next --panel` shows it.

### Measured, not assumed

Until 2026-10-18 the panel decided the step itself, so nothing knew how often it
was right. The decision moved into the daemon -- the same rules, the same three
seconds, the same tests ported -- for one reason: what is recorded has to be
exactly what was on screen. Each showing is a row of the session log
(`suggestion`, revision 5, see [history](history.md#suggestions)), closed when
the step goes, and credited when the achievement follows while it is shown or
within five minutes (the player read it, left the room for a key, came back).
The **Technique** tab of the dashboard reads the last 30 days: « 12 affichées ·
9 suivies du succès (75 %) · délai médian 2 min ». The journal says it too:
`next.shown`, `next.hidden`, `next.hit`.

What this measures is a share of suggestions followed, not whether each named
condition was true at that instant: a player can ignore a perfect suggestion,
and an unlock can follow by another route. A low share is still the signal that
matters -- suggestions nobody follows are noise on a 291-pixel bar. The pins it
ranks first are read from the panel's `panel-prefs.json`, validated with Zod
(`src/panel-prefs.ts`): the file is another process's output, editable by
hand, and a malformed one must cost the pins, not a crash on every tick. A
file written by a panel older than pins has no `pinned` key at all, which means
none pinned: the real file was one, and the first schema called it invalid
until the deploy's own journal said so (`prefs.invalid`, fixed the same hour).

Every visual capture of the bars stayed identical to the pixel when the
decision moved: the scenarios compute `next` with the daemon's own code.

## The last time

<img src="media/last-time.png" alt="A line under the rich presence: where the last sitting ended, three days ago" width="260" align="right">

As a game loads, the question is "where was I?". For the first quarter of an
hour of a sitting, a line under the rich presence answers it with where the
previous sitting of that game ended -- the rich presence it last showed -- and
how long ago: « La dernière fois, il y a 3 j : In Turtle Rock · 7 ❤️ ». After
that, today's own presence has answered it, and the line moves down into SUR CE
JEU. The dashboard always shows it above the evenings. Elapsed time rather than
calendar days ("il y a 20 h", never a wrong "hier"); see `ago` in
`shell/logic/format.mjs`. `pnpm scenario lasttime --panel` shows it.

## Beaten, mastered

<img src="media/recap.png" alt="The recap of a sitting that just ended" width="260" align="right">

The game's award sits beside the HARDCORE badge in RA's colours: **TERMINÉ** in
silver once beaten, **MAÎTRISÉ** in gold once mastered -- **COMPLÉTÉ** in a
softcore session, RA's own word for the softcore mastery. The daemon decides it
(`src/award.ts`) by RA's rule, on the core set and the merged list: beaten is
every `progression` achievement and one `win_condition` if the set has any;
mastered is every achievement, in the mode played. Pending unlocks count, so it
shows at the deciding unlock rather than when the site gets to the award, and
it costs no request.

When the award steps up during a sitting, the DERNIER SUCCÈS header reads
**JEU TERMINÉ** or **JEU MAÎTRISÉ** in gold for twenty seconds: the deciding
unlock is already being celebrated there. A game that arrives already beaten, or
another game loading, only sets the baseline -- the same guard as the unlock's
own celebration, so a restart never replays it. `pnpm scenario reach --panel`
then `pnpm scenario award` shows it.

## The achievement of the week

<img src="media/weekly.png" alt="The achievement of the week, on the loaded game and still to earn" width="260" align="right">

RA's weekly event is shown where it can be acted on. When it belongs to the
loaded game -- or one of its subsets -- and is still to earn, a **SUCCÈS DE LA
SEMAINE** row heads the within-reach block, and its row in the list carries a
**SEMAINE** tag. Whatever its game, the dashboard names it, with its game and
console, and says when it is earned. Whether you have it comes from the loaded
game's own row when there is one (earned in the mode played); otherwise from
RA's list of the week's unlocks, which holds only the latest 500, so a missing
name proves nothing and the panel then says nothing (`weeklyEarned` in
`shell/logic/achievements.mjs`).

## The dashboard

![The dashboard over A Link to the Past: missing achievements by place, the achievement of the week, every leaderboard with your rank](media/dashboard-live.jpg)

The bars have 291 logical pixels of width, and everything competes for them:
descriptions on hover, capped lists, blocks that give way. The dashboard is
where nothing has to: an ordinary window (`FloatingWindow`), not a third
layer-shell surface — the second screen is in use while playing, so it is
opened when wanted and moved, resized, parked on another desktop or closed like
any window. It reads the same `HudState` and reuses the bars' rows; it computes
nothing the daemon did not publish.

Three tabs, because one page had become a scroll: the game, the evenings, and
the machinery (`shell/DashboardContent.qml`, `shell/logic/dashboard.mjs`):

| Tab | Holds |
|---|---|
| **Jeu** | the missing list by place, the achievement of the week, within reach, the leaderboards |
| **Soirées & bilan** | where the last sitting ended, this game evening by evening, every game over 7 and 30 days |
| **Technique** | how the daemon sees the game (detection, where unlocks and the mode are read from, emulated memory), the panel's degradation notes in full, the requests sent to RA in the last hour, the release the panel runs from |

It opens on the tab last chosen (`dashboardTab` in `panel-prefs.json`), except
**Jeu** with no game loaded -- an empty page -- which gives way to **Soirées &
bilan**; a game loaded while it is open brings **Jeu** back. A heading only
shows over something: "SUCCÈS MANQUANTS" over no game read as a list that had
failed to load (fixed in the same change). Each tab is captured by `pnpm visual`.

What the tabs show:

- every missing achievement, **grouped by place** in play order, descriptions
  always visible;
- **within reach, uncapped**: every unearned achievement the set ties to the
  current place (read off `achievements[].places`, so the bar's row cap and its
  reserve stay where they are tested, in the daemon), then the radar's finds
  from elsewhere;
- **every leaderboard** with your best, your rank and the world's #1 — the
  standings the running clock already fetched, published as `boards` at no
  extra request;
- **the game evening by evening** from the session log (`byEvening`), finished
  sittings only;
- **every game over the last 7 and 30 days** (`overview`): time, evenings,
  unlocks and points, then each game's share, longest first -- RA's title when a
  sitting recorded one, the content's file name otherwise.

A `LazyLoader` builds the window on demand and tears it down on close, so it
costs nothing until opened. It opens from **"tableau de bord ⤢"** at the top of
the right bar, or over IPC for a keyboard shortcut bound in the desktop's own
settings — the panel never grabs one. `-p` names the instance by its config
path, which stays the same across restarts where the instance id does not:

```bash
qs ipc -p ~/Projets/ra-hud/shell/shell.qml call dashboard toggle
```

### The KDE shortcut

On Plasma 6 the shortcut is a launcher with an `X-KDE-Shortcuts` key, which
the shortcut daemon picks up when the application cache is rebuilt. Its
configuration (`kglobalshortcutsrc`) is not written by hand: KWin hosts the
daemon and rewrites the file. Restarting it would also take down the Wayland
session.

```ini
# ~/.local/share/applications/ra-hud-dashboard.desktop
[Desktop Entry]
Type=Application
Name=ra-hud — tableau de bord
Comment=Ouvre ou ferme le tableau de bord de ra-hud
Exec=/usr/bin/qs ipc -p /home/<you>/.local/share/ra-hud/current/shell/shell.qml call dashboard toggle
Icon=games-highscores
Categories=Game;
Terminal=false
X-KDE-Shortcuts=Meta+Shift+R
```

```bash
kbuildsycoca6        # the daemon registers ra_hud_dashboard_desktop
qdbus6 org.kde.kglobalaccel /component/ra_hud_dashboard_desktop \
  org.kde.kglobalaccel.Component.invokeShortcut _launch   # fires it, as the keys would
```

Verified on Plasma 6.8 (2026-10-18): the component registered with
`Meta+Shift+R` (`0x12000052`) without a restart, and firing it opened then
closed the dashboard. It is also an entry in the application menu, under Games.
To change the keys: System Settings > Keyboard > Shortcuts > *ra-hud — tableau
de bord*. This is desktop configuration, outside the repository.

Changing the launcher's `Exec` is not picked up by a cache rebuild alone: the
shortcut daemon, inside KWin, keeps the launcher it registered in memory, and
went on running the old command -- `No running instances for
".../Projets/ra-hud/shell/shell.qml"` in the user journal -- after the panel
moved to the deployed release (2026-10-18). Removing the file, running
`kbuildsycoca6`, putting it back and running it again re-registers the
component with the new command. The `Exec` now names `current`, which never
changes, so this was needed once.

An `IpcHandler` added to a running panel is not registered by a hot reload:
restart `ra-hud-panel.service` once after pulling it in (observed with
Quickshell 0.3.2). Opening and closing it mid-game moves neither the bars nor
the game.

## Logic outside QML

QML forgives everything: a misspelt field is `undefined`, a wrong comparator
returns `NaN`, and the panel draws something plausible either way. Two bugs
lived there unseen: unknown rarities floated to the top of a descending sort
(`(Infinity - x) * -1`), and a running clock showed `0:60.00` for the last few
milliseconds of each minute. So the decisions the panel makes on its own data
live in plain ES modules under `shell/logic/`, which the QML engine imports and
`node --test` runs unchanged:

| Module | What it decides |
| :-- | :-- |
| `format.mjs` | Number typography, clocks, playtimes, the `~` of an approximation, place labels, attempt notes |
| `achievements.mjs` | Earned in the mode played, rarity per mode, play-order place ranking, the list sorts, the dashboard's grouping, the "2/5 here" tally |
| `status.mjs` | What is running below par, and how each degradation is explained |
| `dashboard.mjs` | The dashboard's tabs and the one it opens on, the technical lines, the release label |

`Fmt.qml` and `HudState.qml` stay the facades the components call, so a call
site never changes when a rule moves. The modules take everything as arguments
-- the hardcore flag included -- and never touch a QML global, which is what
lets Node run them.

Measured on Quickshell 0.3.2: an `.mjs` imports as `import "logic/format.mjs"
as F` from a singleton or a component, and V4 gave the same results as Node on
the test cases. Quickshell's hot reload does not watch these files, so
`shell.qml` watches them itself and calls `Quickshell.reload(false)`, under the
same `Quickshell.watchFiles` switch.

`src/contract.test.ts` then holds the panel to the daemon:

- every `data.X` / `live.X` read, in QML or in a module, is a field
  `toSlowState` / `toLiveState` actually writes;
- every `Singleton.member` used is declared by that singleton;
- every `F.fn` called is exported by the module imported as `F`;
- the reload watch list matches the modules on disk.

A misspelt field now fails a test instead of hiding a block.

## Typography

Numbers follow French typography, through `shell/logic/format.mjs` (re-exported
by `Fmt.qml`) and nowhere else, so the panel cannot mix styles: thousands grouped by a narrow no-break space
(`118 378`, U+202F, which also never breaks a line), a decimal comma (`15,6`),
and the same space before a percent sign (`10,2 %`). Clocks are the exception
and keep a decimal point (`0:41.20`): stopwatch notation, and RA's own records,
written the same way, sit beside them on the same row.

## Bar geometry

The bar width is derived, never hardcoded:

```
barWidth = (screen.width - screen.height * contentAspect) / 2
```

This matters more than it looks on a scaled display. The target monitors are
3840×2160 physical but **2328×1310 logical** at ~165 % scale, and Quickshell
works in logical pixels. The formula yields 291 logical px — exactly the 480
physical px of the pillarbox — and keeps working if the scale, the resolution or
the core's aspect ratio changes.

## Web content in the bars: not inside Quickshell

Checked on 2026-10-18, for showing alltp-tracker's stream view in a bar during
a seed. A `WebEngineView` inside Quickshell 0.3.2 **aborts the whole process**
the moment it is created: QtWebEngine dies with `FATAL: Argument list is empty,
the program name is not passed to QCoreApplication. base::CommandLine cannot be
properly initialized` (read back with `qs log` from the instance's
`log.qslog`). Quickshell creates its application without an argument list,
which Chromium's command-line parser refuses; Quickshell has no pragma to change
that. Embedding web content in this panel would take all of it down.

What does work, checked the same day: a **separate process** -- Qt's own `qml`
runtime (`/usr/lib/qt6/bin/qml`, which passes its arguments and shares OpenGL
contexts as WebEngine needs) with KDE's `layer-shell-qt`
(`org.kde.layershell`, `QT_WAYLAND_SHELL_INTEGRATION=layer-shell`) -- rendered
the tracker's `?view=obs` grid in an overlay surface of 320×280 logical pixels at
the top-left, scaled by `zoomFactor = 320 / 512`. The surface *is* the area
drawn on, so nothing can reach past it: the same guarantee the bars have. Its
cost while running: about **450 MB** (PSS: 266 MB for the `qml` process, the
rest for Chromium's helpers). The feature was **abandoned** the same day: on
top of that process, the stream view would have had to track the game on its
own, which alltp-tracker deliberately leaves to its main view. Kept here for
whoever wants web content near the panel again: start from the separate
process, not from Quickshell.
