import { describe, expect, test } from '@jest/globals';
import { hasKeyEvidence, isRuledOut, parseFilterReply, renderCandidates, shortlistCandidates, world_info_logic } from '../public/scripts/world-info-llm-filter.js';

const { NOT_ALL, NOT_ANY, AND_ALL } = world_info_logic;
const expand = key => key.replaceAll('{{user}}', 'Robin');
const parseRegex = key => {
    const match = key.match(/^\/(.+)\/([a-z]*)$/);
    return match ? new RegExp(match[1], match[2]) : null;
};

describe('parseFilterReply', () => {
    const indices = (text, count = 3) => parseFilterReply(text, count).indices;

    const readable = [
        ['[0, 2]', [0, 2]],
        ['[]', []],
        ['["1", 1, 2.5, 9]', [1]],
        ['{"indices": [1, 2]}', [1, 2]],
        ['1, 2', [1, 2]],
        ['Here you go: [1]', [1]],
        ['<think>[0] fits, so does [1]</think>[2]', [2]],
        ['<think>Checking relevance for stallion...\n[0]', [0]],
        ['Draft: [0, 1]\n\n[1]', [1]],
        ['First [0], then:\n**Final answer:** [1, 2]', [1, 2]],
        ['Checking [0]...\n{"indices": [0, 2]}', [0, 2]],
        ['Checking [0]...\n```json\n{\n  "indices": [0, 2]\n}\n```', [0, 2]],
        ['Note: [0] is relevant. Final answer: [0, 2]', [0, 2]],
    ];
    for (const [text, expected] of readable) {
        test(`reads ${JSON.stringify(text)}`, () => {
            expect(indices(text)).toEqual(expected);
        });
    }

    const unreadable = [
        ['no usable value', '["Anna"]'],
        ['only out-of-range numbers', '[99]'],
        ['values that merely convert to numbers', '[null, false, "", true]'],
        ['a cut-off list', '[0, 1, 2'],
        ['numbers in prose', 'None of the 1 entries match.'],
        ['a list of exclusions', 'Keep [0], do not include [1]'],
        ['an exclusion list on its own line', 'Include: [0]\nExclude: [1]'],
        ['a wrapped exclusion list', 'Keep [0].\n{"excluded": [1]}'],
        ['an answer that is called wrong', 'Try [0]. Not the answer: [1]'],
        ['an empty reply', ''],
        ['unfinished reasoning', '<think>Maybe [0, 1'],
    ];
    for (const [name, text] of unreadable) {
        test(`rejects ${name}`, () => {
            const result = parseFilterReply(text, 3);
            expect(result.indices).toBeNull();
            expect(result.error).toBeTruthy();
        });
    }
});

describe('parseFilterReply with a reply that counts through the list', () => {
    const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const parse = (indices, count) => parseFilterReply(JSON.stringify(indices), count);

    test('rejects a run over half the candidates', () => {
        const result = parse([0, 3, 5, 6, 7, ...range(10, 154)], 155);
        expect(result.indices).toBeNull();
        expect(result.error).toContain('counted');
    });

    test('accepts neighbouring entries, large scattered picks and short lists', () => {
        const profiles = range(40, 71);
        const scattered = range(0, 154).filter(i => i % 3);
        const everything = range(0, 23);
        expect(parse(profiles, 155).indices).toEqual(profiles);
        expect(parse(scattered, 155).indices).toEqual(scattered);
        expect(parse(everything, 24).indices).toEqual(everything);
    });
});

describe('shortlistCandidates', () => {
    const pick = (entries, text, cap) => shortlistCandidates(entries, () => text, cap, { expand, parseRegex }).map(e => e.comment);

    test('a primary key outranks any number of secondary keys', () => {
        const noise = { key: ['zzz'], keysecondary: ['kiss', 'moan', 'touch', 'skin'] };
        const entries = [{ comment: 'A', ...noise }, { comment: 'B', ...noise }, { comment: 'Anna', key: ['Anna'] }];
        expect(pick(entries, 'Anna: kiss, moan, touch, skin', 2)).toEqual(['A', 'Anna']);
    });

    test('an entry whose required secondary keys are missing comes after full matches', () => {
        const entries = [
            { comment: 'Any', key: ['anna'], keysecondary: ['gym'] }, { comment: 'All', key: ['anna'], keysecondary: ['diner', 'gym'], selectiveLogic: AND_ALL },
            { comment: 'Rent', key: ['rent'] }, { comment: 'Met', key: ['anna'], keysecondary: ['diner'] }, { comment: 'Only', key: ['zzz'], keysecondary: ['diner'] },
        ];
        expect(pick(entries, 'Anna is at the diner', 1)).toEqual(['Met']);
        expect(pick(entries, 'Anna is at the diner; parental advice', 2)).toEqual(['Rent', 'Met']);
        expect(pick(entries, 'Anna is at the diner', 3)).toEqual(['Any', 'All', 'Met']);
    });

    test('a whole word outranks a match inside a longer word', () => {
        const entries = [{ comment: 'Mom', key: ['mom'] }, { comment: 'Rent', key: ['rent'] }];
        expect(pick(entries, 'Wait a moment, the rent is due', 1)).toEqual(['Rent']);
    });

    test('inflections of one word count once', () => {
        const entries = [
            { comment: 'Kiss', key: ['x'], keysecondary: ['kiss', 'kissed', 'kissing'] },
            { comment: 'Two', key: ['x'], keysecondary: ['lake', 'boat'] },
        ];
        expect(pick(entries, 'kissed, kissing by the lake in a boat', 1)).toEqual(['Two']);
    });

    test('different words with the same beginning count separately', () => {
        const entries = [{ comment: 'One', key: ['lake'] }, { comment: 'Three', key: ['car', 'carpet', 'carnival'] }, { comment: 'Two', key: ['stop', 'stopped', 'boat'] }];
        expect(pick(entries, 'lake car carpet carnival stop stopped boat', 1)).toEqual(['Three']);
    });

    test('secondary keys that must be absent do not raise an entry', () => {
        for (const selectiveLogic of [NOT_ANY, NOT_ALL]) {
            const entries = [{ comment: 'Neutral', key: ['x'] }, { comment: 'Castle', key: ['castle'], keysecondary: ['ruined'], selectiveLogic }];
            expect(pick(entries, 'all ruined', 1)).toEqual(['Neutral']);
        }
    });

    test('macro keys, regex keys and curly apostrophes match', () => {
        const filler = { comment: 'Filler', key: ['nothing'] };
        for (const [key, text] of [['{{user}}', 'Robin waves'], ['/dragon\\w*/i', 'Dragons!'], ['mayor\'s wife', 'the mayor’s wife']]) {
            expect(pick([filler, { comment: 'Hit', key: [key] }], text, 1)).toEqual(['Hit']);
        }
    });

    test('keeps everything without a cap, and the original order with one', () => {
        const entries = [{ comment: 'A', key: ['a1'] }, { comment: 'B', key: ['b1'] }, { comment: 'C', key: ['c1'] }];
        expect(pick(entries, '', 0)).toEqual(['A', 'B', 'C']);
        expect(pick(entries, 'c1 b1', 2)).toEqual(['B', 'C']);
    });
});

describe('renderCandidates', () => {
    test('shows the condition of secondary keys, and none for a non-selective entry', () => {
        const base = { comment: 'E', key: ['{{user}}', ''], keysecondary: ['night'] };
        expect(renderCandidates([
            { ...base, selectiveLogic: NOT_ANY },
            { ...base, selectiveLogic: AND_ALL },
            { ...base, selective: false },
        ], { expand }).split('\n')).toEqual([
            '[0] E — keys: ["Robin"], secondary (must have NONE): ["night"]',
            '[1] E — keys: ["Robin"], secondary (needs ALL): ["night"]',
            '[2] E — keys: ["Robin"]',
        ]);
    });

    test('expands titles separately from keys', () => {
        const entry = { comment: 'Home of {{user}}', key: ['home'] };
        expect(renderCandidates([entry], { expandTitle: expand })).toBe('[0] Home of Robin — keys: ["home"]');
    });

    test('writes a long shared secondary list once', () => {
        const keysecondary = Array.from({ length: 20 }, (_, i) => `keyword${i}`);
        const text = renderCandidates([{ comment: 'A', key: ['a'], keysecondary }, { comment: 'B', key: ['b'], keysecondary }]);
        expect(text.match(/keyword19/g)).toHaveLength(1);
        expect(text).toContain('[1] B — keys: ["b"], secondary (needs ANY): S1');
    });
});

test('hasKeyEvidence needs the secondary keys that must be present, not those that must be absent', () => {
    const has = (entry, text) => hasKeyEvidence(entry, key => text.includes(key));
    const entry = { key: ['anna'], keysecondary: ['kiss', 'bed'] };
    expect(has(entry, 'anna')).toBe(false);
    expect(has(entry, 'anna kiss')).toBe(true);
    expect(has({ ...entry, selectiveLogic: AND_ALL }, 'anna kiss')).toBe(false);
    expect(has({ ...entry, selectiveLogic: NOT_ANY }, 'anna kiss')).toBe(true);
    expect(has({ ...entry, selective: false }, 'anna')).toBe(true);
    expect(has(entry, 'kiss')).toBe(false);
});

test('isRuledOut looks only at secondary keys that must be absent', () => {
    const out = (selectiveLogic, text, extra = {}) => isRuledOut({ key: ['castle'], keysecondary: ['ruined', 'burnt'], selectiveLogic, ...extra }, key => text.includes(key));
    expect(out(NOT_ANY, 'ruined')).toBe(true);
    expect(out(NOT_ANY, 'castle')).toBe(false);
    expect(out(NOT_ALL, 'ruined')).toBe(false);
    expect(out(NOT_ALL, 'ruined burnt')).toBe(true);
    expect(out(AND_ALL, 'ruined burnt')).toBe(false);
    expect(out(NOT_ANY, 'ruined', { selective: false })).toBe(false);
});
