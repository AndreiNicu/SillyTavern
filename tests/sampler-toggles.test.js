/* eslint-disable playwright/no-standalone-expect -- Jest test.each is not recognized by the shared Playwright rule. */
import { describe, expect, test } from '@jest/globals';
import {
    CHAT_COMPLETION_SAMPLERS,
    TEXT_COMPLETION_SAMPLERS,
    getPresetDisabledSamplers,
    normalizeDisabledSamplers,
    removeDisabledSamplers,
} from '../public/scripts/sampler-toggles.js';

describe('removeDisabledSamplers', () => {
    const request = () => ({ model: 'm', messages: [], stream: true, max_tokens: 300, temperature: 1, top_p: 0.9, min_p: 0 });

    test('leaves out only the disabled samplers', () => {
        const payload = request();
        removeDisabledSamplers(payload, ['temperature', 'min_p'], CHAT_COMPLETION_SAMPLERS);
        expect(payload).toEqual({ model: 'm', messages: [], stream: true, max_tokens: 300, top_p: 0.9 });
    });

    test.each([undefined, null, [], 'temperature', {}])('%p changes nothing', disabled => {
        const payload = request();
        removeDisabledSamplers(payload, disabled, CHAT_COMPLETION_SAMPLERS);
        expect(payload).toEqual(request());
    });

    test('fields that are not samplers cannot be removed', () => {
        const payload = request();
        removeDisabledSamplers(payload, ['max_tokens', 'stream', 'messages', 'model', 'constructor'], CHAT_COMPLETION_SAMPLERS);
        expect(payload).toEqual(request());
    });

    test('removes a Text Completion sampler under every name', () => {
        const payload = { prompt: 'x', max_tokens: 10, rep_pen: 1.1, repetition_penalty: 1.1, repeat_penalty: 1.1, rep_pen_range: 64, temperature: 1 };
        removeDisabledSamplers(payload, ['rep_pen', 'temp'], TEXT_COMPLETION_SAMPLERS);
        expect(payload).toEqual({ prompt: 'x', max_tokens: 10, rep_pen_range: 64 });
    });
});

test('normalizeDisabledSamplers drops unknown names and duplicates, and returns a new array', () => {
    const saved = ['top_p', 'top_p', 'nope', 'temperature'];
    const result = normalizeDisabledSamplers(saved, CHAT_COMPLETION_SAMPLERS);
    expect(result).toEqual(['temperature', 'top_p']);
    expect(saved).toHaveLength(4);
});

describe('getPresetDisabledSamplers', () => {
    test('uses the list of the preset', () => {
        expect(getPresetDisabledSamplers({ temperature: 1, disabled_samplers: ['top_p'] }, ['top_k'], CHAT_COMPLETION_SAMPLERS)).toEqual(['top_p']);
    });

    test('an old preset has everything enabled', () => {
        expect(getPresetDisabledSamplers({ temperature: 1 }, ['top_k'], CHAT_COMPLETION_SAMPLERS)).toEqual([]);
        expect(getPresetDisabledSamplers({ temp: 1 }, ['top_k'], TEXT_COMPLETION_SAMPLERS)).toEqual([]);
    });

    test('without preset samplers, the current settings apply', () => {
        expect(getPresetDisabledSamplers({ bias_preset_selected: undefined }, ['top_k'], CHAT_COMPLETION_SAMPLERS)).toEqual(['top_k']);
    });
});
