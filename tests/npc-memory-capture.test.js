import { describe, test, expect, jest, beforeEach } from '@jest/globals';

const metadata = {};
jest.unstable_mockModule('../public/script.js', () => ({ chat_metadata: metadata, saveMetadata: jest.fn() }));
jest.unstable_mockModule('../public/scripts/extensions.js', () => ({ saveMetadataDebounced: jest.fn() }));

const { captureFromMessage, commitCaptured, forgetCapture } = await import('../public/scripts/extensions/npc-memory/capture.js');
const store = await import('../public/scripts/extensions/npc-memory/store.js');
const { buildInjectionParts } = await import('../public/scripts/extensions/npc-memory/injector.js');
const { buildIndexFromEntries } = await import('../public/scripts/extensions/npc-memory/manifest-reader.js');

jest.spyOn(console, 'info').mockImplementation(() => {});
const npc = (displayName, ...aliases) => ({ id: displayName.toLowerCase().replace(' ', '_'), displayName, aliases });
const manifest = buildIndexFromEntries([{
    world: 'Suburbs', uid: 1, comment: '[[NPC_MANIFEST]]',
    content: JSON.stringify({ schema: 1, npcs: [npc('Anna Johansson', 'Anna'), npc('Billy Carr', 'Billy'), npc('Christine Johnson', 'Christine')] }),
}]);
const prose = buildIndexFromEntries([{ world: 'Suburbs', uid: 1, comment: 'NPC — Anna Johansson', key: ['Anna'], content: '' }]);
const IDS = 'anna_johansson, billy_carr, christine_johnson';

/** Capture one narrator reply; returns the ids that got a record. */
function capture(mes, index = manifest, presentIds = null) {
    const chat = [{ name: 'Narrator', mes }];
    const result = captureFromMessage(0, index, {}, { chat, name1: 'Tom' }, false, presentIds);
    commitCaptured(chat, index, 1);
    const stored = Object.keys(metadata.npcMemory?.npcs ?? {});
    expect(stored).toEqual(result.actors);
    return stored;
}
const tag = fields => `<!--npcmem:${JSON.stringify({ v: 1, withUser: true, scene: null, ...fields })}-->`;

let warn;
beforeEach(() => {
    delete metadata.npcMemory;
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    warn.mockClear();
});

describe('captureFromMessage', () => {
    const secret = 'Nobody knows, not even Billy.';
    test('an explicit empty actors list credits nobody', () => {
        expect(capture(`${secret}\n${tag({ actors: [] })}`)).toEqual([]);
        expect(capture(`${secret}\n${tag({ actors: [] })}`, manifest, new Set(['billy_carr']))).toEqual([]);
    });
    test('a missing tag or actors field still falls back to the prose', () => {
        expect(capture('Billy nods.')).toEqual(['billy_carr']);
        delete metadata.npcMemory;
        expect(capture(`Billy nods.\n${tag({})}`)).toEqual(['billy_carr']);
    });
    test('an id the manifest does not list is dropped and logged', () => {
        expect(capture(`Billy nods.\n${tag({ actors: ['christine_whitmore', 'anna_johansson'] })}`)).toEqual(['anna_johansson']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('christine_whitmore'));
    });
    test('only unknown ids credit nobody', () => {
        expect(capture(`Billy nods.\n${tag({ actors: ['<id>'] })}`)).toEqual([]);
    });
    test('names resolve to their id, once', () => {
        expect(capture(`She nods. ${tag({ actors: ['Christine', 'Christine Johnson', 'christine_johnson'] })}`)).toEqual(['christine_johnson']);
        expect(warn).not.toHaveBeenCalled();
    });
    test('without a manifest an unlisted id is kept', () => {
        expect(capture(`Pete nods. ${tag({ actors: ['old_pete'] })}`, prose)).toEqual(['old_pete']);
    });
});

describe('replies that are not story text', () => {
    /** Capture one reply; returns the stored event texts by NPC id. */
    function stored(mes, name = 'Narrator') {
        const message = { name, mes };
        const result = captureFromMessage(0, manifest, {}, { chat: [message], name1: 'Tom' });
        commitCaptured([message], manifest, 1);
        const npcs = Object.entries(metadata.npcMemory?.npcs ?? {});
        return { result, message, events: Object.fromEntries(npcs.map(([id, r]) => [id, r.events.map(e => e.text)])) };
    }
    const anna = tag({ actors: ['anna_johansson'] });

    for (const [what, mes] of [
        ['an empty reply', ''],
        ['only a tag', anna],
        ['a provider notice', `The response was truncated. ${anna}`],
        ['reasoning cut off before its end', `<think>Anna should wait. ${anna}`],
        ['a quote of the instruction', `Anna is here. Valid NPC ids: anna_johansson. ${anna}`],
        ['untagged planning', `The user wants a quiet scene. Let me draft: Anna waits. ${anna}`],
    ]) {
        test(`${what} is not stored`, () => {
            const { result, events, message } = stored(mes, 'Anna Johansson');
            expect(result).toBeNull();
            expect(events).toEqual({});
            expect(message.mes).not.toContain('npcmem');
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('not stored in memory'));
        });
    }
    for (const [what, mes] of [
        ['a closed block', '<think>Billy could enter.</think>\nAnna waits.'],
        ['a block without its opening tag', 'Billy could enter.</think>\nAnna waits.'],
        ['a tag planned inside the block', `<thinking>${tag({ actors: ['billy_carr'] })}</thinking>Anna waits.`],
    ]) {
        test(`${what} is left out and the reply kept`, () => {
            expect(stored(mes).events).toEqual({ anna_johansson: ['Anna waits.'] });
        });
    }
    for (const mes of [
        'Anna smiles. "Let me write you a letter."',
        'Anna reads the system message on the terminal.',
        'Anna thinks. "We should reply to Tom soon."',
    ]) {
        test(`ordinary prose is kept: ${mes}`, () => {
            expect(Object.keys(stored(mes).events)).toEqual(['anna_johansson']);
        });
    }
    test('a skipped message is captured once it has been continued', () => {
        const { message } = stored('');
        message.mes = 'Anna waits.';
        expect(captureFromMessage(0, manifest, {}, { chat: [message] }).actors).toEqual(['anna_johansson']);
    });
});

describe('swipes', () => {
    const anna = tag({ actors: ['anna_johansson'] });
    let chat;
    const ctx = () => ({ chat, name1: 'Tom' });
    const texts = (id = 'anna_johansson') => (store.getRecord(id)?.events ?? []).map(e => e.text);
    const slot = () => store.getRecord('anna_johansson')?.slots.lastWithUser?.summary;
    /** What SillyTavern does to the last message for a new swipe: `extra` is carried over. */
    function generate(mes) {
        const m = chat.at(-1);
        m.swipe_info[m.swipe_id] = { extra: structuredClone(m.extra) };
        m.swipe_id = m.swipes.length;
        forgetCapture(m);
        m.mes = mes;
        m.swipes.push(mes);
        captureFromMessage(chat.length - 1, manifest, {}, ctx());
        m.swipe_info[m.swipe_id] = { extra: structuredClone(m.extra) };
    }
    function swipeTo(id) {
        const m = chat.at(-1);
        m.swipe_info[m.swipe_id] = { extra: structuredClone(m.extra) };
        Object.assign(m, { swipe_id: id, mes: m.swipes[id], extra: structuredClone(m.swipe_info[id].extra) });
    }
    function reply(mes) {
        chat.push({ name: 'Narrator', mes, swipe_id: 0, swipes: [mes], swipe_info: [] });
        captureFromMessage(chat.length - 1, manifest, {}, ctx());
    }
    function send() {
        chat.push({ is_user: true, mes: 'Hm.' });
        return commitCaptured(chat, manifest, chat.length - 1);
    }
    beforeEach(() => { chat = []; });

    test('a reply is recorded once the user answers it, and only once', () => {
        reply(`Pinecone. ${anna}`);
        expect(texts()).toEqual([]);
        expect(send()).toBe(1);
        expect(send()).toBe(0);
        expect(texts()).toEqual(['Pinecone.']);
    });
    test('only the last of several swipes is recorded', () => {
        reply(`Pinecone. ${anna}`);
        generate(`Persimmon. ${anna}`);
        generate(`Casserole. ${anna}`);
        expect(send()).toBe(1);
        expect(texts()).toEqual(['Casserole.']);
    });
    test('swiping back records the swipe that was chosen, with its own actors', () => {
        reply(`Pinecone. ${anna}`);
        generate(`Persimmon. ${tag({ actors: ['billy_carr'] })}`);
        swipeTo(0);
        send();
        expect(texts()).toEqual(['Pinecone.']);
        expect(texts('billy_carr')).toEqual([]);
    });
    test('changing the swipe after answering replaces the event', () => {
        reply(`Pinecone. ${anna}`);
        store.bumpPending(send());
        chat.pop();
        generate(`Persimmon. ${anna}`);
        store.bumpPending(send());
        expect([texts(), slot(), store.pendingCount()]).toEqual([['Persimmon.'], 'Persimmon.', 1]);
        chat.pop();
        swipeTo(0);
        store.bumpPending(send());
        expect([texts(), slot(), store.pendingCount()]).toEqual([['Pinecone.'], 'Pinecone.', 1]);
    });
    test('a deleted reply is taken back unless it is already summarized', () => {
        reply(`Pinecone. ${anna}`);
        send();
        reply(`Persimmon. ${anna}`);
        send();
        store.getRecord('anna_johansson').events[0].summarized = true;
        chat = [];
        send();
        expect(texts()).toEqual(['Pinecone.']);
    });
    test('going back to a summarized swipe does not record it twice', () => {
        reply(`Pinecone. ${anna}`);
        send();
        store.getRecord('anna_johansson').events[0].summarized = true;
        chat.pop();
        generate(`Persimmon. ${anna}`);
        send();
        chat.pop();
        swipeTo(0);
        expect(send()).toBe(0);
        expect(texts()).toEqual(['Pinecone.']);
    });
    test('edits made before answering are recorded', () => {
        reply(`Pinecone. ${anna}`);
        chat[0].mes = 'Acorn.';
        send();
        expect(texts()).toEqual(['Acorn.']);
    });
    test('a reply that credits nobody does not count toward a summary', () => {
        reply(`Rain. ${tag({ actors: [] })}`);
        expect(send()).toBe(0);
    });
    test('events from before keys existed are left alone', () => {
        store.recordEvent('anna_johansson', { withUser: true, text: 'Old.' });
        reply(`Pinecone. ${anna}`);
        send();
        expect(texts()).toEqual(['Old.', 'Pinecone.']);
    });
});

describe('the turn-tag instruction', () => {
    const build = (npcIds, inScene, settings = {}, index = manifest) =>
        buildInjectionParts(npcIds, index, settings, undefined, { inSceneIds: inScene && new Set(inScene) }).tag;
    test('offers the full roster, with the scene as a hint', () => {
        const text = build(['anna_johansson'], ['anna_johansson']);
        expect(text).toContain(`Valid NPC ids: ${IDS}.`);
        expect(text).toContain('Last known in the scene (may be out of date): anna_johansson.');
    });
    test('the NPC cap does not shorten the hint', () => {
        expect(build(['anna_johansson', 'billy_carr'], ['anna_johansson', 'billy_carr'], { maxNpcs: 1 }))
            .toContain('(may be out of date): anna_johansson, billy_carr.');
    });
    test('is present when no NPC is relevant this turn', () => {
        const text = build([], null);
        expect(text).toContain(`Valid NPC ids: ${IDS}.`);
        expect(text).not.toContain('Last known');
    });
    test('is separate from the memory block', () => {
        const { memory, tag } = buildInjectionParts(['anna_johansson'], manifest, { announcePresence: true }, undefined, { inSceneIds: new Set(['anna_johansson']) });
        expect(memory).toBe('[NPC Memory]\nPresent: Anna Johansson.');
        expect(tag).toContain('<!--npcmem:');
        expect(buildInjectionParts([], manifest, {}).memory).toBe('');
    });
    test('is left out when switched off or when there is no roster', () => {
        expect(build([], null, { emitTag: false })).toBe('');
        expect(build([], null, {}, buildIndexFromEntries([]))).toBe('');
    });
});
