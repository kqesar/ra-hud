# Reading emulated RAM

Part of the [architecture docs](README.md): the trigger engine, pointer chains, trackers, leaderboard timers, the server oracle.

## Reading emulated RAM

Three things RetroArch computes and never shares: the rich presence string,
measured achievement progress, and leaderboard tracker values. The first is
merely stale through the API; the other two are absent entirely. All three are
recomputed here, from emulated RAM.

An earlier revision of this document declared that impossible. Two of its three
premises were wrong, and the corrections are worth stating because each was
verified against a live snes9x session rather than reasoned about:

| Claim | Reality |
|---|---|
| The log carries neither rich presence nor measured progress | **True.** Confirmed in real logs and in the binary's format strings. |
| Emulated RAM cannot be read | **False.** `READ_CORE_MEMORY` fails on snes9x ("no memory map defined"), but the legacy `READ_CORE_RAM` works — and routes through rcheevos' own address translation, so its addresses *are* RA addresses. |
| The achievement logic cannot be obtained | **False via the web API**, which returns an MD5 of `MemAddr` and `RichPresencePatch`. **True of the Connect API**: `dorequest.php?r=patch` returns the real thing. |

The remaining premise — that this means reimplementing the rcheevos condition VM
— is also wrong, provided the scope is chosen honestly.

### The subset, and why refusing is the whole design

rcheevos evaluates conditions once per emulated frame. We sample RAM four times a
second. Anything that depends on frame-by-frame state is therefore unreachable,
permanently, no matter how fast we poll.

The response is not to approximate it. `src/rcheevos.ts` **refuses** anything it
does not model exactly, and the caller drops that achievement. Stateful
constructs are parsed — the trigger machine needs them, see *Challenge
indicators* — but `isStateless()` keeps them out of anything that publishes a
number or a string:

| Supported | Stateful: trigger machine only | Refused outright |
|---|---|---|
| sizes `0xH` `0x` `0xW` `0xX` `0xI` `0xJ` `0xG`, bits `0xM`–`0xT`, bitcount `0xK`, nibbles `0xL`/`0xU` | hit targets (`.20.`) | `K:` Remember/Recall |
| `d`/`p` delta and prior | `P:` PauseIf, `R:`/`Z:` ResetIf, `T:` Trigger | float operands |
| `A:` AddSource, `B:` SubSource | `C:`/`D:` AddHits/SubHits | |
| `N:` AndNext, `O:` OrNext, `I:` AddAddress (pointer chains) | | |
| `Q:` MeasuredIf, `M:`/`G:` Measured | | |
| `*` and `/`, with division by zero yielding 0 as rcheevos defines it | | |

On A Link to the Past this compiles 15 of 16 measured achievements and all 23
rich-presence display lines. The one refusal counts rupee pickups frame by frame.

A HUD showing no number is fine. A HUD showing `3/20` frozen forever because 17
frame-ticks were never sampled is worse than no HUD, because it is believed.

### Getting the logic: the Connect API

The public web API hashes exactly the field we need:

```json
"MemAddr": "84899845eff12e3cab0d9ba51a905ffc",
"RichPresencePatch": "aeac4200f817f2ebc381675087f10aa4"
```

That is a deliberate anti-cheat measure with no web-API workaround.
`dorequest.php?r=patch` — the call rcheevos itself makes at game load — returns
the real logic, authenticated with the `cheevos_token` RetroArch already stores
in `retroarch.cfg`.

Three properties are non-negotiable, and `src/ra-connect.ts` enforces them:

- **It is not a public contract.** This is the emulator-integration API. It can
  change without notice; every failure path leaves the feature off rather than
  retrying hard. Same posture as the log tap.
- **One request per game**, then an on-disk cache under `$XDG_CACHE_HOME/ra-hud/patch`.
  RetroArch makes the identical request at the same moment; we must not be
  heavier than that.
- **The token travels in the POST body**, never the query string, so no URL
  carrying it can reach `journalctl`. It is never written to a state file or to
  the cache.

RA answers a request with no `User-Agent` with a bare `403`. The daemon sends
`ra-hud/0.1.0`, so the traffic is attributable rather than anonymous.

### When the set is revised

The cache has no expiry, and a set does get revised: achievements added,
removed, promoted from unofficial. RetroArch fetches the logic fresh at every
game load and follows the revision at once; the cache would keep the old logic
for good, and the new achievements would get no tracker, no radar row and no
place, with nothing saying why.

The web set the daemon already fetches for the achievement list names the
official achievements, so `checkRevision` (`src/live.ts`, pure part in
`src/set-revision.ts`) compares its ids with the cached logic's -- `Flags` 3,
the injected integrity achievements (ids from 100 000 000) left out -- once per
game load. A difference refetches the logic, rewrites the cache, recompiles and
owes the standings again, since recompiling drops them. The normal case costs
nothing: both lists are already in hand.

```mermaid
flowchart LR
  load[game load] --> cache{logic from<br/>the disk cache?}
  cache -- no, fetched this run --> done[trusted: what RA serves now]
  cache -- yes --> web[web set arrives]
  web --> drift{same official ids?}
  drift -- yes --> done
  drift -- no --> refetch[refetch logic, rewrite cache,<br/>recompile, re-owe standings]
  refetch -- request failed --> keep[keep the cached logic]
```

Two guards keep it from costing requests on its own:

- **Only cached logic is questioned.** Logic fetched during this run is what RA
  serves now; if the web set still disagreed with it, refetching would not help
  and would repeat on every poll.
- **An empty web set says nothing.** A failed or partial answer never throws the
  cache away.

Checked on real data (2026-10-18): A Link to the Past (109), Congo's Caper (14)
and Super Mario 64 (114 official beside 51 unofficial) show no drift, so a
normal start costs no extra request.

### Planning the reads

Addresses are planned, never guessed. The compiled rich-presence script, the
trackable achievements and the RAM-backed leaderboards each declare the addresses
they touch; `planSpans` coalesces them into contiguous requests with a 64-byte
gap tolerance, capped at 4 KB per span and 16 KB per poll.

On ALttP that turns ~40 addresses into 9 requests. A span RetroArch will not
answer is **left out of the snapshot** rather than filled with stale bytes, so
`peek` throws for it and only the items that needed it disappear — one unmapped
address must not blank the panel.

The 16 KB per-poll ceiling is a safety valve rather than a target, and
`RA_MEMORY_BUDGET_BYTES` moves it. It matters mainly to the proximity radar,
which compiles every trigger in a set instead of the handful carrying a `Trigger`
condition; the daemon logs the address count, span count and bytes per poll for
the set you are actually playing so the decision rests on your numbers rather
than on the ones measured here.

### Reading spans concurrently

Reads used to be strictly sequential — `await request(...)` in a `for` loop — so a
plan of nine spans cost nine round trips end to end and the poll was bounded by
their sum. Nothing required that: the reply matcher already discriminates on the
address RetroArch echoes back, so interleaved answers were never ambiguous.

Up to `RA_MEMORY_CONCURRENCY` requests (default 8) are now in flight at once. It
is *bounded* rather than unbounded for two reasons that both point the same way:
the transport is UDP with no flow control, so a burst can overrun a receive
buffer on either side; and RetroArch services every request on its main loop, so
a large burst competes with the frame the player is watching.

A span that does not answer in the burst is retried once, alone. That
distinguishes the two failure modes that used to look identical: a datagram lost
under load answers on the second try, whereas an address the core does not map
stays silent with the channel to itself and is correctly reported unreadable.

`delta` and `prior` resolve against the previous *poll*, 250 ms back, not the
previous frame. Edge-detecting conditions therefore rarely fire, which makes a
rich-presence line fail to match and fall through to a more general one. That is
the safe direction to be wrong in, and it is never used to invent a value.

### Test fixtures are synthetic, deliberately

The natural fixture here is a real set: real `MemAddr` logic, a real script, a
real RAM capture. It is also not ours to publish — RA hashes both fields in the
public API precisely so they are not redistributed, and the titles and
descriptions are community-authored.

So `src/fixtures/` describes an invented game whose logic uses every construct
real sets do. That proves the evaluator is self-consistent; it cannot prove it
agrees with rcheevos. `pnpm verify:live` closes that gap against **your own**
account and **your own** running game, and it is the check that matters:

```
compiled  : 23 display lines, 15/110 measurable achievements, 16 leaderboards
memory    : 121 addresses in 9 requests
  local  13:36:07  "Exploring the Light World • Master Sword & Book of Mudora • …"
  server 13:36:19  "Exploring the Light World • Master Sword & Book of Mudora • …"
  MATCH -- the address space, the parser and the evaluator agree with rcheevos.
```

It compares the way the daemon does, against a window of recent local strings
rather than the current one — see below.

### Challenge indicators: what is still winnable

RetroArch badges an achievement that is *primed* -- one you are in the middle of
and can still win. "Kill the boss without being hit" primes when the fight starts
and un-primes the moment you take damage. **The badge disappearing is the
information**: it says the attempt is dead and you can stop playing carefully.

That is a property of the trigger, not of a value, and it is the one part of this
system that cannot be read from a snapshot. rcheevos keeps per-condition hit
counters and reacts to `ResetIf` frame by frame, so `src/trigger.ts` keeps the
same state machine and drives it from our polls: alt groups, `Trigger`,
`ResetIf`, `ResetNextIf`, `PauseIf`, `AddHits`/`SubHits` and hit targets.

Two consequences, pulling in opposite directions:

- **Hit counts under-count.** One poll contributes at most one hit, so a target
  of 20 frames needs 20 polls. Targets of **1** -- a latch, "did this ever
  happen" -- are the common case and behave correctly: 25 of A Link to the Past's
  29 challenge achievements are built that way. Larger targets prime late or
  never, which only ever *delays* an indicator. Safe direction.
- **A `ResetIf` true for a single frame can be missed**, and that is the
  dangerous direction -- the badge lingering on a dead attempt. Two things make
  it rare: most resets are level conditions ("you left the room") that stay true
  as long as they matter, and our `delta` means the previous *poll*, so
  `health < d(health)` stays true for the whole window after a hit instead of one
  frame. That is exactly the case that matters most.

So challenge indicators are **best-effort and labelled as such**, while measured
progress stays exact. Keeping the two promises apart is what `isStateless()` in
`src/rcheevos.ts` is for: anything that publishes a number or picks a
rich-presence line refuses a stateful condition outright, and only the trigger
machine accepts one.

### `AddAddress`: reading through a pointer

The span planner decides an address list once per game and reuses it four times a
second. That works because a set's addresses are normally fixed. `AddAddress`
(`I:`) breaks the assumption on purpose: the condition reads a *pointer*, and
every following condition treats its own declared address as an offset from it.
It is how RA reaches an entity in a list, or a struct the game allocated.

On the SNES this is exotic. On consoles whose games allocate dynamically it is
ordinary, and the cost of refusing it was not a degraded set but an invisible
one — the achievement never compiled, so it contributed no tracker, no radar row
and no challenge indicator. Measured with `pnpm coverage`:

| Set | Before | After |
|---|---|---|
| Metal Gear Solid (PS1) | **0 / 112** | 112 / 112 |
| Super Mario 64 (N64) | 83 / 114 | 114 / 114 |
| GoldenEye 007 (N64) | 75 / 141 | 141 / 141 |
| eleven-set sample | 80.7 % | **99.9 %** |

The one remaining refusal across all eleven sets is a float operand, which is a
different gap entirely.

#### Two readings, both matching rcheevos

- The accumulator **replaces** rather than adds, which is what makes a chain a
  chain: `I:ptrA_I:ptrB_0xH10=5` reads the pointer at `ptrA`, then the pointer at
  `ptrB +` that, then the byte at `0x10 +` that. Adding instead would produce a
  plausible number from an unrelated address.
- It **resets after the first non-`I:` condition**, so a chain reaches exactly one
  condition unless it is repeated.

`indirectionOffsets` computes the offset in effect for every condition of a group
in one walk, and the four evaluation loops index into it. A set with no pointers
gets an array of zeros and behaves exactly as before.

#### Reading what you cannot plan

Addresses behind a pointer cannot go in the plan, and putting the *declared*
offset there would fetch an unrelated part of memory and look like it worked —
so `collectAddresses` skips them and collects only the chain's first link, which
is fixed and is what makes the rest resolvable.

`readIndirect` then reads in rounds: resolve what the current snapshot allows,
ask for exactly those addresses, repeat. Bounded at `MAX_INDIRECT_ROUNDS` (3), so
the deepest chain costs four round trips — about 20 ms against a 250 ms cadence,
and only for sets that use pointers. Rounds stop early, almost always after one,
because a pointer that has not moved resolves to spans the snapshot already
holds.

**Verified for zero cost on a direct set.** A Link to the Past before and after:
343 addresses, 4 spans, 3,635 bytes per poll, 233 polls a minute, 5.8 ms read and
0.53 ms evaluation. Identical figures — `readIndirect` returns after the first
read when the group list is empty.

#### `delta` behind a pointer needs no special case

It was going to be refused outright, and that would have been the wrong call. The
previous poll's snapshot either holds the same absolute address — the pointer did
not move, and the comparison is exactly right — or it does not, and `peek` throws,
dropping that item for that poll. Which is the honest answer: a delta across two
different addresses compares two different things.

### Empty alt groups, and why they were costing whole achievements

RA's editor serialises a trailing `S`, leaving an empty final alt group. It is
not rare — **59 of GoldenEye 007's 141 achievements end in one** — and the parser
refused it, which discarded each of those achievements whole. That is precisely
why it went unnoticed for so long: nothing rendered wrong, the triggers simply
never appeared, and an absent tracker is indistinguishable from a set that has
none.

An empty group is a group of zero conditions. A conjunction of nothing is true,
so a trigger carrying one fires on its core group alone — which is what rcheevos
does, and matching rcheevos is the only defensible reading of an editor artefact.

The feared consequence did not materialise. The worry was that the proximity
radar, which reports the *closest* alt group, would read an empty one as "zero
conditions missing" and announce every such achievement as about to fire. But
that reading is correct: an alternative that demands nothing further genuinely is
zero unmet out of zero, so what the radar reports is exactly the core group's own
remaining conditions — which is the honest answer.

Two things stay refused, because they are malformed rather than idiomatic:

- a trigger whose **every** group is empty — vacuously true everywhere, it would
  paint an achievement as permanently firing on the strength of having no
  conditions at all;
- an empty condition *inside* a real group (`0xH1=1__0xH2=2`) — inventing a
  meaning for that would be guessing.

Measured with `pnpm coverage` before and after: GoldenEye 007 went from 53 % to
**95 %** of its set compiling, and the eleven-set sample from 80.7 % to **86.1 %**.

### Coverage is a property of the set, not of this code

Worth knowing before assuming another game behaves like the one you tested. Real
figures, measured by compiling each set:

| Game | Rich presence | Measured trackers | Leaderboards |
|---|---|---|---|
| Zelda: A Link to the Past | 23 lines | 17/18 | 16/16 |
| Super Mario World | 1 line | 24/27 | 76/76 |
| Donkey Kong Country | 1 line | **3/14** | 10/10 |
| Donkey Kong Country 2 | 1 line | **0/20** | 2/2 |
| Donkey Kong Country 3 | 1 line | 8/27 | 5/5 |
| Chrono Trigger | 2 lines | 1/1 | 2/2 |

Rich presence works everywhere, because a script is a stateless expression by
design. Measured trackers vary wildly: DKC's counters are `AddHits` over
per-frame events ("collect N bananas"), which is a count we cannot reproduce, so
they are refused rather than shown wrong. That is the set's authoring style, not
a defect here, and nothing short of frame-accurate evaluation would change it.

ALttP's figure moved from 15/16 to 17/18 once three bugs in *this* code were
found, all of which had looked like set-authoring style. They are worth naming,
because each one hides as "that achievement just does not have a tracker":

- **`Measured` may live in an alt group.** The compiler read the core group only,
  so two achievements produced no counter at all. Alt groups are now candidates,
  each prefixed with the core group so its outer gate still applies, and the
  first candidate whose gate is open wins — sets write the same measurement twice
  under mutually exclusive gates, and taking the first unconditionally would hide
  the counter half the time.
- **`AndNext`/`OrNext` must chain into the following condition.** Each link used
  to be judged alone, which is right for AND and fatal for OR: the Light World
  chest counter is gated on `O:MapID=0_MapID=255` — overworld *or* indoors — and
  exactly one branch is ever true, so the gate was permanently shut. The Dark
  World counter, gated on two plain conditions, worked; that asymmetry is what
  disguised a loop bug as a property of one achievement.
- **A `delta` comparison before the measurement is not a display gate.**
  `d(total) > 51 AND d(total) < 56` is how a set makes an achievement fire once,
  at the transition to 56. Honouring it as a gate showed a fifty-six step counter
  only during its last four steps. A display gate answers "is this counter
  meaningful *now*", which no edge test can. The accumulator feeding such a
  condition is tracked too, because the condition itself often reads a bare `0`
  and the `delta` is invisible on it.

The remaining ALttP gap is genuine: "Masonry Maneuver" measures an `AddHits`
chain over flying tiles, which is the DKC case above.

### Which counter goes first: where you are, then how close you are

Trackers used to sort by percentage alone — finish the chests before you leave
the room. That rule was written for room counters and a whole-run counter breaks
it: "obtain all key items" sits at 91 % permanently and took the top slot from
the dungeon actually on screen.

So location-bound counters sort above global ones, and the original rule orders
each block. The interesting part is telling the two apart **without knowing the
game**. There is no per-game configuration here and there must not be: the HUD
sees hundreds of sets and RA publishes no schema for what an address means.

What RA does publish is the set, and its shape gives the answer away: **an
address that many trackers gate on, each against a different constant, is the
byte the set uses to say which place you are in.** The thresholds are three
trackers and two distinct values — two trackers can share an unrelated flag by
coincidence, three with differing values cannot.

On A Link to the Past that finds `0x00040c` (the code notes call it "Map ID"),
gated on by 14 of 16 trackers with 15 distinct values, while every other address
is used by one or two. The two counters left global are "obtain all key items"
and the map-completion one — exactly right.

Two details keep it honest. `!=` comparisons are excluded, because that is how
sets write "not on the file-select screen", which every achievement shares and
which says nothing about location. And a set too small to produce a
discriminator leaves every counter global, degrading to the previous ordering
rather than guessing.

### The server as an oracle

The one failure this design cannot detect on its own is an address space that is
wrong for a console nobody has tested. So the server checks our work: RA
publishes the string real rcheevos computed, a couple of minutes late.

The daemon keeps every locally computed string that could still be on the
server, and each server value should match one of them — comparing against only
the *current* string would false-alarm every time the player changes room. Three
consecutive server values matching nothing demote rich presence back to the
server's copy and log the fact once.

Two details decide whether it judges the evaluator or the lag:

- **A string's age runs from when it was replaced**, not from when it appeared.
  The server shows whatever RetroArch's last ping carried, every ~2 minutes, so a
  string stays a valid answer for one ping interval after it stops being current
  — `ORACLE_WINDOW_MS` allows two, for jitter and RA-side caching. The current
  string never ages out. Ageing from first appearance had two failures: a string
  current for longer than the window was gone by the time the player left it, so
  the server echoing it a moment later struck a correct evaluator; and a
  never-changing string, which is what a wrong address space often produces,
  emptied the window and stopped being judged at all.
- **A strike is a new server value.** The summary is polled faster than
  RetroArch pings, so one lagging value is read two or three times. Counting each
  read let a single disagreement — a reset that moves the player instantly while
  the server still describes the previous room — demote a correct evaluator on
  its own. Observed three times in one evening, retrying a boss on A Link to the
  Past.

Making it more tolerant across the board, by raising `ORACLE_STRIKES`, was
rejected: that trades this silent failure for the one the oracle exists to catch.

### Leaderboard timers: exact at both ends

| Part | Exactness |
|---|---|
| Start, cancel, submit | **Exact** — from the log |
| Final submitted value | **Exact** — RetroArch logs the number it sent |
| `VALUE` leaderboards with a stateless `VAL:` | **Exact** — read from RAM like a tracker |
| The `TIME` clock ticking in between | Anchored wall clock, ≤250 ms offset |

The clock freezes while `GET_STATUS` reports `PAUSED`. It still drifts if the
emulator does not run at 1× — fast-forward, rewind, slow motion — and there is no
way to detect that over the command interface. The panel marks an approximated
figure with a leading `~` rather than letting it pass as a reading.

When the attempt ends, the approximation is replaced by the figure RetroArch
logged having submitted, the `~` disappears, and the row lingers eight seconds so
the player can read their result. A cancelled attempt vanishes at once — there is
no result to show.

The daemon publishes an **anchor timestamp**, not an elapsed value, and the panel
advances the clock itself. Rewriting a state file four times a second purely to
move a timer would defeat the fingerprint that keeps repaints rare.

### Standings: your best, your rank, and the world's

A running clock says how long *this* try has taken. It does not say whether the
try is worth finishing. "Four seconds off your own best" does, and that is the
only piece of context on the panel that changes a decision **during** an attempt.

Two calls, folded into one standing per board by `mergeStandings`:

| Call | Answers |
|---|---|
| `API_GetGameLeaderboards?i=<game>` | who leads each board — same for everyone, one call for the whole game |
| `API_GetUserGameLeaderboards?i=<game>&u=<user>` | where *you* sit — only boards you have actually submitted to |

Spent **once per game, and again after a submission**. Standings move on other
players' schedules rather than yours, so polling them would be spending requests
to watch paint dry; a submission is the one moment your own rank can have moved,
and watching it move is half the reward.

The per-game fetch waits **10 s after the game loads** rather than riding the
load itself, which is a burst already (see *429 is a signal, not a blip*). A
failure is retried twice, after 30 s and 2 min — a 429 no sooner than the
five-minute throttle floor — and then the game goes without: the clocks run the
same, minus the record next to them. A result that lands after another game has
loaded is dropped rather than applied to it.

Three details that are easy to get wrong:

- **Always render `FormattedScore`.** RA formats per board — `TIME` counts
  frames, `MILLISECS` counts hundredths, `VALUE` is a plain number — and a second
  formatter that disagrees with the site in one corner is a bug waiting to be
  written. `formatValue` stays reserved for the clock we tick ourselves, which
  has no RA-formatted equivalent while it is still running.
- **`TopEntry.Score` is a string** on `API_GetGameLeaderboards` and a number on
  `API_GetLeaderboardEntries`. The Zod layer coerces; a cast would not have.
- **`RankAsc`** says which direction wins (`true` = lowest, i.e. every speedrun
  board). It decides both the sparkline's sense and whether the running clock may
  be compared against the personal best at all.

`bestMs` is the one figure derived rather than displayed: the panel needs the
personal best in the same unit as the clock it is ticking, so a live attempt can
turn green while it is still under it. On a board whose format this code does not
model, it stays null and the clock keeps its ordinary colour — no comparison
rather than a wrong one.
