import { describe, test, expect, jest, beforeEach } from '@jest/globals';

const metadata = {};
/** What opening another chat does to the store: the old records are gone. */
const openEmptyChat = () => { delete metadata.npcMemory; };
jest.unstable_mockModule('../public/script.js', () => ({ chat_metadata: metadata, saveMetadata: jest.fn() }));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({ saveMetadataDebounced: jest.fn() }));
const sendRequest = jest.fn(async () => ({ content: 'Anna waited.' }));
jest.unstable_mockModule('../public/scripts/extensions/shared.js', () => ({ ConnectionManagerRequestService: { sendRequest } }));

const store = await import('../public/scripts/extensions/npc-memory/store.js');
const { requestLLM, runBatchSummary } = await import('../public/scripts/extensions/npc-memory/summarize.js');

const RECAP = 'maintain Anna\'s memory log';
const EXTRACT = 'extract any LASTING';
const MERGE = 'Rewrite them as at most';
let prompts;

/** A context whose replies are chosen by request kind; an Error reply is thrown. */
function context({ recap = 'Anna waited.', extract = 'NONE', merge = 'NONE' } = {}) {
    return {
        generateRaw: async ({ prompt }) => {
            prompts.push(prompt);
            const reply = prompt.includes(RECAP) ? recap : prompt.includes(EXTRACT) ? extract : merge;
            const value = typeof reply === 'function' ? await reply() : reply;
            if (value instanceof Error) throw value;
            return value;
        },
    };
}
const run = (replies, settings = {}) => runBatchSummary(context(replies), settings, 'Tom');
const count = kind => prompts.filter(p => p.includes(kind)).length;
const capture = (text = 'Anna waits.') => store.recordEvent('anna', { withUser: true, text }, { displayName: 'Anna' });
const down = new Error('offline');

beforeEach(() => {
    openEmptyChat();
    prompts = [];
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});

test('a summary profile is asked with the chosen reasoning effort', async () => {
    for (const summaryReasoning of ['off', '', undefined]) {
        await expect(requestLLM({}, { summaryProfile: 'side', summaryReasoning }, 'hi', 100, 'Anna')).resolves.toBe('Anna waited.');
        expect(sendRequest).toHaveBeenLastCalledWith('side', 'hi', 100, { reasoningEffort: summaryReasoning });
    }
});

describe('retrying', () => {
    test('a successful pass finishes the events', async () => {
        const rec = capture();
        await run({ extract: 'Anna promised to wait.' });
        expect(rec.slots.lastWithUser).toMatchObject({ kind: 'llm', summary: 'Anna waited.' });
        expect(rec.longTerm.map(e => e.text)).toEqual(['Anna promised to wait.']);
        expect(rec.events[0].summarized).toBe(true);
        expect(Object.keys(rec.events[0])).not.toContain('recapped');
        await run();
        expect(prompts).toHaveLength(2);
    });
    test('a failed or empty recap is retried without extracting again', async () => {
        for (const recap of ['{}', '', down]) {
            openEmptyChat();
            prompts = [];
            const rec = capture();
            await run({ recap, extract: 'Anna promised to wait.' });
            expect([recap, rec.events[0].summarized, rec.slots.lastWithUser.kind]).toEqual([recap, false, 'snippet']);
            await run();
            expect([recap, rec.events[0].summarized, rec.slots.lastWithUser.kind]).toEqual([recap, true, 'llm']);
            expect(count(EXTRACT)).toBe(1);
            expect(rec.longTerm).toHaveLength(1);
        }
    });
    test('a failed extraction is retried without a second recap', async () => {
        const rec = capture();
        await run({ extract: down });
        expect(rec.events[0].summarized).toBe(false);
        await run({ extract: 'Anna promised to wait.' });
        expect(count(RECAP)).toBe(1);
        expect(rec.longTerm).toHaveLength(1);
        expect(rec.events[0].summarized).toBe(true);
    });
    test('a reply that is only a loop is retried, not stored', async () => {
        const loop = 'He moved as though through water. '.repeat(4);
        const rec = capture();
        await run({ recap: loop, extract: loop });
        expect(rec.events[0].summarized).toBe(false);
        expect(rec.longTerm).toHaveLength(0);
        await run({ extract: 'Anna promised to wait.' });
        expect(rec.slots.lastWithUser?.summary ?? rec.slots.lastAlone?.summary).toBe('Anna waited.');
        expect(rec.longTerm).toHaveLength(1);
        expect(rec.events[0].summarized).toBe(true);
    });
    test('events are given up on after three failed passes', async () => {
        const rec = capture();
        for (let i = 0; i < 5; i++) await run({ recap: down, extract: down });
        expect(count(RECAP)).toBe(3);
        expect(rec.events[0].summarized).toBe(true);
    });
    test('long-term memory switched off leaves nothing pending', async () => {
        const rec = capture();
        await run({}, { longTermMemory: false });
        expect(count(EXTRACT)).toBe(0);
        expect(rec.events[0].summarized).toBe(true);
    });
});

describe('changes while a request runs', () => {
    test('an event captured meanwhile stays pending', async () => {
        const rec = capture();
        await run({ extract: () => { capture('Anna leaves.'); return 'NONE'; } });
        expect(rec.events.map(e => e.summarized)).toEqual([true, false]);
    });
    test('switching chats keeps memories out of the new chat', async () => {
        const rec = capture();
        await run({ extract: () => { openEmptyChat(); return 'Anna promised to wait.'; } });
        expect(store.allRecords()).toEqual({});
        expect(rec.longTerm).toEqual([]);
    });
});

describe('long-term limits', () => {
    const fill = n => store.addLongTerm('anna', Array.from({ length: n }, (_, i) => `Fact ${i}.`), { displayName: 'Anna' });
    const lines = n => Array.from({ length: n }, (_, i) => `Merged ${i}.`).join('\n');
    const texts = rec => rec.longTerm.map(e => e.text);

    test('the number of facts asked for grows with the batch', async () => {
        capture();
        await run();
        expect(prompts.at(-1)).toContain('at most 3 lines');
        for (let i = 0; i < 40; i++) capture(`Event ${i}.`);
        await run();
        expect(prompts.at(-1)).toContain('at most 10 lines');
    });
    test('a list far longer than asked for is retried, not stored', async () => {
        const list = n => Array.from({ length: n }, (_, i) => `The kitchen had appliance ${i}.`).join('\n');
        const rec = capture();
        await run({ extract: list(10) });
        expect([rec.longTerm.length, rec.events[0].summarized]).toEqual([0, false]);
        await run({ extract: list(9) });
        expect([rec.longTerm.length, rec.events[0].summarized]).toEqual([9, true]);
    });
    test('a filling list has its older part merged and its newest kept', async () => {
        const rec = capture();
        fill(26);
        await run({ extract: 'New fact.', merge: lines(8) });
        expect(texts(rec)).toEqual([...lines(8).split('\n'), ...Array.from({ length: 10 }, (_, i) => `Fact ${i + 16}.`), 'New fact.']);
        expect(rec.longTerm[0].source).toBe('merged');
    });
    test('no merge while there is room or nothing new', async () => {
        const rec = capture();
        fill(26);
        await run({ extract: 'NONE' });
        expect(count(MERGE)).toBe(0);
        expect(rec.longTerm).toHaveLength(26);
    });
    test('an unusable merge reply changes nothing', async () => {
        for (const merge of ['NONE', down, lines(2), lines(16), `${lines(7)}\nMerged 0.`]) {
            openEmptyChat();
            const rec = capture();
            fill(26);
            await run({ extract: 'New fact.', merge });
            expect([merge, rec.longTerm.length, texts(rec)[0]]).toEqual([merge, 27, 'Fact 0.']);
            expect(rec.events[0].summarized).toBe(true);
        }
    });
    test('a memory deleted during the merge does not come back', async () => {
        const rec = capture();
        fill(26);
        await run({ extract: 'New fact.', merge: () => { store.removeLongTerm('anna', rec.longTerm[3].ts, 'Fact 3.'); return lines(8); } });
        expect(texts(rec)).not.toContain('Fact 3.');
        expect(rec.longTerm).toHaveLength(26);
    });
});
