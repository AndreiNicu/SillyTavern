import { describe, test, expect } from '@jest/globals';
import { cutToSentence, isEmptyReply, parseFacts } from '../public/scripts/extensions/npc-memory/facts.js';

const EMPTY = [
    '', '  \n ', 'NONE', 'none.', '(none)', '"NONE"', '{}', '[]', '{ }', '[\n]', 'null', 'undefined', 'N/A', 'n/a.', 'nothing',
    '---', '...', '```json\n{}\n```', '```\nNONE\n```', '{"facts": []}', '{"facts": ["NONE"], "count": 0}', '[""]',
    'NONE\n---\n- Billy watched the house for a week.', '- none.\n\nThere is nothing new here.', '```\nN/A\nBilly waited.\n```',
];

describe('isEmptyReply', () => {
    test('empty replies', () => {
        for (const text of EMPTY) expect([text, isEmptyReply(text)]).toEqual([text, true]);
    });
    test('null and undefined values are empty', () => {
        expect(isEmptyReply(null)).toBe(true);
        expect(isEmptyReply(undefined)).toBe(true);
    });
    test('replies with content', () => {
        const replies = [
            'Anna promised to wait.', 'None of them knew Anna lied.', 'Nothing was said, but Anna noticed.', 'Анна обещала ждать.', '安娜答应等他。',
            '{"facts": ["Anna promised to wait."]}', '[Anna promised to wait.]',
        ];
        for (const text of replies) expect([text, isEmptyReply(text)]).toEqual([text, false]);
    });
});

describe('parseFacts', () => {
    test('empty replies yield no facts', () => {
        for (const text of EMPTY) expect([text, parseFacts(text)]).toEqual([text, []]);
    });
    test('strips bullets and numbering', () => {
        expect(parseFacts('- Anna promised to wait.\n2. Anna told him her real name.\n• Anna kept the key.'))
            .toEqual(['Anna promised to wait.', 'Anna told him her real name.', 'Anna kept the key.']);
    });
    test('drops only the empty lines of a mixed reply', () => {
        expect(parseFacts('```\n{}\n- Anna promised to wait.\n---\n- none\n[]\n```')).toEqual(['Anna promised to wait.']);
    });
    test('keeps facts that begin with a "nothing" word', () => {
        expect(parseFacts('None of them knew Anna lied.')).toEqual(['None of them knew Anna lied.']);
    });
    test('a loop over several lines keeps what came before it, once', () => {
        const key = 'Anna kept the key.';
        expect(parseFacts(`Tom lied to her.\n${`${key}\n`.repeat(9)}Anna kept th`)).toEqual(['Tom lied to her.', key]);
        expect(parseFacts(`${`${key}\nTom lied to her.\n`.repeat(4)}Anna left to`)).toEqual([key, 'Tom lied to her.']);
    });
    test('repeated lines and a cut-off copy are dropped', () => {
        expect(parseFacts('Anna kept the key.\n- anna kept the key\nTom lied to her.')).toEqual(['Anna kept the key.', 'Tom lied to her.']);
        expect(parseFacts('Anna kept the key.\nTom lied to her.\nAnna kept th')).toEqual(['Anna kept the key.', 'Tom lied to her.']);
    });
    test('drops runaway lines and keeps the rest', () => {
        const loop = 'He moved as though through water. ';
        expect(parseFacts(`- Anna kept the key.\n- ${loop.repeat(4)}\n- ${'word '.repeat(150)}`)).toEqual(['Anna kept the key.']);
        expect(parseFacts('he moved through the water '.repeat(5))).toEqual([]);
        expect(parseFacts('Anna said no. No. No. No.')).toHaveLength(1);
        expect(parseFacts('Anna told Tom about the house, Rachel about the house and Zoe about the house.')).toHaveLength(1);
    });
});

test('a last line cut off mid-sentence is dropped, unless no line ends in a full stop', () => {
    expect(parseFacts('Anna promised to wait.\nShe hid the key under the')).toEqual(['Anna promised to wait.']);
    expect(parseFacts('Anna promised to wait\nShe hid the key')).toEqual(['Anna promised to wait', 'She hid the key']);
    expect(parseFacts('Anna promised to wait')).toEqual(['Anna promised to wait']);
});

test('cutToSentence drops only an unfinished ending', () => {
    for (const [text, expected] of [
        ['He left. She stayed.', 'He left. She stayed.'],
        ['He left. She stayed at the', 'He left.'],
        ['He said "Go." Then she', 'He said "Go."'],
        ['It cost 3.50 and', 'It cost 3.50 and'],
        ['Anna left. Mr. Black went to the', 'Anna left.'],
        ['安娜走了。汤姆留在', '安娜走了。'],
        ['', ''],
    ]) expect(cutToSentence(text)).toBe(expected);
});

test('parseFacts keeps the facts around a loop', () => {
    expect(parseFacts('Anna kept the key.\nTom lied.\nAnna kept the key.\nBram left town.\nHe smiled.\nHe smiled.\nHe smiled.'))
        .toEqual(['Anna kept the key.', 'Tom lied.', 'Bram left town.', 'He smiled.']);
    expect(parseFacts('Anna kept the key.\nHe smiled.\nHe smiled.\nHe smiled.\nBram left town.'))
        .toEqual(['Anna kept the key.', 'He smiled.', 'Bram left town.']);
});

test('a finished last line that starts like an earlier one is kept', () => {
    expect(parseFacts('Tom likes Catherine.\nTom likes Cat.')).toEqual(['Tom likes Catherine.', 'Tom likes Cat.']);
    expect(parseFacts('Tom likes Catherine\nTom likes Cath')).toEqual(['Tom likes Catherine']);
});
