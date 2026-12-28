import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test('a dry run counts the turn-tag instruction whatever was generated before it', async ({ page }) => {
    // Pages opening the same character at once would clash over its first chat file.
    await page.route('**/api/chats/get', route => route.fulfill({ json: [] }));
    await page.route('**/api/chats/save', route => route.fulfill({ json: { ok: true } }));
    await testSetup.awaitST({ page });
    const prompts = await page.evaluate(async () => {
        const { Generate, changeMainAPI, getCharacters, selectCharacterById } = await import('/script.js');
        const { eventSource, event_types } = await import('/scripts/events.js');
        const { applyInjection, setGenerationType } = await import('/scripts/extensions/npc-memory/injector.js');

        changeMainAPI('openai');
        await getCharacters();
        await selectCharacterById(0);
        await applyInjection({ memory: 'MEMORY', tag: 'TURN TAG' }, { role: 'user', depth: 2 });

        /** Roles of the turn-tag messages in the prompt of a dry run. */
        async function tagRoles(previous, type) {
            setGenerationType(previous);
            let prompt;
            eventSource.once(event_types.GENERATE_AFTER_DATA, data => { prompt = data.prompt; });
            await Generate(type, {}, true);
            return prompt.filter(message => message.content === 'TURN TAG').map(message => message.role);
        }
        return {
            afterQuiet: await tagRoles('quiet', 'normal'),
            afterImpersonate: await tagRoles('impersonate', 'normal'),
            impersonate: await tagRoles('normal', 'impersonate'),
        };
    });

    expect(prompts).toEqual({ afterQuiet: ['system'], afterImpersonate: ['system'], impersonate: [] });
});
