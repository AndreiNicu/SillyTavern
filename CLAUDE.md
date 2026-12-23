# Repository guidance

This is a fork of SillyTavern that ships two first-party extensions tightly
coupled to the [World-Forge](https://github.com/AndreiNicu/World-Forge)
world-building pipeline:

- `public/scripts/extensions/world-forge/` — Scene Tracker (incl. Dice Oracle), Key Moments, Style Override
- `public/scripts/extensions/npc-memory/` — NPC-aware memory & compression

These extensions are **consumers** of World-Forge's output; World-Forge is the
**producer**. They evolve together under a shared, versioned contract.

## Always consider the other side of the contract

Before changing anything at the integration surface — the export shape,
`[[NPC_MANIFEST]]` fields, the `npcmem` turn tag, the Director-card tag, NPC
ids/aliases, the scene roster, the `</style_contract>` marker, or the
`[[DICE_TABLES]]` payload — **read the shared contracts first** (mirrored
read-only at the repo root):

- `contracts/MEMORY_CONTRACT.md` — the npc-memory data channel (manifest, facets, ids, turn tag, scenes, prose fallback).
- `contracts/WORLD_FORGE_SYNC.md` — the runtime seams (Director tag, alias coverage, `</style_contract>` marker) + producer conformance checklist.
- `contracts/DICE_ORACLE.md` — the dice oracle channel (`[[DICE_TABLES]]` carrier, roll-table payload, authoritative-facts injection).
- `contracts/BODY_CYCLES.md` — the `[[BODY_CYCLES]]` recurring-body-state seed (per-character phases, derived from the Scene Tracker day counter). **v1 live on both sides, v2 draft**: for schema 1 the consumer side here reads, seeds, derives and injects it, joining each cycle's slug id to the roster through `[[NPC_MANIFEST]]`; World-Forge emits the carrier (Compiler Step 7.10) for the characters the user opts in, one cycle per character, none for `{{user}}`, none concealed. Schema 2 (world clocks, follower cycles, phase tags, lead-ins, time-of-day windows, concealed cycles, etc.) is a strict-superset draft built on neither side; producers keep emitting `schema: 1` until the consumer implements it. Read it before adding Scene Tracker supplementary state.
- `contracts/RPG_STATS.md` — the `[[RPG_STATS]]` character-state channel (stat system, item catalog, starting sheets, bestiary, keyed by npc-memory slug ids). **Draft, schema 0 — neither side built**: nothing here reads it and World-Forge must not emit it yet. Read it before starting any RPG layer work.
- `contracts/OUTCOME_AUTHORITY.md` — who decides outcomes once state is tracked: what `{{user}}`'s message can and cannot change (pinned rolls on swipe, corrections limited to parse errors, `downed` recovery, pre-generation legality check). **Draft, version 0 — exploration only**: no carrier, nothing emits or enforces it. Read it alongside `RPG_STATS.md` before any RPG layer or roll-handling work.
- `contracts/RESOLUTION.md` — how attempts become outcomes (core roll and outcome bands, odds math, modifier stack, time/turn order, combat, dice grammar, attempt parsing). **Placeholder, version 0, with §2 (attempt interpretation), §3 (combat), §4 (the core roll) and §5 (time) in Draft**: nothing reads it yet. Unlike the others, this fork's side owns writing it, since it describes runtime internals; World-Forge only supplies the data. The canonical copy still lives in World-Forge, so author it there and re-sync, never in the mirror.

If those expectations change, it is a **contract change**:

1. Edit the **canonical** copy in the **World-Forge** repo (`contracts/` there) — never the mirror here.
2. Re-sync the mirror: `scripts/sync-contracts.sh` (`--check` is what CI runs).
3. Bump the contract `schema`/version and keep a graceful fallback so worlds/exports that haven't adopted the change still work.

The `contracts/` mirror is read-only; the `contracts-drift` CI check fails if it
is hand-edited instead of synced from canonical. See the `CLAUDE.md` in each
extension directory for consumer-specific detail.
