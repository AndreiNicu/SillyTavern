# Working in the `world-forge` extension

This extension (Scene Tracker, Key Moments, Style Override) is a **consumer** in a
shared, versioned contract with the
[World-Forge](https://github.com/AndreiNicu/World-Forge) pipeline — the
**producer** that generates the lorebooks/cards/preset it works alongside. It
depends on producer-side conventions: the Director-card tag (read via
`isDirectorCharacter`), narration-surface NPC names matching manifest aliases,
and the verbatim `</style_contract>` marker it splices `<style_override>` after.

## Before you change what this extension expects from World-Forge

If you are about to change **how this extension consumes producer data or
markers** — e.g. the `</style_contract>` splice, the `style_override` directives
schema, Director/NPC-host detection, or how the Scene Tracker reconciles names to
NPC ids — **read the shared contracts first** (mirrored read-only at the repo
root):

- `contracts/WORLD_FORGE_SYNC.md` — the runtime seams: Director-card tag (§2), alias coverage (§3), the `</style_contract>` marker (§4), `style_override` runtime.
- `contracts/MEMORY_CONTRACT.md` — the npc-memory data channel the Scene Tracker's roster feeds into (scene gating maps present names → stable ids).
  Implemented in `scene-roster.js` (pure, unit-tested): each scan stores known people under their manifest `displayName`, takes the player from the active persona and `personas.user`, and uses the side LLM's guessed role only where the manifest and the character cards say nothing.
- `contracts/DICE_ORACLE.md` — the Scene Tracker's Dice tab: the `[[DICE_TABLES]]` carrier entry, the roll-table payload schema, and the `<dice_oracle>` injection lifecycle.
- `contracts/BODY_CYCLES.md` — the `[[BODY_CYCLES]]` seed for recurring body states as Scene Tracker *supplementary* state: per-character phases derived from the day counter, the way the weekday and anchored month already are. Implemented here (`readWorldBodyCycles` / `maybeSeedBodyCyclesFromWorld` / `cycleDayForDay`) against **schema 1**, which World-Forge now emits (Compiler Step 7.10). Cycles attach to scene characters **by npc id only**: `findCycleForPerson` resolves a roster name to an id through the cached `[[NPC_MANIFEST]]` cast (`refreshWorldCast` → `npcIdForName`: display name or alias, else the name's slug, the same rule as npc-memory's `resolveNameToId`) and compares it with the cycle's `id`. No fuzzy name matching, so a name the manifest doesn't list gets no cycle. The phase shows as a status row on the person card (beside Health / Mood) and is sent to the model under `Character status` only for present, non-user characters. Schema 2 is a draft and not implemented: a schema-2 payload is read for its schema-1 fields only, and `concealed` would be ignored (contract §5.2). A sample carrier is in `samples/body-cycles.sample.json`. Read it before touching `SceneData.cycles`, the derivation, or the scan prompt — the cycle is deliberately derived and must never be added to `SCENE_EXTRACT_PROMPT`.

## Temporary NPCs (consumer-only, no contract)

`SceneData.tempNpcs` holds supporting characters the user added to one chat (`temp-npcs.js`, pure, unit-tested). World-Forge never emits them. They stay out of `worldCast`, so they leave with a location change and never get a body cycle. npc-memory reads the same list (`npc-memory/temp-npcs.js`): **the cast's and the player's names always win on both sides**, so change those rules together. An entry's `id` is kept when it is renamed, because memories are stored under it. In a group, only whoever voices the NPCs gets the profiles.

`inCast` (the star, or `/temp-npc cast=true`) makes one part of the cast until it is switched off: when a recent message names them and they are not in the scene, their profile goes out in `<mentioned_characters>` (key `world_forge_scene_mentioned`) and npc-memory adds their memories. Both sides search the same text, `mentionText`: the prompt's last messages, as many as World Info's scan depth, taken from each extension's `generate_interceptor`. The block sits where the scene block does and goes off with it, but ignores its interval. They still stay out of `worldCast`.

"Suggest profile" (`onTempNpcSuggest`, prompt in `tempNpcSuggestPrompt`) has the side LLM fill the add/edit form from the recent messages. It never saves, and it replaces only empty fields and its own unchanged suggestions. `age` and `voice` mirror what World-Forge requires of every roster NPC (Architect §7.E); entries saved before those fields existed have them empty.

## Reference photos for image generation (consumer-only, no contract)

`npcPictures` holds one path or an array of up to four, the main one first. `onReferencesRequested` answers the image extension's `SD_REFERENCES_REQUESTED` event with the photos, clothing, location and time of the people a picture is about; choosing among them, sharing out the model's limit and the prompt text are in `stable-diffusion/references.js` (pure, unit-tested). Only NanoGPT sends them so far (`src/nanogpt-images.js`).

## If those expectations actually change, it's a contract change

1. Edit the **canonical** copy in the **World-Forge** repo (`contracts/` there) — never the mirror here.
2. Re-sync the mirror in this fork: `scripts/sync-contracts.sh`.
3. Bump the contract version, and keep graceful degradation so worlds that haven't adopted the change still work (e.g. no Director tag ⇒ no host framing, not an error).
4. The producer side (World-Forge agents + `tools/validate_export.py`) is updated separately to emit/enforce the new requirement.

The `contracts/` mirror is **read-only**: a CI drift check (`contracts-drift`)
fails the build if it is hand-edited instead of synced from canonical.
