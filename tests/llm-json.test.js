import { describe, test, expect } from '@jest/globals';
import { parseLlmJson, stripReasoningBlocks, describeUnreadableReply } from '../public/scripts/llm-json.js';

const SCENE = '{"location": "the tavern", "time": "night", "present": [{"name": "Lyra", "role": "npc", "mood": "calm"}, {"name": "Bram", "role": "npc"}], "left": []}';

describe('stripReasoningBlocks', () => {
    test('removes closed think blocks', () => {
        expect(stripReasoningBlocks('<think>hmm [1]</think>\n[2]')).toBe('[2]');
    });
    test('drops everything before a stray closing tag (template-opened block)', () => {
        expect(stripReasoningBlocks('let me think {x}\n</think>\n[3]')).toBe('[3]');
    });
    test('drops an unclosed block (cut off mid-reasoning)', () => {
        expect(stripReasoningBlocks('[1]\n<think>I should also consider [4')).toBe('[1]');
    });
    test('leaves plain text alone', () => {
        expect(stripReasoningBlocks('  [0, 2] ')).toBe('[0, 2]');
    });
});

describe('parseLlmJson — object', () => {
    test('plain JSON', () => {
        expect(parseLlmJson(SCENE, 'object')).toEqual({ value: JSON.parse(SCENE), repaired: false });
    });
    test('fenced, with prose around it', () => {
        const r = parseLlmJson(`Here is the scene:\n\`\`\`json\n${SCENE}\n\`\`\`\nLet me know if you need more {details}.`, 'object');
        expect(r?.value.location).toBe('the tavern');
        expect(r?.repaired).toBe(false);
    });
    test('trailing commas and curly quotes', () => {
        const r = parseLlmJson('{“location”: "the tavern", "present": [{"name": "Lyra",},],}', 'object');
        expect(r?.value).toEqual({ location: 'the tavern', present: [{ name: 'Lyra' }] });
        expect(r?.repaired).toBe('syntax');
    });
    test('a key without a value reads as null', () => {
        const r = parseLlmJson('{"location": "the tavern", "dayAdvance": 1, "present": [{"name": "Lyra", "mood": "wry :]"}], "left":}', 'object');
        expect(r).toEqual({ value: { location: 'the tavern', dayAdvance: 1, present: [{ name: 'Lyra', mood: 'wry :]' }], left: null }, repaired: 'syntax' });
        expect(parseLlmJson('{"time": , "present": [{"name": "Lyra", "mood": }], "left":\n}', 'object')?.value)
            .toEqual({ time: null, present: [{ name: 'Lyra', mood: null }], left: null });
    });
    test('cut off mid-answer keeps the complete part', () => {
        const cut = '{"location": "the tavern", "time": "night", "present": [{"name": "Lyra", "role": "npc", "mood": "calm"}, {"name": "Br';
        const r = parseLlmJson(cut, 'object');
        expect(r?.repaired).toBe('truncated');
        expect(r?.value.location).toBe('the tavern');
        expect(r?.value.present).toEqual([{ name: 'Lyra', role: 'npc', mood: 'calm' }]);
    });
    test('braces inside strings do not confuse the scan', () => {
        const r = parseLlmJson('{"location": "a room with a {weird} sign and ] bracket", "present": []}', 'object');
        expect(r?.value.location).toBe('a room with a {weird} sign and ] bracket');
    });
    test('answer after reasoning that contains a draft object', () => {
        const r = parseLlmJson(`<think>draft: {"location": "wrong"}</think>${SCENE}`, 'object');
        expect(r?.value.location).toBe('the tavern');
    });
    test('model opened <think> and answered without closing it', () => {
        const r = parseLlmJson(`<think>The scene is the tavern.\n${SCENE}`, 'object');
        expect(r?.value.location).toBe('the tavern');
    });
    test('nested object is not mistaken for the answer when cut off', () => {
        const r = parseLlmJson('{"location": "x", "present": [{"name": "A"}, {"name": "B"}, {"na', 'object');
        expect(r?.value.location).toBe('x');
    });
    test('empty and non-JSON replies give null', () => {
        expect(parseLlmJson('', 'object')).toBeNull();
        expect(parseLlmJson('I cannot determine the scene.', 'object')).toBeNull();
        expect(parseLlmJson('<think>still thinking about {"location": "the tav', 'object')).toBeNull();
    });
});

describe('parseLlmJson — array', () => {
    test('last array wins over bracketed prose', () => {
        expect(parseLlmJson('Entries [0] and [3] fit: [0, 3]', 'array')?.value).toEqual([0, 3]);
    });
    test('object wrapping one array', () => {
        expect(parseLlmJson('{"indices": [1, 2]}', 'array')?.value).toEqual([1, 2]);
    });
    test('empty array is a valid answer', () => {
        expect(parseLlmJson('[]', 'array')?.value).toEqual([]);
    });
    test('cut-off array keeps complete fields, never a half-written string or empty stub', () => {
        const r = parseLlmJson('[{"title": "A", "content": "x"}, {"title": "B", "content": "She drew her swo', 'array');
        expect(r?.value).toEqual([{ title: 'A', content: 'x' }, { title: 'B' }]);
        expect(r?.repaired).toBe('truncated');
        expect(parseLlmJson('[{"title": "A", "content": "x"}, {"ti', 'array')?.value).toEqual([{ title: 'A', content: 'x' }]);
    });
});

describe('describeUnreadableReply', () => {
    test('empty answer with reasoning means the budget went on thinking', () => {
        expect(describeUnreadableReply('', 'lots of thoughts')).toMatch(/reasoning/);
    });
    test('empty answer with no reasoning', () => {
        expect(describeUnreadableReply('  ', '')).toMatch(/empty reply/);
    });
    test('unclosed think block', () => {
        expect(describeUnreadableReply('<think>hmm', '')).toMatch(/cut off/);
    });
    test('prose answer', () => {
        expect(describeUnreadableReply('No idea.', '')).toMatch(/did not contain/);
    });
});
