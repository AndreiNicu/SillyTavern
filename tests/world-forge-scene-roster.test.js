import { describe, test, expect } from '@jest/globals';
import { SCENE_ABSENCE_GRACE, applyScanToRoster, buildCastIds, castPromptLines, forgetScanned, isReply, locationChanged, plausibleDayAdvance, scanDue } from '../public/scripts/extensions/world-forge/scene-roster.js';

const npcs = [
    ['anna_johansson', 'Anna Johansson', 'Anna', 'mom', 'Johansson'],
    ['christine_johnson', 'Christine Johnson', 'Christine', 'Mrs. Johnson', 'the CEO', 'Johnson'],
    ['rachel_johnson', 'Rachel Johnson', 'Rachel', 'Johnson'],
    ['judy_prescott', 'Judy Prescott', 'Judy', 'the waitress'],
    ['zoe_quinn', 'Zoe Quinn', 'Zoe'],
].map(([id, displayName, ...aliases]) => ({ id, displayName, aliases }));

/** A solo Director world unless overridden. */
function context(overrides = {}) {
    const ctx = { npcs, userName: 'Andrei', userAliases: ['Andrei', '{{user}}'], ownCards: [], ...overrides };
    return { ids: buildCastIds(ctx.npcs), ...ctx };
}

/** Run one scan; `before` and `listed` are "Name" or "Name:role" strings. */
function scan(before, listed, { ctx = context(), left = [], ...options } = {}) {
    const person = text => {
        const [name, role = 'npc'] = text.split(':');
        return { name, role };
    };
    const scene = { present: before.map(p => (typeof p === 'string' ? person(p) : p)) };
    const result = applyScanToRoster(scene, { present: listed.map(p => (typeof p === 'string' ? person(p) : p)), left }, ctx, options);
    return { ...result, scene, present: scene.present.map(p => `${p.name}:${p.role}`) };
}

describe('roles', () => {
    test('the player is always the user, whatever the scan guessed', () => {
        expect(scan([], ['Andrei:character']).present).toEqual(['Andrei:user']);
        expect(scan([], ['Andrei Petrov:npc']).present).toEqual(['Andrei Petrov:user']);
        expect(scan([], ['{{user}}:npc']).present).toEqual(['Andrei:user']);
        expect(scan(['Andrei:character'], []).present).toEqual(['Andrei:user']);
    });

    test('the active persona counts when the manifest names somebody else', () => {
        expect(scan([], ['Mara:character'], { ctx: context({ userName: 'Mara' }) }).present).toEqual(['Mara:user']);
    });

    test('a cast member is never the user', () => {
        expect(scan([], ['Anna:user']).present).toEqual(['Anna Johansson:npc']);
    });

    test('someone related to the player is not the player', () => {
        expect(scan(['Andrei:user'], ['Andrei\'s boss:npc']).present).toEqual(['Andrei:user', 'Andrei\'s boss:npc']);
    });

    test('only people with their own card are characters', () => {
        expect(scan([], ['Anna:character', 'Zoe:character']).present).toEqual(['Anna Johansson:npc', 'Zoe Quinn:npc']);
        const group = context({ ownCards: ['Anna', 'World Director'] });
        const variant = context({ ownCards: ['Anna Johansson (1998)'] });
        expect(scan([], ['Anna:npc'], { ctx: variant }).present).toEqual(['Anna Johansson:character']);
        expect(scan([], ['Anna:npc', 'Zoe:character'], { ctx: group }).present).toEqual(['Anna Johansson:character', 'Zoe Quinn:npc']);
    });

    test('the scanned role stands when the cards say nothing', () => {
        expect(scan([], ['Anna:character', 'Zoe:npc'], { ctx: context({ ownCards: null }) }).present)
            .toEqual(['Anna Johansson:character', 'Zoe Quinn:npc']);
    });
});

describe('names', () => {
    test('known people get their manifest name, and rows for the same person merge', () => {
        const { scene, renamed } = scan([
            { name: 'Anna', role: 'npc', mood: 'calm' },
            { name: 'Anna Johansson', role: 'npc', clothing: 'apron' },
        ], ['Mrs. Johnson']);
        expect(scene.present).toEqual([
            expect.objectContaining({ name: 'Anna Johansson', mood: 'calm', clothing: 'apron' }),
            expect.objectContaining({ name: 'Christine Johnson' }),
        ]);
        expect(renamed).toEqual([['Anna', 'Anna Johansson'], ['Mrs. Johnson', 'Christine Johnson']]);
    });

    test('a surname the scan made up falls back to the known first name', () => {
        expect(scan([], ['Christine Whitmore'], { transcript: 'World: Christine smiles.' }).present).toEqual(['Christine Johnson:npc']);
    });

    test('a full name the story uses stays its own person', () => {
        expect(scan([], ['Christine Whitmore'], { transcript: 'World: Christine\nWhitmore smiles.' }).present).toEqual(['Christine Whitmore:npc']);
        expect(scan([], ['Anna\'s mother', 'Anna’s mother-in-law']).present).toEqual(['Anna\'s mother:npc', 'Anna’s mother-in-law:npc']);
    });

    test('punctuation around a full name does not hide it, and a longer word is not it', () => {
        for (const text of ['World: "Christine Whitmore" smiles.', '*Christine Whitmore* smiles.', '(Christine Whitmore)', 'Christine Whitmore’s car']) {
            expect(scan([], ['Christine Whitmore'], { transcript: text }).present).toEqual(['Christine Whitmore:npc']);
        }
        expect(scan([], ['Christine Whitmore'], { transcript: 'Christine Whitmorely smiles.' }).present).toEqual(['Christine Johnson:npc']);
    });

    test('a cast member known by one name does not absorb somebody with a surname', () => {
        const ctx = context({ npcs: [{ id: 'anna', displayName: 'Anna', aliases: ['Anna'] }], ownCards: ['Anna'] });
        expect(scan(['Anna'], ['Anna Smith'], { ctx, transcript: 'Anna Smith waves at Anna.' }).present)
            .toEqual(['Anna:character', 'Anna Smith:npc']);
    });

    test('nicknames the manifest writes as names count, descriptions do not', () => {
        const ctx = context({ npcs: [{ id: 'katherine_carr', displayName: 'Katherine Carr', aliases: ['Katherine', 'Kate', 'The Waitress', 'mom', 'Anna\'s friend'] }], ownCards: ['Kate'] });
        expect(scan(['Kate'], ['Katherine'], { ctx }).present).toEqual(['Katherine Carr:character']);
        expect(scan([], ['The Waitress', 'Mom', 'Anna\'s friend'], { ctx }).present).toEqual(['The Waitress:npc', 'Mom:npc', 'Anna\'s friend:npc']);
    });

    test('merged rows keep the shorter absence, and an old "User" row gets the persona name', () => {
        const { scene } = scan([
            { name: 'User', role: 'user' },
            { name: 'Anna', role: 'npc', missesScans: 2 },
            { name: 'Anna Johansson', role: 'npc' },
        ], ['Andrei']);
        expect(scene.present).toEqual([
            expect.objectContaining({ name: 'Andrei', role: 'user' }),
            expect.objectContaining({ name: 'Anna Johansson', missesScans: 1 }),
        ]);
    });

    test('a phantom already on the list no longer absorbs the real character', () => {
        let scene = { present: [{ name: 'Christine Whitmore', role: 'character' }] };
        for (let i = 0; i < SCENE_ABSENCE_GRACE; i++) {
            scene = scan(scene.present, ['Christine']).scene;
        }
        expect(scene.present.map(p => p.name)).toEqual(['Christine Johnson']);
    });

    test('descriptive and shared aliases do not rename anyone', () => {
        expect(scan([], ['the waitress', 'mom', 'Johnson']).present).toEqual(['the waitress:npc', 'mom:npc', 'Johnson:npc']);
    });

    test('without a manifest, shorter and longer names still match', () => {
        const ctx = context({ npcs: [], userAliases: [], ownCards: null });
        expect(scan(['Mara'], ['Mara Voss:npc', 'Andrei:character'], { ctx }).present).toEqual(['Mara:npc', 'Andrei:user']);
    });
});

describe('departures', () => {
    const diner = ['Andrei:user', 'Marlene', 'Man in work shirt', 'Anna Johansson'];

    test('moving on drops unlisted extras but not a quiet companion', () => {
        const { present, removed } = scan(diner, ['Andrei:user'], { moved: true });
        expect(present).toEqual(['Andrei:user', 'Anna Johansson:npc']);
        expect(removed).toBe(2);
    });

    test('a cast member left behind is gone by the next scan', () => {
        const { scene } = scan(diner, ['Andrei:user'], { moved: true });
        expect(scan(scene.present, ['Andrei:user']).present).toEqual(['Andrei:user']);
        expect(scan(scene.present, ['Anna']).present).toEqual(['Andrei:user', 'Anna Johansson:npc']);
    });

    test('an extra listed after the move came along', () => {
        expect(scan(diner, ['Marlene'], { moved: true }).present).toContain('Marlene:npc');
    });

    test('without a move, extras keep their grace', () => {
        let present = scan(diner, []).scene.present;
        expect(present).toHaveLength(4);
        for (let i = 1; i < SCENE_ABSENCE_GRACE; i++) present = scan(present, []).scene.present;
        expect(present.map(p => p.name)).toEqual(['Andrei']);
    });

    test('a cut-off reply drops nobody by silence', () => {
        expect(scan(diner, [], { moved: true, partial: true }).present).toHaveLength(4);
        expect(scan(diner, [], { left: ['Marlene'], partial: true }).present).toHaveLength(3);
    });

    test('without a manifest, a move drops nobody at once', () => {
        expect(scan(diner, [], { moved: true, ctx: context({ npcs: [] }) }).present).toHaveLength(4);
    });

    test('a departure works under any known name, and never removes the player', () => {
        expect(scan(diner, [], { left: ['Anna', 'Andrei'] }).present).toEqual(['Andrei:user', 'Marlene:npc', 'Man in work shirt:npc']);
    });

    test('a group member with their own card stays through a lull', () => {
        let present = [{ name: 'Anna Johansson', role: 'character' }];
        for (let i = 0; i <= SCENE_ABSENCE_GRACE; i++) present = scan(present, [], { ctx: context({ ownCards: ['Anna'] }) }).scene.present;
        expect(present).toHaveLength(1);
    });
});

test('locationChanged ignores rewording', () => {
    expect(locationChanged('Pearl\'s Diner', 'Anna\'s kitchen')).toBe(true);
    expect(locationChanged('The Rusty Nail', 'the back room of the Rusty Nail')).toBe(false);
    expect(locationChanged('Anna\'s kitchen', 'Kitchen, Johansson house')).toBe(false);
    expect(locationChanged('', 'Anna\'s kitchen')).toBe(false);
    expect(locationChanged('Anna\'s kitchen', undefined)).toBe(false);
});

test('locationChanged tells the same room in two households apart', () => {
    const ctx = context();
    expect(locationChanged('Quinn kitchen', 'The Johnson kitchen', ctx)).toBe(true);
    expect(locationChanged('The Johnsons\' house', 'Judy\'s house', ctx)).toBe(true);
    for (const [before, after] of [
        ['Anna\'s kitchen', 'Kitchen, Johansson house'], ['Kitchen', 'Johnson kitchen'], ['Andrei\'s room', 'Anna\'s room'],
        ['Christine\'s kitchen', 'Johnson kitchen'], ['The Rusty Nail bar, with Zoe', 'The Rusty Nail bar, with Judy'],
    ]) expect([before, after, locationChanged(before, after, ctx)]).toEqual([before, after, false]);
});

describe('scanDue', () => {
    const temps = [{ id: 'marta', name: 'Marta Kowalski', aliases: ['Inspector'] }];
    const due = (newText, overrides = {}, ctx = context({ temps })) => scanDue({
        replies: 1, interval: 3, present: [{ name: 'Andrei', role: 'user' }, { name: 'Anna Johansson', role: 'npc' }], newText, readText: '', ...overrides,
    }, ctx);

    test('waits for the interval, and never runs when off or without a new reply', () => {
        expect(due('They eat.')).toBe(false);
        expect(due('They eat.', { replies: 3 })).toBe(true);
        expect(due('Zoe walks in.', { interval: 0, replies: 9 })).toBe(false);
        expect(due('Zoe walks in.', { replies: 0 })).toBe(false);
    });

    test('runs early when the story names a known person who is not listed', () => {
        for (const text of ['Zoe walks in.', 'Mrs. Johnson waves.', '“Hi!” Judy says.', 'The Inspector nods.']) expect([text, due(text)]).toEqual([text, true]);
        for (const text of ['Anna walks in.', 'Andrei waits.', 'The waitress nods.', 'She calls mom.', 'Anna says "Zoe called."']) expect([text, due(text)]).toEqual([text, false]);
    });

    test('a name the last scan has read already does not count again', () => {
        expect(due('Zoe is still away.', { readText: 'They talk about Zoe.' })).toBe(false);
        expect(due('Zoe is here.', { readText: 'Anna says "Zoe called."' })).toBe(true);
    });

    test('runs early to settle who stayed behind after a move', () => {
        const scene = { present: [{ name: 'Anna Johansson', role: 'npc' }] };
        applyScanToRoster(scene, { present: [] }, context(), { moved: true });
        expect(due('They eat.', { present: scene.present })).toBe(true);
        applyScanToRoster(scene, { present: [{ name: 'Anna' }] }, context());
        expect(due('They eat.', { present: scene.present })).toBe(false);
    });
});

test('castPromptLines names the player and the cast, or nothing', () => {
    const text = castPromptLines(context()).join('\n');
    expect(text).toContain('"Andrei"');
    expect(text).toContain('Christine Johnson');
    expect(castPromptLines(context({ npcs: [], userName: '' }))).toEqual([]);
});

describe('forgetScanned', () => {
    /** Ten messages scanned; the last scan read 8 and 9 and moved day 1 to 4. */
    const after = (indexes, deleted, overrides = {}) => {
        const scene = { day: 4, scannedTo: 10, lastScan: { from: 8, day: 4, added: 3 }, ...overrides };
        const changed = forgetScanned(scene, indexes, deleted);
        return [changed, scene.day, scene.scannedTo, scene.lastScan?.from];
    };
    test('losing part of the last scan takes its days back and reads it again', () => {
        expect(after([9], true)).toEqual([true, 1, 8, undefined]);
        expect(after([9], false)).toEqual([true, 1, 8, undefined]);
        expect(after([5, 6, 7, 8, 9], true)).toEqual([true, 1, 5, undefined]);
    });
    test('deleting an older message keeps the days and moves the position', () => {
        expect(after([1], true)).toEqual([true, 4, 9, 7]);
        expect(after([1, 9], true)).toEqual([true, 1, 7, undefined]);
        expect(after([1], true, { lastScan: null })).toEqual([true, 4, 9, undefined]);
    });
    test('swipes and deletions no scan has to redo change nothing', () => {
        for (const [indexes, deleted] of [[[1], false], [[10], false], [[10], true], [[], true]]) {
            expect(after(indexes, deleted)).toEqual([false, 4, 10, 8]);
        }
    });
    test('the time goes back with the day, unless the user changed either', () => {
        const before = { time: 'night', timeDay: 1 };
        const back = overrides => {
            const scene = { day: 2, time: 'morning', timeDay: 2, scannedTo: 10, lastScan: { from: 8, day: 2, added: 1, time: 'morning', before }, ...overrides };
            forgetScanned(scene, [9], false);
            return [scene.day, scene.time, scene.timeDay];
        };
        expect(back()).toEqual([1, 'night', 1]);
        expect(back({ time: 'noon' })).toEqual([1, 'noon', 2]);
        expect(back({ day: 5 })).toEqual([5, 'morning', 2]);
    });
    test('a day the user set stays', () => {
        expect(after([9], true, { day: 20 })).toEqual([true, 20, 8, undefined]);
    });
});

test('plausibleDayAdvance needs a skip of that length in the new text', () => {
    for (const [claimed, text, expected] of [
        [0, 'Three days later, Anna calls.', 0],
        [-2, 'Anna waits.', 0],
        ['x', 'Anna waits.', 0],
        [2, '', 0],
        [6, 'They walk to the garage in the morning sun.', 0],
        [1, 'Anna wakes to birdsong.', 1],
        [3, 'Three days later, Anna calls.', 3],
        [14, 'Three days later, Anna calls.', 3],
        [2, 'The next morning she left. The following day he did too.', 2],
        [14, 'After two weeks, Anna calls.', 14],
        [10, 'A couple of days\npassed.', 2],
        [7, 'The next week was quiet.', 7],
        [5, '5 days later', 5],
        [3, 'Three days had passed.', 3],
        [3, 'Three days have gone by.', 3],
        [14, 'Over the next two weeks, the house fell quiet.', 14],
        [31, 'The following month brought rain.', 31],
        [7, 'My exam is next week.', 0],
        [31, 'Rent is due next month.', 0],
        [7, 'He would decide in the next week.', 0],
        [14, 'Over the past two weeks, things have been tough.', 0],
        [366, 'She has lived here for over a year.', 0],
        [7, 'Anna sighs. "Three weeks later he called me." She looks away.', 0],
        [3, '“See you!” Three days later, Anna calls. “Hi.”', 3],
        [1, 'They have lunch by the pool.', 0],
        [4, 'He falls asleep. Dawn finds him on the couch.', 1],
        [1, 'Anna says "I woke at six." They eat.', 0],
        [1, 'In the wake of the argument, nobody speaks.', 0],
        [1, 'You wake up on the couch.', 1],
        [1, 'She drops her overnight bag by the door.', 0],
        [1, 'Dawn: She smiles and sits down.', 0],
        [1, 'He waves at Dawn. Dawn waves back.', 0],
        [1, 'She touched the spot where it had softened overnight.', 0],
        [1, 'It rained overnight.', 1],
        [1, 'The pie cooled on the counter until morning.', 1],
        [1, 'That would have to wait until morning.', 0],
        [1, 'She slept until ten.', 1],
        [1, '\'I woke at six,\' she says. It\'s warm.', 0],
        [1, 'It\'s late. She wakes up, and it\'s bright.', 1],
        [1, 'Sunday came in quiet.', 1],
        [1, 'He thinks about Sunday morning.', 0],
    ]) expect([claimed, text, plausibleDayAdvance(claimed, text)]).toEqual([claimed, text, expected]);
});

test('plausibleDayAdvance takes a clock that went back as a night', () => {
    const days = (before, after, claimed = 1) => plausibleDayAdvance(claimed, 'Anna pours coffee.', before, after);
    for (const [before, after] of [
        ['night', 'morning'], ['11:30 PM', '8:00 AM'], ['evening', '7 a.m.'], ['1:00 AM', 'morning'], ['22:15', '06:40'], ['12:00 midnight', '8:00 AM'], ['afternoon', 'early morning'], ['3:30 AM', 'morning'],
    ]) expect([before, after, days(before, after)]).toEqual([before, after, 1]);
    for (const [before, after] of [
        ['morning', 'afternoon'], ['10:00 AM', 'morning'], ['4:15 PM', '4:00 PM'], ['night', '1:00 AM'], ['3:30 AM', '4:15 AM'], ['11:00 PM', '12:00 midnight'], ['evening', 'midnight'], ['', 'morning'], ['night', ''], ['Friday', 'morning'], ['noon', '10:00 AM'], ['4:00 PM', '1:00 PM'], ['3:30 AM', 'dawn'],
    ]) expect([before, after, days(before, after)]).toEqual([before, after, 0]);
    expect(days('night', 'morning', 0)).toBe(0);
    expect(days('night', 'morning', 5)).toBe(1);
});

test('plausibleDayAdvance compares weekdays with the day of the scene', () => {
    const THURSDAY = 4;
    for (const [text, expected] of [
        ['Friday arrived grey. It was 6:04 in the morning.', 1],
        ['By six-thirty Friday morning the kitchen was warm.', 1],
        ['Saturday came. Nobody had counted Friday.', 1],
        // Thursday is the day the scene is on: it was counted already.
        ['Thursday arrived grey. Anna woke early.', 0],
        ['By six-thirty Thursday morning the kitchen was warm.', 0],
        ['It was still Wednesday evening in her head.', 0],
        ['The party is set for Friday evening.', 0],
        ['Thursday came, and three days later so did Sunday.', 3],
    ]) expect([text, plausibleDayAdvance(expected || 1, text, 'morning', 'morning', THURSDAY)]).toEqual([text, expected]);
    expect(plausibleDayAdvance(0, 'Friday arrived grey.', '', '', THURSDAY)).toBe(0);
});

test('isReply keeps counting replies that chat compression hid', () => {
    const chat = [{ is_user: true }, {}, { is_user: true }, { extra: {} }, { extra: { type: 'narrator' } }];
    expect(chat.filter(isReply)).toHaveLength(3);
    for (const m of chat) m.is_system = true;
    expect(chat.filter(isReply)).toHaveLength(3);
    for (const extra of [{ type: 'comment' }, { type: 'help' }, { tool_invocations: [] }]) expect(isReply({ is_system: true, extra })).toBe(false);
    expect(isReply(undefined)).toBe(false);
});

describe('temporary NPCs', () => {
    const temps = [{ id: 'marta_kowalski', name: 'Marta Kowalski', aliases: ['Inspector'], roleHint: '', personality: '', ideas: '' }];
    const ctx = context({ temps });
    test('are recognised by first name and alias, and are never cards or the player', () => {
        for (const name of ['Marta', 'inspector', 'Marta Kowalski:character', 'Marta:user']) {
            expect(scan([], [name], { ctx }).present).toEqual(['Marta Kowalski:npc']);
        }
        expect(scan(['Marta'], ['Marta Kowalski'], { ctx }).present).toEqual(['Marta Kowalski:npc']);
        expect(scan(['Marta Kowalski'], [], { ctx, left: ['Marta'] }).present).toEqual([]);
    });
    test('do not take names from the cast or the player', () => {
        const annas = context({ temps: [{ ...temps[0], name: 'Anna Kowalski' }] });
        expect(scan([], ['Anna'], { ctx: annas }).present).toEqual(['Anna Johansson:npc']);
        // The transcript only says "Anna", but this Anna is somebody else.
        expect(scan([], ['Anna Kowalski'], { ctx: annas, transcript: 'Anna nods.' }).present).toEqual(['Anna Kowalski:npc']);
        const player = context({ temps, userName: 'Marta' });
        expect(scan(['Marta:user'], ['Marta', 'Marta Kowalski'], { ctx: player }).present).toEqual(['Marta:user', 'Marta Kowalski:npc']);
    });
    test('known by one name do not absorb somebody with a surname, unless the scan made it up', () => {
        const single = context({ temps: [{ ...temps[0], name: 'Marta' }, { ...temps[0], id: 'the_guard', name: 'The Guard', aliases: [] }] });
        const told = { ctx: single, transcript: 'Marta Nowak waves at Marta.' };
        expect(scan(['Marta'], ['Marta Nowak'], told).present).toEqual(['Marta:npc', 'Marta Nowak:npc']);
        expect(scan(['Marta'], [], { ...told, left: ['Marta Nowak'] }).present).toEqual(['Marta:npc']);
        const madeUp = { ctx: single, transcript: 'Marta waves.' };
        expect(scan(['Marta'], ['Marta Nowak'], madeUp).present).toEqual(['Marta:npc']);
        expect(scan(['Marta'], [], { ...madeUp, left: ['Marta Nowak'] }).present).toEqual([]);
        expect(scan([], ['The Stranger'], madeUp).present).toEqual(['The Stranger:npc']);
    });
    test('leave when the scene moves on without them', () => {
        expect(scan(['Marta Kowalski', 'Anna Johansson'], [], { ctx, moved: true }).present).toEqual(['Anna Johansson:npc']);
    });
    test('are named in the scan prompt', () => {
        expect(castPromptLines(ctx).join()).toContain('Zoe Quinn, Marta Kowalski.');
    });
});
