import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.describe('World Info LLM Key Filter', () => {
    test.beforeEach(testSetup.awaitST);

    /**
     * Runs one scan with a fake model.
     * @param {import('@playwright/test').Page} page
     * @param {object} options
     * @param {object[]} options.entries Lorebook entries; `comment` names them in the result
     * @param {string[]} options.chat Newest message first
     * @param {string[]|string} [options.pick] Titles the model selects, or its raw reply
     * @param {object} [options.settings] World Info settings
     * @param {object} [options.globalScanData]
     * @param {string} [options.force] Title of an entry to force-activate before the scan
     * @param {boolean} [options.overlap] Run a dry scan while the model is answering
     * @param {string} [options.note] Author's Note in effect
     */
    function scan(page, options) {
        return page.evaluate(async ({ entries, chat, pick = [], settings = {}, globalScanData = {}, force, overlap, note }) => {
            const { eventSource, event_types } = await import('./scripts/events.js');
            const { ConnectionManagerRequestService } = await import('./scripts/extensions/shared.js');
            const { checkWorldInfo, updateWorldInfoSettings } = await import('./scripts/world-info.js');
            updateWorldInfoSettings({
                world_info_depth: 2, world_info_recursive: false, world_info_min_activations: 0, world_info_use_group_scoring: false,
                world_info_llm_filter_enabled: true, world_info_llm_filter_profile: 'fake', world_info_llm_filter_context_messages: 5,
                world_info_llm_filter_system_prompt: '', ...settings,
            });
            const book = () => entries.map((entry, uid) => ({ world: 'Test book', uid, key: [], order: 100 - uid, content: entry.comment, ...entry }));
            const addEntries = ({ globalLore }) => { globalLore.push(...book()); };
            eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, addEntries);

            let prompt = null;
            let dry = null;
            const names = result => [...result.allActivatedEntries].map(e => e.comment).sort();
            const data = { trigger: 'normal', ...globalScanData };
            const original = ConnectionManagerRequestService.sendRequest;
            ConnectionManagerRequestService.sendRequest = async (_profile, messages) => {
                prompt = messages;
                if (overlap) dry = names(await checkWorldInfo(chat, 100000, true, data));
                if (typeof pick === 'string') return { content: pick };
                const lines = messages[1].content.split('\n');
                return { content: JSON.stringify(pick.map(title => Number(lines.find(l => l.includes(`] ${title} —`))?.match(/^\[(\d+)/)[1]))) };
            };
            try {
                if (force) await eventSource.emit(event_types.WORLDINFO_FORCE_ACTIVATE, book().filter(e => e.comment === force));
                if (note) {
                    const { extension_prompts, chat_metadata } = await import('./script.js');
                    chat_metadata.note_prompt = note;
                    extension_prompts['2_floating_prompt'] = { value: '', position: 1, depth: 4 };
                }
                const result = await checkWorldInfo(chat, 100000, false, data);
                return { active: names(result), system: prompt?.[0].content, roles: prompt?.map(m => m.role), user: prompt?.[1].content ?? '', dry };
            } finally {
                ConnectionManagerRequestService.sendRequest = original;
                eventSource.removeListener(event_types.WORLDINFO_ENTRIES_LOADED, addEntries);
            }
        }, options);
    }

    test('settings are loaded, and the profile list follows the profiles', async ({ page }) => {
        const saved = {
            world_info_llm_filter_enabled: true, world_info_llm_filter_profile: 'prof-1', world_info_llm_filter_context_messages: 12,
            world_info_llm_filter_system_prompt: 'custom prompt', world_info_llm_filter_scene_context: false, world_info_llm_filter_include_content: true,
            world_info_llm_filter_scene_field_max: 1200, world_info_llm_filter_content_snippet_max: 300,
            world_info_llm_filter_shortlist_enabled: false, world_info_llm_filter_max_candidates: 75, world_info_llm_filter_reasoning: 'low',
        };
        const result = await page.evaluate(async (saved) => {
            const { eventSource, event_types } = await import('./scripts/events.js');
            const { extension_settings } = await import('./scripts/extensions.js');
            const { getWorldInfoSettings, setWorldInfoSettings } = await import('./scripts/world-info.js');
            const selected = () => window['jQuery']('#world_info_llm_filter_profile').val();
            setWorldInfoSettings(structuredClone(saved), {});
            const loaded = Object.fromEntries(Object.entries(getWorldInfoSettings()).filter(([key]) => key in saved));
            const profile = { id: 'prof-1', name: 'One' };
            extension_settings.connectionManager.profiles.push(profile);
            await eventSource.emit(event_types.CONNECTION_PROFILE_CREATED, profile);
            const created = selected();
            extension_settings.connectionManager.profiles.pop();
            await eventSource.emit(event_types.CONNECTION_PROFILE_DELETED, profile);
            return { loaded, created, deleted: selected(), profile: getWorldInfoSettings().world_info_llm_filter_profile };
        }, saved);
        expect(result.loaded).toEqual(saved);
        expect(result.created).toBe('prof-1');
        expect(result.deleted).toBe('');
        expect(result.profile).toBe('');
    });

    test('the reasoning effort replaces the preset\'s, in each provider\'s terms', async ({ page }) => {
        const result = await page.evaluate(async () => {
            const { ChatCompletionService } = await import('./scripts/custom-request.js');
            const { getPresetManager } = await import('./scripts/preset-manager.js');
            const presetName = getPresetManager('openai').getAllPresets()[0];
            const original = ChatCompletionService.sendRequest;
            ChatCompletionService.sendRequest = async data => data;
            try {
                const ask = async (source, reasoningEffort, preset) => {
                    const data = await ChatCompletionService.processRequest(
                        { messages: [{ role: 'user', content: 'hi' }], model: 'glm', max_tokens: 10, chat_completion_source: source },
                        { presetName: preset, reasoningEffort });
                    return [data.include_reasoning, data.reasoning_effort];
                };
                return {
                    openrouterOff: await ask('openrouter', 'off', presetName), openrouterLow: await ask('openrouter', 'low', presetName),
                    zaiOff: await ask('zai', 'off', presetName), nanogptOff: await ask('nanogpt', 'off', presetName), nanogptLow: await ask('nanogpt', 'low', presetName),
                    bareOff: await ask('openrouter', 'off'), bareDefault: await ask('openrouter', ''),
                };
            } finally {
                ChatCompletionService.sendRequest = original;
            }
        });
        expect(result).toEqual({
            openrouterOff: [false, 'none'], openrouterLow: [true, 'low'], zaiOff: [false, 'min'], nanogptOff: [false, 'none'], nanogptLow: [true, 'low'],
            bareOff: [false, 'none'], bareDefault: [undefined, undefined],
        });
    });

    test('scene details the story has moved past are marked as such', async ({ page }) => {
        const prompts = [];
        for (const scannedTo of [1, 3]) {
            prompts.push(await page.evaluate(async (scannedTo) => {
                const { chat, chat_metadata } = await import('./script.js');
                chat.splice(0, chat.length, ...['a', 'b', 'c', 'd'].map(mes => ({ mes, name: 'X' })));
                chat_metadata.world_forge_scene = { location: 'the bar', scannedTo, present: [] };
            }, scannedTo).then(() => scan(page, { entries: [{ comment: 'Bar', key: ['bar'] }], chat: ['X: d'] })));
        }
        expect(prompts[0].user).toContain('read 3 messages ago and may be out of date');
        expect(prompts[1].user).not.toContain('messages ago');
    });

    test('the model picks by meaning and can leave out a keyword match', async ({ page }) => {
        const result = await scan(page, {
            entries: [{ comment: 'Horse', key: ['horse'] }, { comment: 'Excalibur', key: ['sword'] }],
            chat: ['The stallion shied from my sword.'], pick: ['Horse'], settings: { world_info_llm_filter_system_prompt: '   ' },
        });
        expect(result.active).toEqual(['Horse']);
        expect(result.roles).toEqual(['system', 'user']);
        expect(result.system).toContain('You are a relevance filter');
    });

    test('an unusable reply falls back to keywords', async ({ page }) => {
        for (const pick of ['["Anna"]', '[99]', '[0, 1', 'None of the 1 entries match.']) {
            const result = await scan(page, { entries: [{ comment: 'Anna', key: ['Anna'] }, { comment: 'Zoe', key: ['Zoe'] }], chat: ['Anna walked in.'], pick });
            expect(result.active).toEqual(['Anna']);
        }
    });

    test('recursion does not bring back what the model left out', async ({ page }) => {
        const entries = [
            { comment: 'Tavern', key: ['tavern'], content: 'A secret_word is carved here, next to a sword.' },
            { comment: 'Secret', key: ['secret_word'] },
            { comment: 'Excalibur', key: ['sword'] },
            { comment: 'Delayed', key: ['carved'], delayUntilRecursion: 1 },
            { comment: 'Idle', key: ['dragon'], delayUntilRecursion: 1 },
        ];
        const options = { entries, chat: ['I drew my sword in the tavern.'], pick: ['Tavern'] };
        const result = await scan(page, { ...options, settings: { world_info_recursive: true } });
        expect(result.active).toEqual(['Delayed', 'Tavern']);
        expect(result.user).not.toContain('Delayed');

        const depthZero = await scan(page, { ...options, chat: ['The tavern.'], settings: { world_info_recursive: true, world_info_depth: 0 } });
        expect(depthZero.active).toEqual(['Delayed', 'Tavern']);

        // The secondary key is only in the kept entry's text.
        const secondary = await scan(page, {
            entries: [
                { comment: 'Kitchen', key: ['kitchen'], content: 'Anna seeks validation.' },
                { comment: 'Profile', key: ['Anna'], keysecondary: ['validation'], selective: true },
            ],
            chat: ['I ask Anna in the kitchen.'], pick: ['Kitchen'], settings: { world_info_recursive: true },
        });
        expect(secondary.active).toEqual(['Kitchen']);

        // Without a usable verdict, recursion works as it does without the filter.
        const fallback = await scan(page, { ...options, pick: 'unreadable', settings: { world_info_recursive: true } });
        expect(fallback.active).toEqual(['Delayed', 'Excalibur', 'Secret', 'Tavern']);
    });

    test('recursion still adds entries the model did not judge', async ({ page }) => {
        const result = await scan(page, {
            entries: [{ comment: 'First', key: ['alpha'], content: 'beta' }, { comment: 'Cut', key: ['beta'] }],
            chat: ['alpha'], pick: ['First'],
            settings: { world_info_recursive: true, world_info_llm_filter_max_candidates: 1, world_info_llm_filter_shortlist_enabled: true },
        });
        expect(result.active).toEqual(['Cut', 'First']);
        await scan(page, { entries: [], chat: ['x'], settings: { world_info_llm_filter_max_candidates: 200 } });
    });

    test('min activations still reach older messages after recursion was refused', async ({ page }) => {
        const result = await scan(page, {
            entries: [{ comment: 'Tavern', key: ['tavern'], content: 'By the lake.' }, { comment: 'Lake', key: ['lake'] }],
            chat: ['The tavern.', 'Past the lake.'], pick: ['Tavern'],
            settings: { world_info_recursive: true, world_info_depth: 1, world_info_min_activations: 2, world_info_llm_filter_context_messages: 1 },
        });
        expect(result.active).toEqual(['Lake', 'Tavern']);
    });

    test('the model is told that recent messages outrank the scene', async ({ page }) => {
        await page.evaluate(async () => {
            const { chat_metadata } = await import('./script.js');
            chat_metadata.world_forge_scene = { location: 'The bar', present: [{ name: 'Zoe' }] };
        });
        const result = await scan(page, {
            entries: [{ comment: 'Entry', key: ['zzz'] }], chat: ['Hi.'], settings: { world_info_llm_filter_scene_context: true },
        });
        expect(result.user).toContain('Current location: The bar.');
        expect(result.user).toContain('the recent messages win');
        expect(result.system).toContain('the recent messages win');
    });

    test('min activations and group scoring still see the chat', async ({ page }) => {
        const older = await scan(page, {
            entries: [{ comment: 'Lake', key: ['lake'] }, { comment: 'Mill', key: ['mill'] }],
            chat: ['Hello.', 'Past the mill.', 'Along the lake.'], pick: [],
            settings: { world_info_depth: 1, world_info_min_activations: 2, world_info_llm_filter_context_messages: 1 },
        });
        expect(older.active).toEqual(['Lake', 'Mill']);

        for (let i = 0; i < 8; i++) {
            const grouped = await scan(page, {
                entries: [{ comment: 'OneKey', key: ['red'], group: 'g' }, { comment: 'ThreeKeys', key: ['red', 'green', 'blue'], group: 'g' }],
                chat: ['red green blue'], pick: ['OneKey', 'ThreeKeys'], settings: { world_info_use_group_scoring: true },
            });
            expect(grouped.active).toEqual(['ThreeKeys']);
        }
    });

    test('min activations do not bring back what the model read and left out', async ({ page }) => {
        const result = await scan(page, {
            entries: [{ comment: 'Excalibur', key: ['sword'] }, { comment: 'Lake', key: ['lake'] }],
            chat: ['Hello.', 'I drew my sword.', 'Past the lake.'], pick: [],
            settings: { world_info_depth: 1, world_info_min_activations: 2, world_info_llm_filter_context_messages: 2 },
        });
        expect(result.active).toEqual(['Lake']);
    });

    test('an overlapping dry run does not take forced activations', async ({ page }) => {
        const result = await scan(page, { entries: [{ comment: 'Rag', key: ['zzz'] }, { comment: 'Other', key: ['yyy'] }], chat: ['Hi.'], force: 'Rag', overlap: true });
        expect(result.active).toEqual(['Rag']);
        const next = await scan(page, { entries: [{ comment: 'Rag', key: ['zzz'] }], chat: ['Hi.'] });
        expect(next.active).toEqual([]);
    });

    test('entries that keywords cannot activate now are not sent', async ({ page }) => {
        const result = await scan(page, {
            entries: [
                { comment: 'Normal', key: ['aaa'] },
                { comment: 'WrongTrigger', key: ['aaa'], triggers: ['swipe'] },
                { comment: 'Waiting', key: ['aaa'], delay: 50 },
                { comment: 'Blank', key: [''] },
                { comment: 'OtherCharacter', key: ['aaa'], characterFilter: [{ type: 'character', name: 'Nobody', state: 'oneOf' }] },
            ],
            chat: ['Hi.'],
        });
        expect(result.user).toContain('[0] Normal');
        expect(result.user).not.toMatch(/WrongTrigger|Waiting|Blank|OtherCharacter/);
    });

    test('keywords decide for entries cut from the list or found only in text the model is not shown', async ({ page }) => {
        const chat = ['One.', 'Two.', 'Three.', 'The old_mention is here.'];
        const deep = await scan(page, {
            entries: [{ comment: 'Deep', key: ['old_mention'], scanDepth: 10 }, { comment: 'Plain', key: ['zzz'] }],
            chat, settings: { world_info_llm_filter_context_messages: 2 },
        });
        expect(deep.active).toEqual(['Deep']);

        // "ruined" rules the entry out, but the model can't see it.
        const castle = { comment: 'IntactCastle', key: ['castle'], keysecondary: ['ruined'], selective: true, selectiveLogic: 2 };
        const ruled = { chat: ['We saw the castle.', 'Wait.', 'The castle was ruined.'], settings: { world_info_llm_filter_context_messages: 2 } };
        const hidden = await scan(page, { ...ruled, entries: [{ ...castle, scanDepth: 10 }, { comment: 'Plain', key: ['zzz'] }], pick: '[0]' });
        expect(hidden.user).not.toContain('IntactCastle');
        expect(hidden.active).toEqual(['Plain']);
        const outOfRange = await scan(page, { ...ruled, entries: [castle], pick: ['IntactCastle'] });
        expect(outOfRange.active).toEqual(['IntactCastle']);

        const cut = await scan(page, {
            entries: [{ comment: 'First', key: ['alpha'] }, { comment: 'Second', key: ['beta'] }],
            chat: ['alpha beta'], pick: ['First'], settings: { world_info_llm_filter_max_candidates: 1, world_info_llm_filter_shortlist_enabled: true },
        });
        expect(cut.active).toEqual(['First', 'Second']);
        await scan(page, { entries: [], chat: ['x'], settings: { world_info_llm_filter_max_candidates: 200 } });
    });

    test('the prompt leaves out a disabled note and includes matched character fields', async ({ page }) => {
        const result = await scan(page, {
            entries: [{ comment: 'Entry', key: ['zzz'], matchCreatorNotes: true }], chat: ['Hi.'], note: 'STALE_NOTE',
            globalScanData: { creatorNotes: 'CREATOR_TEXT', characterDepthPrompt: 'DEPTH_TEXT' },
        });
        expect(result.user).toContain('CREATOR_TEXT');
        expect(result.user).not.toMatch(/STALE_NOTE|DEPTH_TEXT/);
    });

    test('titles and snippets show names without running other macros', async ({ page }) => {
        const result = await scan(page, {
            entries: [{ comment: 'Home of {{user}}', key: ['zzz'], content: '{{user}} lives here. {{setvar::wi_filter_probe::1}}' }],
            chat: ['Hi.'], settings: { world_info_llm_filter_include_content: true },
        });
        const probe = await page.evaluate(async () => {
            const { chat_metadata, name1 } = await import('./script.js');
            return { user: name1, variable: chat_metadata.variables?.wi_filter_probe };
        });
        expect(result.user).toContain(`Home of ${probe.user} —`);
        expect(result.user).toContain(`content: "${probe.user} lives here. {{setvar`);
        expect(probe.variable).toBeUndefined();
    });

    test('the active character is described by the fields of the scan', async ({ page }) => {
        await page.evaluate(async () => {
            const { characters, setCharacterId } = await import('./script.js');
            characters.push(/** @type {any} */ ({ name: 'Probe', avatar: 'probe.png', description: 'CARD_DESC', scenario: 'CARD_SCENARIO' }));
            setCharacterId(characters.length - 1);
        });
        const result = await scan(page, {
            entries: [{ comment: 'Entry', key: ['zzz'] }], chat: ['Hi.'], globalScanData: { scenario: 'CHAT_SCENARIO' },
            settings: { world_info_llm_filter_scene_context: true },
        });
        expect(result.user).toContain('Character description: CARD_DESC');
        expect(result.user).toContain('Scenario: CHAT_SCENARIO');
        expect(result.user).not.toContain('CARD_SCENARIO');
    });

    test('the missing-profile warning returns after a profile was in use', async ({ page }) => {
        const entries = [{ comment: 'Entry', key: ['zzz'] }];
        const warnings = page.getByText('World Info LLM filter has no profile');
        const without = { entries, chat: ['Hi.'], settings: { world_info_llm_filter_profile: '' } };
        await scan(page, without);
        await scan(page, without);
        await expect(warnings).toHaveCount(1);
        await scan(page, { entries, chat: ['Hi.'] });
        await scan(page, without);
        await expect(warnings).toHaveCount(2);
    });
});
