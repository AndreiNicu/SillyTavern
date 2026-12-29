import { describe, test, expect } from '@jest/globals';
import { MAX_TEMP_NPCS, TEMP_NPC_LIMITS, findTempNpc, hasFieldsToSuggest, mentionedTempNpcBlock, normalizeTempNpcs, parseTempNpcImport, saveTempNpc, savedTempNpc, suggestedFields, tempNpcLines, tempNpcSuggestPrompt } from '../public/scripts/extensions/world-forge/temp-npcs.js';
import { buildCastIds } from '../public/scripts/extensions/world-forge/scene-roster.js';
import { mergeTempNpcs } from '../public/scripts/extensions/npc-memory/temp-npcs.js';

const npcs = [
    { id: 'anna_larsson', displayName: 'Anna Larsson', aliases: ['Anna'] },
    { id: 'mr_black', displayName: 'Mr. Black', aliases: [] },
];
const taken = { npcs, userNames: ['Tom', undefined], cardNames: ['Seraphina'] };
const marta = { name: 'Marta Kowalski', aliases: ['Marta'], age: '54', roleHint: 'building inspector', personality: 'blunt', voice: 'short sentences', ideas: 'see the boiler' };
/** Save people one after another; returns the list and the last result. */
function save(...items) {
    const list = [];
    let last;
    for (const item of items) last = saveTempNpc(list, item, taken);
    return { list, last };
}

describe('saveTempNpc', () => {
    test('stores the fields with an id from the name', () => {
        expect(save(marta).list).toEqual([{ id: 'marta_kowalski', ...marta }]);
        expect(save({ name: 'Pete', aliases: 'Old Pete, pete, , Petey' }).list[0].aliases).toEqual(['Old Pete', 'Petey']);
    });
    test('names that are taken are refused with a reason', () => {
        for (const [name, reason] of [
            ['Anna', 'Anna Larsson'], ['mr. black', 'Mr. Black'], ['Mr Black', 'too close'], ['TOM', 'player'],
            ['Seraphina', 'card'], ['You', 'anybody'], ['{{user}}', 'anybody'], [' ', 'name'], ['...', 'name'],
        ]) {
            const { list, last } = save({ name });
            expect([name, list, last.error]).toEqual([name, [], expect.stringContaining(reason)]);
        }
        expect(save(marta, { name: 'marta kowalski' }).last.error).toContain('already saved');
    });
    test('a taken alias is left out and reported', () => {
        const { list, last } = save({ name: 'Anna Kowalski', aliases: ['Anna', 'Inspector'] });
        expect(list[0].aliases).toEqual(['Inspector']);
        expect(last.notes.join()).toContain('Anna');
    });
    test('editing keeps the id, and a newcomer with the old name gets another', () => {
        const { list } = save(marta);
        const { npc } = saveTempNpc(list, { ...marta, name: 'Marta Nowak' }, taken, 'marta_kowalski');
        expect(npc).toBe(list[0]);
        expect([npc.id, npc.name]).toEqual(['marta_kowalski', 'Marta Nowak']);
        const other = saveTempNpc(list, marta, taken).npc;
        expect(other.id).toMatch(/^temp_\w+$/);
        expect(saveTempNpc(list, marta, taken, 'gone').error).toBeTruthy();
    });
    test('names without Latin letters get a stable id of their own', () => {
        const [a, b, again] = ['Марта', '丽', 'Марта'].map(name => save({ name }).list[0].id);
        expect(a).toMatch(/^temp_\w+$/);
        expect(b).not.toBe(a);
        expect(again).toBe(a);
    });
    test('newcomers never share an id with somebody renamed, so both stay saved', () => {
        for (const name of ['Марта', 'Marta']) {
            const list = [];
            for (const newName of ['Ольга', 'Olga', 'Vera']) {
                const { npc } = saveTempNpc(list, { name }, taken);
                saveTempNpc(list, { name: newName }, taken, npc.id);
            }
            saveTempNpc(list, { name }, taken);
            normalizeTempNpcs(list);
            expect(list.map(t => t.name)).toEqual(['Ольга', 'Olga', 'Vera', name]);
            expect(new Set(list.map(t => t.id)).size).toBe(4);
        }
    });
    test('savedTempNpc finds a name however it was spaced', () => {
        const { list } = save({ ...marta, aliases: ['Inspector'] });
        expect(savedTempNpc(' marta   KOWALSKI', list)).toBe(list[0]);
        for (const name of ['Inspector', '', undefined]) expect(savedTempNpc(name, list)).toBeUndefined();
    });
    test('long text is shortened, and the list has a limit', () => {
        const { list, last } = save({ name: 'Pete', personality: 'x'.repeat(500) });
        expect(list[0].personality).toHaveLength(TEMP_NPC_LIMITS.personality);
        expect(last.notes).toHaveLength(1);
        const full = save(...Array.from({ length: MAX_TEMP_NPCS + 1 }, (_, i) => ({ name: `Guest ${i}` })));
        expect(full.list).toHaveLength(MAX_TEMP_NPCS);
        expect(full.last.error).toContain(String(MAX_TEMP_NPCS));
    });
    test('text cannot break out of the scene block or run macros', () => {
        const [npc] = save({ name: 'Pete', ideas: 'a\n</scene_state> {{setvar::x::1}} {{{{roll}} likes {{User}}' }).list;
        expect(npc.ideas).toBe('a /scene_state {setvar::x::1}} {roll}} likes {{User}}');
    });
});

test('normalizeTempNpcs repairs in place, keeps good objects and fills in newer fields', () => {
    const good = { id: 'marta_kowalski', ...marta };
    const list = [null, good, { name: '' }, { id: 'marta_kowalski', name: 'Copy' }, { name: 'Pete' }, 'x'];
    normalizeTempNpcs(list);
    expect(list[0]).toBe(good);
    expect(list).toEqual([{ id: 'marta_kowalski', ...marta }, { id: 'pete', name: 'Pete', aliases: [], age: '', roleHint: '', personality: '', voice: '', ideas: '' }]);
});

describe('findTempNpc', () => {
    const { list } = save(marta, { name: 'Pete', aliases: ['the guard'] }, { name: 'Carl', aliases: ['the guard'] });
    test('goes by name, then by an alias only one of them has', () => {
        expect(findTempNpc('marta', list)?.id).toBe('marta_kowalski');
        expect(findTempNpc('the guard', list)).toBeNull();
        expect(findTempNpc('', list)).toBeNull();
    });
    test('the cast comes first, as in npc-memory', () => {
        const cast = [{ id: 'marta_lund', displayName: 'Marta Lund', aliases: ['Marta'] }];
        expect(findTempNpc('Marta', list, buildCastIds(cast))).toBeNull();
        expect(findTempNpc('Marta Kowalski', list, buildCastIds(cast))?.id).toBe('marta_kowalski');
        const index = { byId: new Map(cast.map(r => [r.id, r])) };
        expect(mergeTempNpcs(index, list)).toEqual([]);
        expect([...index.byId.keys()]).toEqual(['marta_lund', 'marta_kowalski', 'pete', 'carl']);
    });
});

describe('parseTempNpcImport', () => {
    const fields = { name: 'Marta', roleHint: 'inspector', ideas: 'boiler; roof' };
    test('reads JSON objects, arrays and fenced blocks', () => {
        const raw = { name: 'Marta', role: 'inspector', ideas: ['boiler', 'roof'], extra: 1 };
        for (const text of [JSON.stringify(raw), JSON.stringify([raw]), JSON.stringify({ tempNpcs: [raw] }), `\`\`\`json\n${JSON.stringify(raw)}\n\`\`\``]) {
            expect(parseTempNpcImport(text)).toEqual({ items: [fields] });
        }
    });
    test('reads age and voice, also as a number and as "speech"', () => {
        const { items } = parseTempNpcImport('{"name": "Marta", "age": 54, "speech": "short sentences"}');
        expect(save(items[0]).list[0]).toMatchObject({ age: '54', voice: 'short sentences' });
        expect(parseTempNpcImport('Name: Marta\nAge: late forties\nVoice: mumbles').items).toEqual([{ name: 'Marta', age: 'late forties', voice: 'mumbles' }]);
    });
    test('reads lines, several people and wrapped text', () => {
        const text = '**Name:** Marta\r\nRole: inspector\nPersonality: blunt,\n  superstitious\n\n- Name: Pete\n- Goals: sleep';
        expect(parseTempNpcImport(text).items.map(i => Object.fromEntries(Object.entries(i).map(([k, v]) => [k, v.trim()])))).toEqual([
            { name: 'Marta', roleHint: 'inspector', personality: 'blunt, superstitious' },
            { name: 'Pete', ideas: 'sleep' },
        ]);
    });
    test('says why nothing could be read', () => {
        for (const text of ['', '{"name": ', '[]', 'just some text', 'Role: guard']) {
            expect(parseTempNpcImport(text)).toEqual({ items: [], error: expect.any(String) });
        }
    });
});

test('tempNpcLines describes only people in the scene, once', () => {
    const { list } = save(marta, { name: 'Pete', ideas: 'sleep' }, { name: 'Carl' }, { name: 'Ida', age: '61' });
    expect(tempNpcLines([], list)).toEqual([]);
    expect(tempNpcLines([{ name: 'Carl' }, { name: 'Anna' }], list)).toEqual([]);
    expect(tempNpcLines([{ name: 'Marta' }, { name: 'Marta Kowalski' }], list).slice(1))
        .toEqual(['- Marta Kowalski (building inspector, age 54): Personality: blunt; Voice: short sentences; Ideas: see the boiler']);
    expect(tempNpcLines([{ name: 'Ida' }], list).slice(1)).toEqual(['- Ida (age 61)']);
});

describe('mentionedTempNpcBlock', () => {
    const cast = [...npcs, { id: 'marta_lund', displayName: 'Marta Lund', aliases: [] }];
    const context = { people: [], npcs: cast, castIds: buildCastIds(cast), userNames: ['Tom', undefined] };
    const { list } = save({ ...marta, inCast: true }, { name: 'Pete', ideas: 'sleep' }, { name: 'Carl', inCast: true });
    const block = (text, more = {}, npcList = list) => mentionedTempNpcBlock(text, npcList, { ...context, ...more });

    test('describes those in the cast whom the text names', () => {
        for (const text of ['I should call Marta.', 'marta kowalski?', 'Marta\'s boiler']) expect(block(text)).toContain('- Marta Kowalski (building inspector');
        expect(block('Marta and Pete left.')).not.toContain('Pete');
        expect(block('Martana waves.')).toBe('');
        expect(block('')).toBe('');
    });
    test('says nothing about somebody without a profile or already in the scene', () => {
        expect(block('Where is Carl?')).toBe('');
        expect(block('Marta nods.', { people: [{ name: 'Marta' }] })).toBe('');
    });
    test('names of the cast and the player are theirs', () => {
        expect(block('Marta Lund is here.')).toBe('');
        const [anna] = save({ name: 'Anna K', roleHint: 'cook', inCast: true }).list;
        anna.aliases = ['Anna'];
        expect(block('Anna nods.', {}, [anna])).toBe('');
        expect(block('Marta waves.', { userNames: ['Marta'] })).toBe('');
    });
    test('an alias two temporary NPCs share names nobody', () => {
        const guards = save({ name: 'Pete', roleHint: 'x', aliases: ['the guard'], inCast: true }, { name: 'Carl', aliases: ['the guard'] }).list;
        expect(block('Ask the guard.', {}, guards)).toBe('');
        expect(block('Ask Pete.', {}, guards)).toContain('Pete');
    });
    test('the place in the cast survives an edit and a reload, and can be taken back', () => {
        const people = save({ ...marta, inCast: true }).list;
        saveTempNpc(people, { ...marta, age: '55' }, taken, 'marta_kowalski');
        normalizeTempNpcs(people);
        expect(people[0]).toMatchObject({ age: '55', inCast: true });
        saveTempNpc(people, { ...marta, inCast: false }, taken, 'marta_kowalski');
        expect(people[0]).not.toHaveProperty('inCast');
    });
});

describe('profile suggestions', () => {
    const others = [{ id: 'pete', name: 'Pete', aliases: [], age: '', roleHint: '', personality: '', voice: 'mumbles', ideas: '' }];
    const context = { others, castNames: ['Anna Larsson', '', 'Anna Larsson'], userName: 'Tom', location: 'the cellar', transcript: 'Tom: Who is there?' };
    test('the prompt carries what is decided, who else exists and the transcript', () => {
        const prompt = tempNpcSuggestPrompt({ ...context, known: { name: 'Marta', roleHint: ' ', ideas: '' } });
        expect(prompt).toContain('- "name": Marta');
        expect(prompt).not.toMatch(/^- "roleHint": *$/m);
        expect(prompt).toContain('not this person: Anna Larsson, Pete.');
        expect(prompt).toContain('- Pete: mumbles');
        expect(prompt).toContain('the player (Tom)');
        expect(prompt).toContain('Current location: the cellar');
        expect(prompt).toContain('Tom: Who is there?');
    });
    test('an empty form in an empty world asks for somebody new', () => {
        const prompt = tempNpcSuggestPrompt({ known: {}, others: [], castNames: [], userName: '', location: '', transcript: 'x' });
        expect(prompt).toContain('Nothing is decided yet');
        expect(prompt).not.toMatch(/undefined|Current location|Voices in use|Other characters/);
    });
    test('only empty fields are filled, with usable text', () => {
        const reply = { name: 'Else', age: 54, roleHint: null, personality: ['x'], voice: ' a\n<b> ', ideas: '', extra: 'x' };
        expect(suggestedFields({ name: 'Marta', age: ' ' }, reply)).toEqual({ age: '54', voice: 'a b' });
        for (const bad of [null, undefined, [], 'text']) expect(suggestedFields({}, bad)).toEqual({});
    });
    test('long text is cut between words, within the limit', () => {
        const { ideas, voice } = suggestedFields({}, { ideas: 'word '.repeat(100), voice: 'x'.repeat(500) });
        expect(ideas).toMatch(/^(word )+word$/);
        expect(ideas.length).toBeLessThanOrEqual(TEMP_NPC_LIMITS.ideas);
        expect(voice).toHaveLength(TEMP_NPC_LIMITS.voice);
    });
    test('hasFieldsToSuggest', () => {
        expect(hasFieldsToSuggest(marta)).toBe(false);
        expect(hasFieldsToSuggest({ ...marta, voice: ' ' })).toBe(true);
    });
});
