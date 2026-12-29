import { describe, test, expect } from '@jest/globals';
import { mentionText, mergeTempNpcs } from '../public/scripts/extensions/npc-memory/temp-npcs.js';
import { detectActorsInText, resolveActors, resolveNameToId } from '../public/scripts/extensions/npc-memory/turntag.js';

/** A manifest index with Anna Larsson ("Anna") and Mr. Black, plus the given temporary NPCs. */
function world(tempNpcs, personaNames) {
    const cast = [['anna_larsson', 'Anna Larsson', 'Anna'], ['mr_black', 'Mr. Black']];
    const index = { fromManifest: true, byId: new Map(cast.map(([id, displayName, ...aliases]) => [id, { id, displayName, aliases }])) };
    return { index, leftOut: mergeTempNpcs(index, tempNpcs, personaNames) };
}
const ids = index => [...index.byId.keys()];
const marta = { id: 'marta_kowalski', name: 'Marta Kowalski', aliases: ['Marta'] };

test('mentionText reads the last messages, without turn tags', () => {
    const messages = [{ mes: 'one' }, { mes: 'two <!--npcmem:{"v":1,"actors":["marta"]}-->' }, { mes: 'three' }];
    expect(mentionText(messages, 2)).toBe('two\nthree');
    expect(mentionText(messages, 0)).toBe('');
    expect(mentionText([{}], 5)).toBe('');
});

describe('mergeTempNpcs', () => {
    test('a temporary NPC can be credited by id, name and alias', () => {
        const { index, leftOut } = world([marta]);
        expect(leftOut).toEqual([]);
        expect(resolveActors(['marta_kowalski', 'Marta', 'Anna'], index)).toEqual({ ids: ['marta_kowalski', 'anna_larsson'], unknown: [] });
        expect(detectActorsInText('Marta taps the boiler.', index, null)).toEqual(['marta_kowalski']);
    });
    test('ids nobody registered are still rejected', () => {
        const { index } = world([marta]);
        expect(index.fromManifest).toBe(true);
        expect(resolveActors(['marta_kowalska', 'locksmith'], index)).toEqual({ ids: [], unknown: ['marta_kowalska', 'locksmith'] });
    });
    test('an alias the cast already uses is dropped, the rest stay', () => {
        const { index } = world([{ name: 'Anna Kowalski', aliases: ['anna', 'Inspector Kowalski'] }]);
        expect(resolveNameToId('Anna', index)).toBe('anna_larsson');
        expect(resolveNameToId('Anna Kowalski', index)).toBe('anna_kowalski');
        expect(resolveNameToId('Inspector Kowalski', index)).toBe('anna_kowalski');
        expect(detectActorsInText('Anna nods.', index, null)).toEqual(['anna_larsson']);
    });
    test('an NPC that takes a name or id of the cast or the player is left out', () => {
        for (const npc of [{ name: ' ANNA ' }, { id: 'other', name: 'Mr. Black' }, { id: 'mr_black', name: 'Blackie' }, { name: 'Tom' }]) {
            const { index, leftOut } = world([npc], ['Tom', undefined]);
            expect(ids(index)).toEqual(['anna_larsson', 'mr_black']);
            expect(leftOut).toHaveLength(1);
        }
    });
    test('of two temporary NPCs with one name, the first stays', () => {
        const { index, leftOut } = world([marta, { id: 'temp_2', name: 'marta kowalski' }]);
        expect(ids(index)).toEqual(['anna_larsson', 'mr_black', 'marta_kowalski']);
        expect(leftOut).toEqual(['marta kowalski']);
    });
    test('merging again follows additions and removals', () => {
        const { index } = world([marta]);
        mergeTempNpcs(index, [marta, { name: 'Old Pete' }]);
        expect(ids(index)).toEqual(['anna_larsson', 'mr_black', 'marta_kowalski', 'old_pete']);
        mergeTempNpcs(index, undefined);
        expect(ids(index)).toEqual(['anna_larsson', 'mr_black']);
    });
    test('a name without Latin letters works through its saved id', () => {
        const { index, leftOut } = world([{ id: 'temp_1', name: 'Марта' }, { name: '丽' }]);
        expect(resolveNameToId('Марта', index)).toBe('temp_1');
        expect(leftOut).toEqual(['丽']);
    });
    test('a world without a cast stays empty', () => {
        const index = { fromManifest: false, byId: new Map() };
        mergeTempNpcs(index, [marta]);
        expect(index.byId.size).toBe(0);
    });
    test('carries whether they are part of the cast', () => {
        const { index } = world([{ ...marta, inCast: true }, { name: 'Pete' }]);
        expect(['marta_kowalski', 'pete'].map(id => index.byId.get(id).inCast)).toEqual([true, false]);
    });
    test('unusable data is ignored', () => {
        expect(ids(world([null, 'Marta', {}, { name: '  ' }, { name: 'Old Pete', aliases: 'Pete' }]).index)).toEqual(['anna_larsson', 'mr_black', 'old_pete']);
        expect(ids(world('Marta').index)).toEqual(['anna_larsson', 'mr_black']);
    });
});
