# Test fixtures

These are **synthetic**, and deliberately so.

The obvious fixture for this project would be a real RetroAchievements set: the
actual `MemAddr` logic and rich-presence script of a real game, captured from a
real session. That is what the parser and evaluator consume in production, and
pinning tests against it would be the most faithful thing to do.

It is also not ours to publish. RA's public web API returns an **MD5 of**
`MemAddr` and `RichPresencePatch` rather than their contents — a deliberate
anti-cheat measure. The real logic is only available through the Connect API,
the emulator-integration endpoint. Committing it to a repository that may be
public would redistribute exactly what RA chose to withhold, along with
community-authored achievement titles and descriptions.

So the fixtures here describe an invented game, "Vault Quest", with invented
addresses and invented text. What they preserve is the part that matters for
correctness: **every construct real sets actually use**.

| Fixture | What it pins |
| --- | --- |
| `synthetic-richpresence.txt` | conditional display lines with `OrNext`, a 16-bit spaced read (`0x 0102`), lookup tables with a `*` fallback, `@Macro` rendering, `*0.125` scaling, the `A:x/x` "1 if non-zero" idiom, `0xK` bitcount |
| `synthetic-achievements.json` | a `MeasuredIf` gate, an `AddSource` chain of bit reads, a measurement gated to the wrong area, **a gated measurement still at zero**, a hit target that must be **refused**, an alt group whose separator collides with the `0xS` prefix, RA's injected high-id entry, and an achievement reading an address outside the snapshot |
| `synthetic-memory.json` | the RAM those two are evaluated against, plus the expected rich-presence string |

`synthetic-memory.json` covers `0x0000-0x03ff` only, while one achievement points
at `0x9000`. That gap is intentional: it exercises the partial-read path, where a
span RetroArch will not answer drops one tracker instead of blanking the panel.

## Validating against reality

Synthetic fixtures prove the evaluator is self-consistent. They cannot prove it
agrees with rcheevos. That check exists as a script you run against **your own**
account and **your own** running game, so no one else's data is involved:

```bash
pnpm verify:live
```

It fetches the patch data for the game you are playing, reads emulated RAM,
evaluates the rich-presence script locally, and compares the result against the
string the RetroAchievements servers report for your session. A byte-for-byte
match means the address space, the parser and the evaluator all agree with the
real thing. See `scripts/verify-live.ts`.
