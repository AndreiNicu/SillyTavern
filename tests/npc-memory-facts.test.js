import { describe, test, expect } from '@jest/globals';
import { isEmptyReply, parseFacts } from '../public/scripts/extensions/npc-memory/facts.js';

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
    test('drops runaway lines and keeps the rest', () => {
        const loop = 'He moved as though through water. ';
        expect(parseFacts(`- Anna kept the key.\n- ${loop.repeat(4)}\n- ${'word '.repeat(150)}`)).toEqual(['Anna kept the key.']);
        expect(parseFacts('he moved through the water '.repeat(5))).toEqual([]);
        expect(parseFacts('Anna said no. No. No. No.')).toHaveLength(1);
        expect(parseFacts('Anna told Tom about the house, Rachel about the house and Zoe about the house.')).toHaveLength(1);
    });
});
