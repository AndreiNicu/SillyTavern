import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test('"Replace empty message" still applies with an injection at depth 0', async ({ page }) => {
    // Pages opening the same character at once would clash over its first chat file.
    await page.route('**/api/chats/get', route => route.fulfill({ json: [] }));
    await page.route('**/api/chats/save', route => route.fulfill({ json: { ok: true } }));
    await testSetup.awaitST({ page });
    const contents = await page.evaluate(async () => {
        const { Generate, changeMainAPI, getCharacters, selectCharacterById, setExtensionPrompt, extension_prompt_types } = await import('/script.js');
        const { eventSource, event_types } = await import('/scripts/events.js');
        const { oai_settings } = await import('/scripts/openai.js');

        changeMainAPI('openai');
        await getCharacters();
        await selectCharacterById(0);
        oai_settings.send_if_empty = 'Go on.';
        setExtensionPrompt('empty_test', 'Injected.', extension_prompt_types.IN_CHAT, 0);

        // The chat holds only the greeting, so its last message is the character's.
        let messages;
        eventSource.once(event_types.GENERATE_AFTER_DATA, data => { messages = data.prompt; });
        await Generate('normal', { automatic_trigger: true }, true);
        return messages.map(message => message.content);
    });

    expect(contents).toContain('Injected.');
    expect(contents).toContain('Go on.');
});
