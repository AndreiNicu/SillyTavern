import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

/**
 * Builds a Chat Completion prompt with one injection of each static position.
 * @param {import('@playwright/test').Page} page
 * @param {{ messages: number, context?: number, history?: boolean }} options Number of long chat messages, context size, and whether the preset has a chat history
 * @returns {Promise<{ contents: string[], error: string }>} Contents of the prompt messages, and the prompt manager's error
 */
function buildPrompt(page, options) {
    return page.evaluate(async ({ messages, context, history }) => {
        const { Generate, changeMainAPI, getCharacters, selectCharacterById, setExtensionPrompt, extension_prompt_types, chat } = await import('/script.js');
        const { eventSource, event_types } = await import('/scripts/events.js');
        const { oai_settings, promptManager } = await import('/scripts/openai.js');

        changeMainAPI('openai');
        await getCharacters();
        await selectCharacterById(0);
        oai_settings.new_chat_prompt = 'NEW CHAT';
        oai_settings.openai_max_tokens = 300;
        if (context) oai_settings.openai_max_context = context;
        promptManager.getPromptOrderEntry(promptManager.activeCharacter, 'chatHistory').enabled = history ?? true;
        for (let i = 1; i <= messages; i++) {
            chat.push({ name: 'User', is_user: true, mes: `Message ${i}. ${'The rain keeps falling on the old roof. '.repeat(20)}`, extra: {} });
        }
        setExtensionPrompt('before_chat_b', 'RECAP B', extension_prompt_types.BEFORE_CHAT, 0);
        setExtensionPrompt('before_chat_a', `RECAP A ${'and then it went on '.repeat(60)}`, extension_prompt_types.BEFORE_CHAT, 0);
        setExtensionPrompt('in_prompt', 'IN PROMPT', extension_prompt_types.IN_PROMPT, 0);

        let prompt;
        eventSource.once(event_types.GENERATE_AFTER_DATA, data => { prompt = data.prompt; });
        await Generate('normal', {}, true);
        return { contents: prompt.map(message => String(message.content)), error: promptManager.error ?? '' };
    }, options);
}

test.describe('Extension prompts before the chat', () => {
    test.beforeEach(async ({ page }) => {
        // Pages opening the same character at once would clash over its first chat file.
        await page.route('**/api/chats/get', route => route.fulfill({ json: [] }));
        await page.route('**/api/chats/save', route => route.fulfill({ json: { ok: true } }));
        await testSetup.awaitST({ page });
    });

    test('go after the static prompts and before the first message, once', async ({ page }) => {
        const { contents } = await buildPrompt(page, { messages: 2 });
        const start = contents.indexOf('NEW CHAT');
        expect(contents.indexOf('IN PROMPT')).toBeGreaterThan(-1);
        expect(contents.indexOf('IN PROMPT')).toBeLessThan(start);
        expect(contents[start + 1]).toBe('RECAP B');
        expect(contents[start + 2]).toContain('RECAP A');
        expect(contents[start + 4]).toContain('Message 1.');
        expect(contents.filter(x => x.includes('RECAP'))).toHaveLength(2);
    });

    test('keep their place when the chat does not fit the context', async ({ page }) => {
        const { contents, error } = await buildPrompt(page, { messages: 60, context: 6000 });
        expect(error).toBe('');
        expect(contents.filter(x => x.includes('RECAP'))).toHaveLength(2);
        expect(contents.some(x => x.includes('Message 60.'))).toBe(true);
        expect(contents.some(x => x.includes('Message 1.'))).toBe(false);
    });

    test('are kept when the preset leaves out the chat history', async ({ page }) => {
        const { contents } = await buildPrompt(page, { messages: 2, history: false });
        expect(contents.some(x => x.includes('Message 1.'))).toBe(false);
        expect(contents.filter(x => x.includes('RECAP'))).toHaveLength(2);
    });
});
