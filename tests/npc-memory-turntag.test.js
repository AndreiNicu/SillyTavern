import { describe, test, expect } from '@jest/globals';
import { detectActorsInText, inferTag, resolveNameToId } from '../public/scripts/extensions/npc-memory/turntag.js';

/** Build the part of an NpcMemoryIndex these functions read. */
function cast(...npcs) {
    return { byId: new Map(npcs.map(([id, displayName, ...aliases]) => [id, { id, displayName, aliases }])) };
}

const wilsons = cast(
    ['jennifer_wilson', 'Jennifer Wilson', 'Jennifer', 'Jennifer Wilson', 'Wilson'],
    ['jerry_wilson', 'Jerry Wilson', 'Jerry', 'Jerry Wilson', 'Wilson', 'the CEO'],
    ['ashley_wilson', 'Ashley Wilson', 'Ashley', 'Ashley Wilson', 'Wilson'],
    ['mara_voss', 'Mara Voss', 'Mara', 'Voss', 'the CEO'],
);

describe('detectActorsInText', () => {
    test('a full name credits only its owner', () => {
        expect(detectActorsInText('Jerry Wilson nods.', wilsons, null)).toEqual(['jerry_wilson']);
        expect(detectActorsInText('JERRY WILSON\'s hand shakes.', wilsons, null)).toEqual(['jerry_wilson']);
    });
    test('a shared surname or title credits nobody', () => {
        expect(detectActorsInText('Wilson nods at the CEO.', wilsons, null)).toEqual([]);
    });
    test('unique aliases still match, in roster order', () => {
        expect(detectActorsInText('Voss glares at Jerry and Jennifer.', wilsons, null)).toEqual(['jennifer_wilson', 'jerry_wilson', 'mara_voss']);
        expect(detectActorsInText('Jerry Jerry', wilsons, null)).toEqual(['jerry_wilson']);
    });
    test('a shared alias is settled by who is in the scene', () => {
        const present = new Set(['jerry_wilson']);
        expect(detectActorsInText('Wilson nods.', wilsons, present)).toEqual(['jerry_wilson']);
        expect(detectActorsInText('Wilson nods.', wilsons, new Set(['jerry_wilson', 'ashley_wilson']))).toEqual([]);
    });
    test('an off-scene full name does not credit an in-scene relative', () => {
        const present = new Set(['jerry_wilson']);
        expect(detectActorsInText('A letter from Jennifer Wilson lies here.', wilsons, present)).toEqual([]);
        expect(detectActorsInText('Jennifer Wilson wrote to Jerry.', wilsons, present)).toEqual(['jerry_wilson']);
    });
    test('an empty roster means no restriction', () => {
        expect(detectActorsInText('Jerry nods.', wilsons, new Set())).toEqual(['jerry_wilson']);
    });
    test('{{user}} sharing a surname does not credit a relative', () => {
        const persona = ['Tom Wilson', 'Tom', 'Wilson', '{{user}}'];
        const present = new Set(['jerry_wilson']);
        expect(detectActorsInText('Tom Wilson sits.', wilsons, present, persona)).toEqual([]);
        expect(detectActorsInText('Wilson sits.', wilsons, present, persona)).toEqual([]);
        expect(detectActorsInText('Jerry sits by Tom.', wilsons, present, persona)).toEqual(['jerry_wilson']);
    });
    test('matches whole words only, in any script', () => {
        const index = cast(['ann', 'Ann'], ['анна', 'Анна'], ['mr_black', 'Mr. Black', 'Black']);
        expect(detectActorsInText('Annabel blackened it.', index, null)).toEqual([]);
        expect(detectActorsInText('Анна ждёт Mr. Black.', index, null)).toEqual(['анна', 'mr_black']);
    });
    test('a missing index yields nobody', () => {
        expect(detectActorsInText('Jerry', null, null)).toEqual([]);
    });
});

describe('resolveNameToId', () => {
    test('display names, unique aliases and unknown names', () => {
        expect(resolveNameToId('jerry wilson', wilsons)).toBe('jerry_wilson');
        expect(resolveNameToId(' Mara ', wilsons)).toBe('mara_voss');
        expect(resolveNameToId('Old Pete', wilsons)).toBe('old_pete');
        expect(resolveNameToId('', wilsons)).toBe('');
    });
    test('a shared alias resolves to nobody', () => {
        expect(resolveNameToId('Wilson', wilsons)).toBe('');
    });
    test('an exact display name outranks an earlier alias', () => {
        const index = cast(['anna_larsson', 'Anna Larsson', 'Anna'], ['anna', 'Anna']);
        expect(resolveNameToId('Anna', index)).toBe('anna');
        expect(detectActorsInText('Anna waves.', index, null)).toEqual(['anna']);
    });
});

describe('inferTag', () => {
    test('a narrator message credits the named NPC only', () => {
        const tag = inferTag({ name: 'Narrator', mes: 'Jerry Wilson looks at you.' }, wilsons, ['Tom'], null);
        expect(tag.actors).toEqual(['jerry_wilson']);
        expect(tag.withUser).toBe(true);
    });
    test('a known speaker is the actor whatever the text mentions', () => {
        expect(inferTag({ name: 'Mara Voss', mes: 'Jerry left.' }, wilsons, [], null).actors).toEqual(['mara_voss']);
    });
});
