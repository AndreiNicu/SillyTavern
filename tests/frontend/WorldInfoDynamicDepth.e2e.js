import { test, expect } from '@playwright/test';
import { testSetup } from './frontent-test-utils.js';

test.describe('World Info "Dynamic Entries at Depth"', () => {
    test.beforeEach(testSetup.awaitST);

    /**
     * Activates one entry of each kind and returns where they end up.
     * @param {import('@playwright/test').Page} page
     * @param {object} settings World Info settings to apply first
     */
    function scan(page, settings) {
        return page.evaluate(async (settings) => {
            const { eventSource, event_types } = await import('./scripts/events.js');
            const { checkWorldInfo, updateWorldInfoSettings, world_info_position } = await import('./scripts/world-info.js');
            const { before, after, atDepth, ANTop } = world_info_position;
            updateWorldInfoSettings(settings);

            const entries = [
                { position: before, constant: true, content: 'constant before' },
                { position: after, constant: true, content: 'constant after' },
                { position: before, content: '@@activate\ndecorated before' },
                { position: before, key: ['harbor'], content: 'keyword before' },
                { position: after, key: ['harbor'], content: 'keyword after' },
                { position: atDepth, depth: 2, role: 0, key: ['harbor'], content: 'own depth 2' },
                { position: atDepth, depth: 7, role: 1, key: ['harbor'], content: 'own depth 7' },
                { position: ANTop, key: ['harbor'], content: 'note top' },
            ].map((entry, uid) => ({ world: 'Test book', uid, key: [], order: 100 - uid, ...entry }));
            eventSource.once(event_types.WORLDINFO_ENTRIES_LOADED, ({ globalLore }) => { globalLore.push(...entries); });
            const result = await checkWorldInfo(['We walk to the harbor.'], 100000, true);
            return {
                before: result.worldInfoBefore.split('\n').sort(),
                after: result.worldInfoAfter.split('\n').sort(),
                depth: result.WIDepthEntries.map(e => ({ ...e, entries: [...e.entries] })).sort((a, b) => a.depth - b.depth),
                note: result.ANBeforeEntries,
                positions: [...result.allActivatedEntries].sort((a, b) => a.uid - b.uid).map(e => e.position),
                expectedPositions: entries.map(e => e.position),
            };
        }, settings);
    }

    test('leaves every entry in place while off', async ({ page }) => {
        const result = await scan(page, { world_info_dynamic_at_depth: false, world_info_dynamic_depth: 2 });
        expect(result.before).toEqual(['constant before', 'decorated before', 'keyword before']);
        expect(result.after).toEqual(['constant after', 'keyword after']);
        expect(result.depth).toEqual([
            { depth: 2, role: 0, entries: ['own depth 2'] },
            { depth: 7, role: 1, entries: ['own depth 7'] },
        ]);
    });

    test('moves only the Before/After entries that are not always active', async ({ page }) => {
        const result = await scan(page, { world_info_dynamic_at_depth: true, world_info_dynamic_depth: 2 });
        expect(result.before).toEqual(['constant before', 'decorated before']);
        expect(result.after).toEqual(['constant after']);
        expect(result.note).toEqual(['note top']);
        // Shares one block with the entries already at that depth, in insertion order.
        expect(result.depth).toEqual([
            { depth: 2, role: 0, entries: ['own depth 2', 'keyword after', 'keyword before'] },
            { depth: 7, role: 1, entries: ['own depth 7'] },
        ]);
        // The entries themselves are not changed: extensions read them too.
        expect(result.positions).toEqual(result.expectedPositions);
    });

    test('regex scripts see the depth the entry is sent at', async ({ page }) => {
        const result = await page.evaluate(async () => {
            const { extension_settings } = await import('./scripts/extensions.js');
            const { regex_placement } = await import('./scripts/extensions/regex/engine.js');
            const { uuidv4 } = await import('./scripts/utils.js');
            extension_settings.regex.push({
                id: uuidv4(), scriptName: 'depth test', findRegex: '/keyword/g', replaceString: 'replaced', trimStrings: [],
                placement: [regex_placement.WORLD_INFO], disabled: false, markdownOnly: false, promptOnly: true,
                runOnEdit: false, substituteRegex: 0, minDepth: 5, maxDepth: 5,
            });
        }).then(() => scan(page, { world_info_dynamic_at_depth: true, world_info_dynamic_depth: 5 }));
        expect(result.depth[1]).toEqual({ depth: 5, role: 0, entries: ['replaced after', 'replaced before'] });

        const other = await scan(page, { world_info_dynamic_at_depth: true, world_info_dynamic_depth: 6 });
        expect(other.depth[1]).toEqual({ depth: 6, role: 0, entries: ['keyword after', 'keyword before'] });
    });

    test('the controls set, limit and show the settings', async ({ page }) => {
        const result = await page.evaluate(async () => {
            const { getWorldInfoSettings, setWorldInfoSettings } = await import('./scripts/world-info.js');
            const $ = window['jQuery'];
            const rowShown = () => $('#world_info_dynamic_depth_row').css('display') !== 'none';
            const read = () => {
                const { world_info_dynamic_at_depth: on, world_info_dynamic_depth: depth } = getWorldInfoSettings();
                return { on, depth, row: rowShown() };
            };
            const initial = read();
            $('#world_info_dynamic_at_depth').prop('checked', true).trigger('input');
            $('#world_info_dynamic_depth').val('250').trigger('input').trigger('change');
            const edited = { ...read(), shown: $('#world_info_dynamic_depth').val() };
            setWorldInfoSettings({ world_info_dynamic_at_depth: false, world_info_dynamic_depth: 3 }, {});
            const loaded = { ...read(), shown: $('#world_info_dynamic_depth').val() };
            return { initial, edited, loaded };
        });
        expect(result.initial).toEqual({ on: false, depth: 2, row: false });
        expect(result.edited).toEqual({ on: true, depth: 100, row: true, shown: '100' });
        expect(result.loaded).toEqual({ on: false, depth: 3, row: false, shown: '3' });
    });
});
