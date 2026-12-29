/**
 * Temporary NPCs: people the user added to this chat only, who are not in the
 * world's manifest. They join the index so that memory accepts them, without
 * loosening the rule that ids nobody registered are rejected (`resolveActors`).
 * Pure (no SillyTavern imports) so it stays unit-testable.
 */

import { slugify } from './ids.js';
import { stripTags } from './turntag.js';

const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const nameKey = name => clean(name).toLowerCase();

/**
 * The text searched for the names of temporary NPCs in the cast (`inCast`): the
 * last `depth` messages of the prompt, as World Info scans them for keywords.
 * The Scene Tracker searches the same text for their profiles.
 * @param {{mes?: string}[]} messages
 * @param {number} depth
 * @returns {string}
 */
export function mentionText(messages, depth) {
    return depth > 0 ? messages.slice(-depth).map(m => stripTags(m?.mes)).join('\n') : '';
}

/**
 * Replace the temporary NPCs in the index with the given ones.
 *
 * The world's cast and the player keep every name they go by: a shared name
 * identifies nobody (`resolveNameToId`), so a second "Anna" would cost the first
 * one her memories. An NPC named like one of them is left out; an alias they
 * already use is dropped.
 *
 * A world without a cast of its own stays as it is: a filled index is what turns
 * on the turn-tag instruction.
 *
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index  Mutated in place.
 * @param {any} tempNpcs  `{ id?, name, aliases?, inCast? }[]` from the chat metadata.
 * @param {string[]} [personaNames]  The player's names.
 * @returns {string[]} names that were left out.
 */
export function mergeTempNpcs(index, tempNpcs, personaNames = []) {
    for (const [id, record] of [...index.byId]) {
        if (record.temporary) index.byId.delete(id);
    }
    if (!index.byId.size || !Array.isArray(tempNpcs)) return [];

    const taken = new Set([
        ...[...index.byId.values()].flatMap(r => [r.displayName, ...(r.aliases ?? [])]),
        ...personaNames,
    ].map(nameKey));
    const tempNames = new Set();
    const leftOut = [];
    for (const npc of tempNpcs) {
        const name = clean(npc?.name);
        if (!name) continue;
        const key = nameKey(name);
        const id = slugify(npc.id) || slugify(name);
        if (!id || index.byId.has(id) || taken.has(key) || tempNames.has(key)) {
            leftOut.push(name);
            continue;
        }
        tempNames.add(key);
        const aliases = (Array.isArray(npc.aliases) ? npc.aliases : []).map(clean).filter(a => a && !taken.has(nameKey(a)));
        index.byId.set(id, {
            id, displayName: name, aliases: [...new Set([name, ...aliases])],
            facets: {}, relationships: [], tags: [], world: '', temporary: true, inCast: npc.inCast === true,
        });
    }
    return leftOut;
}
