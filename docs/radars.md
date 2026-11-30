# Radars

Part of the [architecture docs](README.md): the missable radar, what is playable here, the proximity radar.

## The missable radar

RA tags an achievement `missable` when a single playthrough can put it out of
reach. The panel already carried that tag on every row, which is worth little
mid-run: a flat list of 38 missables does not answer *is it too late for this
one?*

### Placing the player on RA's clock

`API_GetGameProgression` publishes, per achievement, the **median time to unlock**
counted from when a player first touched the set. That is the only clock RA
exposes, and it is enough to locate the player on it:

```
position       = p90( medians of the achievements already earned )
flag a missable if it is un-earned and its median < position
```

No knowledge of the game's geography is needed, which is the point — the same
code works for every set RA has progression data for.

```mermaid
flowchart LR
  A[HudGameAchievement list<br/>type + unlocked, per user] --> C[toHudMissables]
  B[API_GetGameProgression<br/>median unlock times] --> C
  C --> D{"median &lt; position?"}
  D -- yes, sample big enough --> E["behind[] — shown as a warning"]
  D -- no --> F[silent]
  D -- sample too thin --> F
```

### Why p90 rather than the maximum

The maximum is the obvious estimator and it is fragile: one lucky early unlock of
a normally-late achievement drags the apparent position hours forward and flags
most of the set. p90 discards that tail. Both were run against a real session
(game 355, 46 of 109 earned) and produced the **same single flag** out of 23
un-earned missables, so the robust estimator costs nothing here and bounds the
damage on sets where the tail is worse.

### What the radar may not claim

This is a **pace** signal, not proof of a lockout. RA does not publish, and
cannot publish, "this is now impossible" — that lives in game state no API
exposes. So the panel says *probably* past, in amber rather than the red used for
hardcore, and `src/missables.ts` refuses to sharpen the claim beyond what the
data carries. Overstating it once would make the block ignorable forever.

### Sample sizes are small, and travel with the answer

The medians behind ALttP's set rest on **11 to 53 players each**, against 46,416
distinct players overall. That is far thinner than the unlock-rate figures on the
same page. Below `MIN_SAMPLE` (15) an achievement is reported `unknown` rather
than judged, and the sample size is published so the panel can show what a claim
rests on. The threshold is deliberately low: a bar tuned for a well-populated
statistic would discard every late achievement and blind the radar exactly where
a run is most expensive to redo.

### Cost

One request per game and mode, cached on disk for seven days under
`$XDG_CACHE_HOME/ra-hud/patch/progression/`. Mode is part of the cache key
because `h=1` selects a different population, not a different view of the same
one. A failure is retried every ten minutes and costs the radar only: the medians
are an embellishment on one game and must never delay the summary and sentinel
polls the rest of the panel depends on.

## What is playable here

<img src="media/here.png" alt="Standing in the cellar: what to do now, and the room achievements within reach" width="260" align="right">

The missable radar above is retrospective by construction: it compares your
position on RA's median clock against when most players unlocked a one-shot
achievement, so the strongest thing it can ever say is *"you have probably walked
past this"*. Useful, and too late.

The proximity radar below is present-tense but deliberately narrow — it only
speaks when a trigger is one condition from firing.

Neither answers the question a player actually has on walking into a room: **what
can I do here?** `src/here.ts` does, and it costs nothing extra to ask.

### Finding "here" without knowing the game

There is no per-game configuration, and there must not be. What RA publishes is
the set, and its shape gives the answer away: **an address that many triggers
gate on with `= <constant>`, each against a different constant, is the byte the
set uses to distinguish rooms.**

That search already existed — it is how the progress trackers decide which
counter is local and which is whole-run (*Which counter goes first*). It was
extracted as `findPlaceDiscriminators` and is now fed two different populations
on purpose: tracker ordering judges on the 16 measured achievements of A Link to
the Past, because that is the population being ordered and the behaviour verified
on real sessions; this judges on all 109 triggers, which is far more evidence for
the same question. Both land on `0x00040c` — "Map ID" in the code notes.

Measured on ALttP: **47 of 110 achievements are bound to a place, across 15
distinct values, and the address count and span count did not move** (343
addresses, 4 spans, 3,635 bytes per poll, exactly as before). Every trigger that
belongs to a room already gates on that byte, so the poll was carrying it.

### Naming the place, in the set author's words

A number is not a place. But the rich presence script already carries the
mapping: ALttP declares `Lookup:Location` and uses it as `@Location(0xH00040c)`,
the very address the search finds. So the name is free, and it is the set
author's: *"In Turtle Rock"*, not *"map 24"*.

**The fallback entry is not used as a name**, and that refusal was earned on a
live session. ALttP's table ends `*=Exploring Hyrule`; using it produced

```
ICI · EXPLORING HYRULE          ← from the Location lookup's catch-all
Exploring the Dark World • …    ← the rich presence, three lines above
```

— the panel contradicting itself about where the player was standing. And the
catch-all *value* is the one whole-run triggers gate on ("complete the game
swordless" requires being in the overworld), so the rows underneath were not
local either. A catch-all is not a place. When a set names places and does not
name this one, the author is saying "anywhere else", and the block is dropped.

### Ordering is the design

This block is the only place the panel offers a **choice** rather than a fact, so
it leads with what you would regret missing:

1. **missables** — leaving the room is what makes them unwinnable;
2. **progression and win conditions** — the critical path;
3. everything else by unlock rate, **commonest first** — the cheapest way to turn
   a visit into an unlock.

Each row carries its points and its unlock rate, because a choice needs its
price. Anything already earned in the mode being played is dropped, exactly as
the trackers and the radar drop it.

### What it refuses

- No discriminator found (a set too small, or one that tracks position another
  way) → no block, and there is nothing to degrade to.
- An achievement gating on more than half the known place values is using the
  byte as a filter ("not in a dungeon"), not as an address → excluded.
- The address unreadable this poll → no block. Guessing a room is worse than
  silence.
- A missable listed here is *not* also listed under `SANS RETOUR`: this block
  read the set's own place gate, the other is an estimate off a median, and the
  panel must not argue with itself.

### Places, everywhere

The selector and its names are known for **every** achievement of the set, not
only for the room on screen, so the daemon labels the whole list once per set
(`placesOf` in `src/here.ts`) and publishes it in the slow half as
`achievements[].places`. Four consequences, none of which costs a request or a
memory read:

- **Missables say where.** `SANS RETOUR` reads "It's a Trap! — In Thieves'
  Town": a probable loss without its room is half an answer, and the room is
  what decides whether reloading a save is worth it.
- **An "Ici" chip** filters the list to the current place. It shows only while
  there is one, and the filter lets go the moment you leave, keeping the choice
  for the next dungeon.
- **"2/5 ici"** heads the block: earned in this room out of everything the set
  ties to it, counted in the mode being played, like the rest of the block.
- **A "Lieu" sort** groups the list by place, in the order the set first reaches
  each place. Set authors list achievements roughly in play order, so this is
  dungeon order; alphabetical "In …" names would not be.

An achievement a set allows in several rooms lists each, and the row shows the
first plus "+n". Names only: a selector the set never names gives every
achievement an empty list, and the chip, the sort and the labels all stay
hidden. Measured on A Link to the Past: 31 of 109 achievements labelled, across
13 places; the rest are bound to no room, or to one the lookup only covers with
its catch-all — which is not a place.

The labels arrive a moment after the list, once the set's logic is loaded, so
their arrival is a term of the slow fingerprint of its own; without it,
`state.json` kept the unlabelled list until the next unlock.

## The proximity radar

`compileChallenges` deliberately keeps only the achievements carrying a `Trigger`
condition, because that is rcheevos' rule for a challenge *indicator*. On a
typical set that is a handful out of a hundred, so most of a trigger engine that
already works here never runs. `src/proximity.ts` compiles the rest and asks a
different question of them: not "is this primed?" but **"how many conditions are
still false?"**.

One is the interesting answer. It is the difference between a player about to
leave a room they cannot re-enter and one who is finished with it.

**It is off by default** (`RA_PROXIMITY`). The two filters below are heuristics
that want tuning against a real session, and compiling every trigger raises the
address count past what the span planner's published figures were measured on.
The daemon logs both numbers for the set you are playing, so this is a switch to
flip once you have looked at your own, not a default to inherit.

### Noise is the problem, not cost

Almost every trigger in a set is unmet at any given moment, simply because you
are elsewhere in the game. Two filters, both heuristic, both dials:

- **`RA_PROXIMITY_MAX_UNMET`** (default 1). The strong one. "One condition
  missing" is a claim worth reading; "eleven conditions missing" is the rest of
  the game.
- **Evidence of engagement.** Either a hit counter has advanced — proof this
  session actually interacted with the trigger — or the trigger has been `active`
  rather than `paused` for a run of consecutive polls (two seconds' worth at the
  default cadence). Sets use `PauseIf` for exactly this purpose ("not in this
  dungeon"), so a trigger that stays unpaused is one whose gate you are standing
  inside.

### One pass, two answers

When the radar is on it feeds the challenge indicators too, and
`readChallenges` is not called at all. That is not an optimisation: a trigger
must be advanced **exactly once per poll** or every hit counter it carries
doubles. `readProximity` therefore returns the primed ids alongside the rankings,
and an achievement that is primed is never also marked within reach — it is
already on screen in the block above.

### Merged into the within-reach block

The radar used to draw its own block, À PORTÉE, under the ICI block. An
achievement both bound to the room and one condition away was then drawn twice,
in two blocks competing for the same 291 pixels of bar. They are one block now,
titled **À PORTÉE** (with the place name when there is one):

1. the rows the set ties to the current place, in their own order — missables,
   critical path, commonest — and a row the radar puts within reach carries the
   missing condition instead of its unlock rate, in green;
2. then the radar's finds from *elsewhere*, fewest conditions missing first.

The second group is the trap the merge had to avoid. "Collect 999 rupees" is
bound to no place, so folding the radar into a block about the room would have
made it vanish. Those rows keep up to two slots of their own (`REACH_RESERVED`
in `src/live.ts`), so a room with many achievements cannot push them off the
bar; `RA_HERE_MAX` caps the block as a whole, and `RA_PROXIMITY_MAX` is gone.
`RA_PROXIMITY` still decides whether every trigger is compiled at all.

### Per-condition detail

`evaluateGroup` in `src/trigger.ts` always knew which condition dropped `met`; it
simply discarded the information. It now returns `unmet` (positions) and `total`,
and `TriggerRuntime.detail()` exposes the last poll's outcome. The change is
purely additive — `readChallenges` is untouched.

A trigger with alt groups reports the core's unmet conditions plus those of the
**closest alt**, not the sum over all of them. A set offering four routes to the
same achievement must not read as four times further away than it is.

### Naming the conditions

This feature shipped once asserting that RA published no naming for RAM
addresses, so a condition could only ever be shown as `0xH00f343>d0xH00f343`.
**That was wrong**, and it made the radar close to useless — the first person to
hover a row said so immediately.

Set developers annotate addresses in RA's Memory Inspector, and the Connect API's
`dorequest.php?r=codenotes2` returns those annotations: 736 of them for A Link to
the Past, covering 86 % of the addresses a full trigger compilation reads. The
same condition then renders `Bombs possessed ↑`. See `src/code-notes.ts`.

A note is free text in whatever style its author chose. Three things have to be
done to it before it fits a 291 px bar:

- **take the first line only** — the rest is usually a value enumeration
  (`0x01=Player select`, …), which is a reference table, not a HUD row;
- **strip the size marker** — `[8-bit] X`, `X [16-Bit]` and `(32) X` all occur,
  and the condition already knows its own width;
- **name the bit** when the condition reads one — a note describes the whole
  byte, so "Pendants obtained" and "Pendants obtained bit 2" are different claims
  and the trigger is making the second.

### The radar only shows what it can explain

A condition that cannot be named honestly is dropped, and the whole row with it.
This is the rule that makes the block worth reading, and it was learned twice
from the same reaction — a row nobody can parse reads as a bug in the panel, not
as a hint. Refused:

- **Any operand with no code note.** Half a name is not a name; mixing the two
  vocabularies in one string is worse than either alone.
- **A `Measured` condition, and any accumulator tail.** `M:0xQ00f248=35` is
  thirty-four chest bits summed, not "bit 4 equals 35"; `M:0=56` is a thirty-two
  term chain, not zero equalling fifty-six. Progress belongs in the tracker
  block, which renders it correctly as `24/35`.
- **A scaled term** (`0xH0204*0.125`), which has no short honest rendering.

The count leads regardless, because it is the part that is always readable.

### Why most "one away" triggers are edge tests, and why that is fine

Measured on a real set mid-dungeon: 3 triggers at one unmet condition, 63 at two,
22 at three. Nearly every one of the 3 was waiting on an edge — `X > d(X)`, which
is how RA writes "you picked the item up".

Our `delta` is the previous *poll*, 250 ms back, not the previous frame, so that
edge is essentially never observed and the trigger stays one condition short
indefinitely. That looked like a reason to filter these out. It is not: the row
is a true statement of what is missing, it is the most actionable thing the radar
can say once the address is named, and it clears on its own — RetroArch's own
rcheevos does see the frame, the unlock lands, and the earned filter drops the
row.

Filtering them would have removed exactly the rows worth reading. Naming them was
the fix.

### It is best-effort, like the challenge indicators

Same reason: rcheevos evaluates every emulated frame and we sample a few times a
second. See *Challenge indicators* above for which way that errs. Nothing here is
published as exact.
