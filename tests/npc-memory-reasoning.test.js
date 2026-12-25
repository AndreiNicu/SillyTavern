import { describe, test, expect } from '@jest/globals';
import { looksLikeReasoning, isLeakedReply, isEmptyReply, dropLeakedReplies } from '../public/scripts/extensions/npc-memory/reasoning.js';

const PLAN = 'The user wants a quiet scene. Let me draft: Anna waits.';
const ONE_SIGN = 'Let me write five paragraphs. Anna waits on the porch.';
const reply = (mes, extra = {}) => ({ name: 'Narrator', mes, extra: { api: 'nanogpt', ...extra } });
const user = mes => ({ name: 'Tom', is_user: true, mes, extra: {} });

describe('looksLikeReasoning', () => {
    test('one sign is enough only when the provider sent the same text as reasoning', () => {
        expect(looksLikeReasoning(ONE_SIGN)).toBe(false);
        expect(looksLikeReasoning(ONE_SIGN, 'Something else.')).toBe(false);
        expect(looksLikeReasoning(ONE_SIGN, ONE_SIGN.replace('. ', '.\n\n'))).toBe(true);
    });
    test('a story copied into the reasoning is still a story', () => {
        expect(looksLikeReasoning('Anna waits.', 'Anna waits.')).toBe(false);
    });
});

describe('isLeakedReply', () => {
    test('only generated replies can be leaked planning', () => {
        expect(isLeakedReply(reply(PLAN))).toBe(true);
        expect(isLeakedReply({ name: 'Narrator', mes: PLAN, extra: {} })).toBe(false);
        expect(isLeakedReply({ ...reply(PLAN), is_user: true })).toBe(false);
        expect(isLeakedReply(undefined)).toBe(false);
    });
    test('a reply hidden by compression still counts, a tool call does not', () => {
        expect(isLeakedReply({ ...reply(PLAN), is_system: true })).toBe(true);
        expect(isLeakedReply({ ...reply(PLAN, { tool_invocations: [{}] }), is_system: true })).toBe(false);
    });
    test('planning inside a reasoning block or a turn tag does not count', () => {
        expect(isLeakedReply(reply(`<think>${PLAN}</think>Anna waits.`))).toBe(false);
        expect(isLeakedReply(reply('Let me write this down, she says. <!--npcmem:{"v":1,"withUser":true}-->'))).toBe(false);
    });
});

describe('isEmptyReply', () => {
    test('nothing besides reasoning and turn tags is empty', () => {
        for (const mes of ['', ' \n', '<think>Anna waits.</think>', '<think>Anna wai', '<!--npcmem:{"v":1}-->']) {
            expect(isEmptyReply(reply(mes))).toBe(true);
        }
        expect(isEmptyReply(reply('<think>Hm.</think>Anna waits.'))).toBe(false);
    });
    test('media, a tool call, the user and SillyTavern may send no text', () => {
        expect(isEmptyReply(reply('', { media: [{}] }))).toBe(false);
        expect(isEmptyReply(reply('', { swipe_tool_calls: [{}] }))).toBe(false);
        expect(isEmptyReply({ ...reply(''), is_user: true })).toBe(false);
        expect(isEmptyReply({ ...reply(''), is_system: true })).toBe(false);
    });
});

describe('dropLeakedReplies', () => {
    const texts = messages => messages.map(m => m.mes);
    test('removes every leaked reply and keeps the rest in order', () => {
        const messages = [reply('Anna waits.'), user('Hi'), reply(PLAN), user('Hello?'), reply(PLAN), user('The user wants... let me draft')];
        expect(dropLeakedReplies(messages)).toBe(2);
        expect(texts(messages)).toEqual(['Anna waits.', 'Hi', 'Hello?', 'The user wants... let me draft']);
    });
    test('judges the message as it is in the chat, not as prepared for the prompt', () => {
        const messages = [{ ...reply(`${PLAN}\nAnna waits.`), original_mes: 'Anna waits.' }, { ...reply('Anna waits.'), original_mes: PLAN }];
        expect(dropLeakedReplies(messages)).toBe(1);
        expect(messages[0].original_mes).toBe('Anna waits.');
    });
    test('no messages and an emptied message are fine', () => {
        expect(dropLeakedReplies([], 'continue')).toBe(0);
        expect(dropLeakedReplies([{ ...reply(PLAN), original_mes: '' }])).toBe(0);
    });
    test('the message being continued stays', () => {
        const messages = [reply(PLAN), user('Hi'), reply(PLAN)];
        expect(dropLeakedReplies(messages, 'continue')).toBe(1);
        expect(texts(messages)).toEqual(['Hi', PLAN]);
    });
});
