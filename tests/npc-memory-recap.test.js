import { describe, test, expect } from '@jest/globals';
import { MAX_CHUNK_LEN, chunkLines, extendRecap } from '../public/scripts/extensions/npc-memory/recap.js';

const CONDENSE = 'Shorten it to about';
/** Answers part requests and condense requests; `prompts` collects what was asked. */
function model({ part = 'They talked.', merged = 'Long ago they met.' } = {}) {
    const prompts = [];
    const ask = async (prompt) => {
        prompts.push(prompt);
        return prompt.includes(CONDENSE) ? merged : part;
    };
    return { ask, prompts };
}
const days = n => Array.from({ length: n }, (_, i) => `Day ${i + 1}: ${'x'.repeat(480)}.`);

test('chunkLines keeps every line whole and in order', () => {
    expect(chunkLines(['aa', 'bb', 'cc'], 6)).toEqual(['aa\nbb', 'cc']);
    expect(chunkLines(['a'.repeat(9), 'b'], 6)).toEqual(['a'.repeat(9), 'b']);
    expect(chunkLines([])).toEqual([]);
});

describe('extendRecap', () => {
    test('adds a part and leaves the earlier ones as they are', async () => {
        const { ask, prompts } = model();
        expect(await extendRecap(ask, ['Day 1.', 'Day 2.'], ['Anna: Hi.'], 1000)).toEqual(['Day 1.', 'Day 2.', 'They talked.']);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain('Day 2.');
        expect(prompts[0]).not.toContain('Day 1.');
    });
    test('asks for a part that leaves room for others in a small budget', async () => {
        const { ask, prompts } = model();
        await extendRecap(ask, [], ['y'.repeat(30000)], 512);
        await extendRecap(ask, [], ['y'.repeat(30000)], 1536);
        expect(prompts.map(p => p.match(/at most (\d+) words/)[1])).toEqual(['114', '300']);
    });
    test('reads a long chat in several requests', async () => {
        const { ask, prompts } = model();
        const line = 'y'.repeat(MAX_CHUNK_LEN - 10);
        expect(await extendRecap(ask, [], [line, line], 1000)).toHaveLength(2);
        expect(prompts).toHaveLength(2);
    });
    test('fails as a whole on a failed or looping reply', async () => {
        for (const part of [null, '', 'He moved as though through water. '.repeat(4)]) {
            expect(await extendRecap(model({ part }).ask, ['Day 1.'], ['Anna: Hi.'], 1000)).toBeNull();
        }
    });
    test('drops the unfinished sentence of a cut-off part', async () => {
        expect(await extendRecap(model({ part: 'They talked. Then he' }).ask, [], ['Anna: Hi.'], 1000)).toEqual(['They talked.']);
    });
    test('condenses only the older parts once over budget', async () => {
        const parts = days(9);
        const merged = `${'z'.repeat(900)}.`;
        const result = await extendRecap(model({ merged }).ask, parts, ['Anna: Hi.'], 1000);
        expect(result[0]).toBe(merged);
        expect(result.slice(1)).toEqual([...parts.slice(-2), 'They talked.']);
    });
    test('keeps every part when the condensed text is doubtful', async () => {
        const parts = days(9);
        for (const merged of [null, 'Too short.', `${'z'.repeat(900)} and then`, 'w'.repeat(9000) + '.', 'He moved as though through water. '.repeat(40)]) {
            expect(await extendRecap(model({ merged }).ask, parts, ['Anna: Hi.'], 1000)).toEqual([...parts, 'They talked.']);
        }
    });
});

test('a short older part is asked to become shorter than it is', async () => {
    const { ask, prompts } = model({ merged: `${'z'.repeat(500)}.`, part: `${'y'.repeat(3500)}.` });
    const result = await extendRecap(ask, [`${'x'.repeat(1199)}.`], ['Anna: Hi.'], 1000);
    expect(prompts.at(-1)).toContain('about 120 words');
    expect(result[0]).toHaveLength(501);
});
