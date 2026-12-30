/**
 * Scene Tracker roster rules: who a scanned name refers to, which role they
 * have, and who is dropped after a scan. The world's [[NPC_MANIFEST]] decides
 * where it can (WORLD_FORGE_SYNC §6); the side LLM's guess is the fallback.
 * Pure (no SillyTavern imports) so it stays unit-testable.
 */

import { findTempNpc } from './temp-npcs.js';

/**
 * Absence grace: how many consecutive scans an NPC may go unlisted, without an
 * explicit departure, before being dropped. Guards against a quietly-present
 * character flickering out just because the last messages didn't name them.
 */
export const SCENE_ABSENCE_GRACE = 3;

/**
 * Whether a message is a character's reply. Hidden ones count: hiding sets
 * `is_system`, and chat compression would otherwise turn the auto-scan's count back.
 * @param {any} message
 * @returns {boolean}
 */
export function isReply(message) {
    if (!message || message.is_user) return false;
    if (!message.is_system) return true;
    const { type, tool_invocations } = message.extra ?? {};
    return !tool_invocations && (!type || type === 'narrator');
}

/** Names the side LLM may give the player instead of their real one. */
const GENERIC_USER_NAMES = ['user', '{{user}}', 'you'];

const STAT_FIELDS = ['health', 'condition', 'clothing', 'mood', 'lastLocation'];

/** Words that say nothing about which place a location text means. */
const LOCATION_FILLER = new Set(['the', 'a', 'an', 'at', 'in', 'on', 'of', 'and', 'by', 'near', 'to', 'from', 'inside', 'outside', 's']);

/** Rooms and buildings that every household has: "kitchen" alone does not say whose. */
const COMMON_PLACES = new Set(['house', 'home', 'apartment', 'flat', 'residence', 'place', 'room', 'kitchen', 'bedroom', 'bathroom', 'living', 'dining', 'hallway', 'hall', 'porch', 'garage', 'garden', 'yard', 'backyard', 'driveway', 'basement', 'attic', 'office', 'car', 'upstairs', 'downstairs', 'front', 'back', 'door', 'doorway', 'table']);

/** @typedef {{id: string, displayName: string, aliases: string[]}} CastRecord */
/**
 * @typedef {object} RosterContext
 * @property {CastRecord[]} npcs  Manifest cast; empty when the world ships none.
 * @property {Map<string, string>} ids  From `buildCastIds(npcs)`.
 * @property {import('./temp-npcs.js').TempNpc[]} [temps]  This chat's temporary NPCs.
 * @property {string} userName  The active persona's name.
 * @property {string[]} userAliases  `personas.user` name and aliases.
 * @property {string[]|null} ownCards  Names of the character cards that play
 *   themselves. null = unknown, so the scanned role is trusted.
 */

const nameKey = name => String(name ?? '').trim().toLowerCase();
const words = name => nameKey(name).split(/\s+/).filter(Boolean);
/** Words without the punctuation around them, for searching prose. */
const tokens = text => nameKey(text).match(/[\p{L}\p{N}]+/gu) ?? [];
/** Written like a name ("Kate"), not like a description ("the waitress", "Anna's friend"). */
const looksLikeName = text => /^\p{Lu}/u.test(String(text).trim()) && !/^(?:the|an?)\s|['’]s?\s/i.test(String(text).trim());

/**
 * Lookup of lowercased display name / alias → npc id. Display names outrank
 * aliases, and a name several npcs share maps to '' (it identifies nobody):
 * the same rule as npc-memory's `resolveNameToId`; keep the two in step.
 * @param {CastRecord[]} records
 * @returns {Map<string, string>}
 */
export function buildCastIds(records) {
    const collect = namesOf => {
        const ids = new Map();
        for (const r of records) {
            for (const n of namesOf(r)) {
                const key = nameKey(n);
                if (key) ids.set(key, ids.has(key) && ids.get(key) !== r.id ? '' : r.id);
            }
        }
        return ids;
    };
    return new Map([...collect(r => r.aliases), ...collect(r => [r.displayName])]);
}

/** True when the name is one the player is known by. */
function isUserName(name, ctx) {
    const key = nameKey(name);
    if (!key) return false;
    if (key === nameKey(ctx.userName)) return true;
    if (ctx.ids.get(key)) return false;
    if (GENERIC_USER_NAMES.includes(key)) return true;
    // Aliases like "the boy" describe the player but could be any extra.
    return ctx.userAliases.some(a => nameKey(a) === key && !/^\p{Ll}/u.test(String(a).trim()));
}

/**
 * The manifest record a name stands for, or null. Descriptive aliases ("the
 * waitress") are not enough: an extra in another diner matches them too. The
 * name must share a word with the display name, or be a nickname ("Kate") that
 * both the manifest and the scan write as a name.
 * @param {string} name
 * @param {RosterContext} ctx
 * @returns {CastRecord|null}
 */
function castRecordFor(name, ctx) {
    const id = ctx.ids.get(nameKey(name));
    const record = id ? ctx.npcs.find(r => r.id === id) : null;
    if (!record?.displayName) return null;
    const own = new Set(words(record.displayName));
    if (words(name).some(w => own.has(w))) return record;
    const nickname = looksLikeName(name) && record.aliases.some(a => nameKey(a) === nameKey(name) && looksLikeName(a));
    return nickname ? record : null;
}

/**
 * The temporary NPC a name stands for, or null. "Marta" is enough for Marta
 * Kowalski when she is the only one it fits.
 */
function tempNpcFor(name, ctx) {
    if (!ctx.temps?.length || isUserName(name, ctx)) return null;
    const key = nameKey(name);
    const found = findTempNpc(name, ctx.temps, ctx.ids);
    if (found || !key || ctx.ids.has(key)) return found;
    const longer = ctx.temps.filter(t => nameKey(t.name).startsWith(`${key} `));
    return longer.length === 1 ? longer[0] : null;
}

/**
 * The name somebody known is stored under, or undefined.
 *
 * With a transcript, the name comes from a scan. A full name the transcript never
 * uses was made up by the side LLM, so it falls back to the first name
 * ("Christine Whitmore" for Christine Johnson). A full name the story does use
 * stays its own person.
 */
function knownName(name, ctx, transcript = null) {
    const known = tempNpcFor(name, ctx)?.name ?? castRecordFor(name, ctx)?.displayName;
    if (known || transcript === null || ctx.ids.has(nameKey(name))) return known;
    const parts = words(name);
    // "Anna's mother" is somebody else, whether or not the text says so.
    if (parts.length < 2 || parts.some(w => /['’]s?$/.test(w))) return undefined;
    if (` ${tokens(transcript).join(' ')} `.includes(` ${tokens(name).join(' ')} `)) return undefined;
    // Only a temporary NPC's exact name: "the" must not find "The Guard".
    const temp = isUserName(parts[0], ctx) ? null : findTempNpc(parts[0], ctx.temps, ctx.ids);
    return temp?.name ?? castRecordFor(parts[0], ctx)?.displayName;
}

/** One name is the other plus more words ("Anna" / "Anna Larsson"), possessives excluded. */
function sameName(a, b) {
    const [x, y] = [nameKey(a), nameKey(b)];
    if (!x || !y) return false;
    const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
    return x === y || longer.startsWith(`${shorter} `);
}

/** Whether two roster names mean the same person. */
function samePerson(a, b, ctx) {
    const [userA, userB] = [isUserName(a, ctx), isUserName(b, ctx)];
    if (userA && userB) return true;
    const [castA, castB] = [castRecordFor(a, ctx), castRecordFor(b, ctx)];
    const [tempA, tempB] = [tempNpcFor(a, ctx), tempNpcFor(b, ctx)];
    if ((userA && (castB || tempB)) || (userB && (castA || tempA))) return false;
    if (tempA && tempB) return tempA === tempB;
    if (castA && castB) return castA.id === castB.id;
    // "Anna Smith" is not the known Anna, even when nobody gave her a surname.
    if (castA || castB || tempA || tempB) return false;
    return sameName(a, b);
}

/** The role of a scanned person: known facts first, the side LLM's guess last. */
function roleFor(name, guess, ctx) {
    if (isUserName(name, ctx)) return 'user';
    if (tempNpcFor(name, ctx)) return 'npc';
    // Covers a fuller name than the persona's ("Andrei Petrov").
    if (samePerson(ctx.userName, name, ctx)) return 'user';
    // A nickname the manifest doesn't list: believe the scan.
    if (guess === 'user' && !castRecordFor(name, ctx)) return 'user';
    // A card may be a variant of the person: "Anna Larsson (1998)".
    const isOwnCard = card => samePerson(card, name, ctx) || (words(name).length > 1 && nameKey(card).startsWith(`${nameKey(name)} `));
    if (ctx.ownCards) return ctx.ownCards.some(isOwnCard) ? 'character' : 'npc';
    return guess === 'character' ? 'character' : 'npc';
}

/**
 * Whether the scene moved somewhere else. Locations are free text the side LLM
 * rewords from scan to scan, so any shared significant word means the same place.
 * Only a room like "kitchen" in common is not enough when the two belong to
 * different people of the cast: "Wilson kitchen", "Johnson kitchen".
 * @param {string} before
 * @param {string} after
 * @param {RosterContext} [ctx]
 * @returns {boolean}
 */
export function locationChanged(before, after, ctx) {
    const significant = text => (String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
        .filter(w => !LOCATION_FILLER.has(w));
    const old = new Set(significant(before));
    const now = significant(after);
    if (!old.size || !now.length) return false;
    const shared = now.filter(w => old.has(w));
    if (!shared.length) return true;
    if (!ctx || shared.some(w => !COMMON_PLACES.has(w))) return false;
    const owners = place => ctx.npcs.filter(r => words(r.displayName).some(n => place.includes(n) || place.includes(`${n}s`)));
    const [oldOwners, newOwners] = [owners([...old]), owners(now)];
    return oldOwners.length > 0 && newOwners.length > 0 && !newOwners.some(r => oldOwners.includes(r));
}

/** The text's words in their own case ("Rose" is a person, "rose" is not), for finding whole names. */
const phrase = text => ` ${(String(text ?? '').match(/[\p{L}\p{N}]+/gu) ?? []).join(' ')} `;

/**
 * Whether the narration no scan has read names a known person who is not in the
 * scene, and whom the messages before it did not name.
 */
function namesNewcomer(present, newText, readText, ctx) {
    const [fresh, read] = [newText, readText].map(text => phrase(String(text ?? '').replace(SPEECH, ' ')));
    const people = [
        ...ctx.npcs.map(r => [r.displayName, [r.displayName, ...r.aliases].filter(n => ctx.ids.get(nameKey(n)) === r.id)]),
        ...(ctx.temps ?? []).map(t => [t.name, [t.name, ...(t.aliases ?? [])].filter(n => !ctx.ids.has(nameKey(n)))]),
    ];
    return people.some(([known, names]) => {
        const spoken = names.filter(n => looksLikeName(n) && !isUserName(n, ctx)).map(phrase).filter(n => n.trim());
        return spoken.some(n => fresh.includes(n)) && !spoken.some(n => read.includes(n))
            && !present.some(p => samePerson(p?.name, known, ctx));
    });
}

/**
 * Whether the automatic scan should run now. Every `interval` replies, but right
 * after the next reply when the list is probably out of date: somebody is one
 * scan away from being dropped (as after a move), or the story names a known
 * person who is not on it.
 * @param {object} state
 * @param {number} state.replies  Replies since the last scan.
 * @param {number} state.interval  The user's setting; 0 = off.
 * @param {object[]} state.present
 * @param {string} state.newText  The messages no scan has read.
 * @param {string} state.readText  The ones before them.
 * @param {RosterContext} ctx
 * @returns {boolean}
 */
export function scanDue({ replies, interval, present, newText, readText }, ctx) {
    if (!(interval > 0) || replies < 1) return false;
    if (replies >= interval) return true;
    return present.some(p => p?.role === 'npc' && (p.missesScans || 0) >= SCENE_ABSENCE_GRACE - 1)
        || namesNewcomer(present, newText, readText, ctx);
}

const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, couple: 2, few: 5, several: 7 };
const UNIT_DAYS = { day: 1, night: 1, week: 7, fortnight: 14, month: 31, year: 366 };
const AMOUNT = `(\\d{1,3}|${Object.keys(NUMBER_WORDS).join('|')})(?: of)?(?: more| long| full| whole)?[ -](${Object.keys(UNIT_DAYS).join('|')})s?`;
const TIME_SKIP = new RegExp(`\\b${AMOUNT} (?:later|after|pass|go by|went by|(?:(?:have|had|has) )?(?:passed|gone by))\\b|\\b(?:after|over the (?:next|following)) ${AMOUNT}\\b`, 'g');
/** "The next week was quiet", not "my exam is next week" or "sometime in the next month". */
const NEXT_UNIT = /(?<!\b(?:in|within|for) )\bthe (?:next|following) (week|month|year)\b/g;
/** People talk about other days far more often than they skip to them. */
const SPEECH = /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|(?<=^|[\s(*])['‘](?=\S)[^\n]*?[,.!?…—-]['’](?=[\s*)]|$)/gm;
const OVERNIGHT = /\b(?:next|following) (?:day|morning|afternoon|evening|night)\b/g;
/** A night that passed without one of the phrases above. Falling asleep is left out: the waking that follows would count again. */
const NEW_DAY = /\b(?:woke|(?<!\b(?:the|a|his|her|its|their) )wakes?|awoke|awakens?|awakened|(?<!\bhad\b[^.!?]{0,40})overnight(?! (?:bag|case|shift|train|bus|flight|guest))|dawn|daybreak|sunrise|first light|(?:a|the) new day|by morning|(?<!\b(?:can|could|will|would|must|should|to|wait|waits)\b[^.!?]{0,40})until morning|slept (?:until|till|through)|morning (?:comes|came|arrives|arrived|breaks|broke)|the night (?:passes|passed)|skip (?:ahead |forward )?to (?:tomorrow|morning))\b/;

const WEEKDAY = '(sunday|monday|tuesday|wednesday|thursday|friday|saturday)';
const WEEKDAYS = WEEKDAY.slice(1, -1).split('|');
/** "Sunday came in quiet": the story enters that day. */
const DAY_ARRIVES = new RegExp(`\\b${WEEKDAY}(?: (?:morning|afternoon|evening|night))? (?:arrive[sd]|comes|came|dawn(?:s|ed)|begins|began|breaks|broke|starts|started|opens|opened)\\b`, 'g');
/** "By six-thirty Thursday morning": which day it is, unless the text is planning or remembering. */
const DAY_NAMED = new RegExp(`(?<!\\b(?:for|until|till|before|since|next|last|this|that|every|each|had)\\b[^.!?]{0,20})\\b${WEEKDAY} (?:morning|afternoon|evening|night)\\b`, 'g');

/** "Dawn" as somebody's name: speaking, or capitalized inside a sentence. */
const DAWN_SPEAKS = /^Dawn\b[^:.\n]{0,30}:/m;
const DAWN_NAMED = /[\p{Ll},;] Dawn\b/u;

/** Hours the times of day cover; past midnight counts on from 24. */
const DAY_PARTS = [
    [/\b(?:midnight)\b/, 24, 24], [/\b(?:dawn|daybreak|sunrise)\b/, 4, 7], [/\bmorning\b/, 5, 11], [/\b(?:noon|midday)\b/, 12, 12],
    [/\bafternoon\b/, 13, 17], [/\b(?:evening|dusk|sunset)\b/, 18, 21], [/\b(?:night|tonight)\b/, 20, 28],
];

/** The earliest and latest hour a scene time ("4PM", "16:30", "late evening") can mean, or null. */
function hoursOf(time) {
    const text = String(time ?? '').toLowerCase();
    const clock = text.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*([ap])\.?m\b/) ?? text.match(/\b(\d{1,2}):(\d{2})\b/);
    if (clock && !clock[3] && clock[1] === '12' && text.includes('midnight')) return [24, 24];
    if (clock) {
        const hour = (clock[3] ? Number(clock[1]) % 12 + (clock[3] === 'p' ? 12 : 0) : Number(clock[1])) + Number(clock[2] ?? 0) / 60;
        return hour < 4 ? [hour + 24, hour + 24] : [hour, hour];
    }
    const part = DAY_PARTS.find(([word]) => word.test(text));
    return part ? [part[1], part[2]] : null;
}

/**
 * Whether the clock went back, as it does overnight: from the afternoon or later
 * to a morning. Two hours of slack, since the side LLM rewords times, and some
 * from the small hours on, so that 3:30 to 4:15 AM stays the same night.
 */
function clockWentBack(before, after) {
    const [from, to] = [hoursOf(before), hoursOf(after)];
    return !!from && !!to && from[0] >= 13 && to[0] < 12 && from[0] - to[1] >= 2 && to[0] + 24 - from[0] >= 1.5;
}

/**
 * How many days ahead of the scene the last weekday matching `pattern` is, 0 to 6.
 * Null when there is none or the scene's own weekday isn't known.
 */
function daysAhead(text, pattern, weekday) {
    const named = [...text.matchAll(pattern)].pop();
    return named && weekday >= 0 ? (WEEKDAYS.indexOf(named[1]) - weekday + 7) % 7 : null;
}

/**
 * Whether the narration names a later weekday. Up to three days ahead, since the
 * counter may have missed one; further is more likely a day gone by.
 * @returns {boolean|null} null when it says that the scene's day only begins now,
 *   so that day is counted already.
 */
function weekdayMoved(text, weekday) {
    const arrived = daysAhead(text, DAY_ARRIVES, weekday);
    if (arrived === 0) return null;
    if (arrived === null && text.search(DAY_ARRIVES) >= 0) return true;
    return [arrived, daysAhead(text, DAY_NAMED, weekday)].some(n => n >= 1 && n <= 3);
}

/**
 * How many days to add for a scan. Small side LLMs report a day on an ordinary
 * afternoon and several on a morning walk, so the claim needs support: a skip of
 * that length in the narration, or for a single day someone waking up, a later
 * weekday or the scene's clock going back. The phrases are English; the clock works for any
 * language the side LLM reports in English times.
 * @param {any} claimed  The side LLM's `dayAdvance`.
 * @param {string} newText  The messages no earlier scan has read.
 * @param {string} [timeBefore]  The scene's time before this scan, '' when it belongs to another day.
 * @param {string} [timeAfter]  The time this scan reports.
 * @param {number} [weekday]  The scene's weekday before this scan (0 = Sunday), -1 when unknown.
 * @returns {number}
 */
export function plausibleDayAdvance(claimed, newText, timeBefore = '', timeAfter = '', weekday = -1) {
    const days = Math.round(Number(claimed));
    if (!Number.isFinite(days) || days <= 0 || !String(newText ?? '').trim()) return 0;
    let narration = String(newText).replace(SPEECH, '"');
    if (DAWN_SPEAKS.test(narration) || DAWN_NAMED.test(narration)) narration = narration.replace(/\bDawn\b/g, '');
    const text = narration.toLowerCase().replace(/\s+/g, ' ');
    let stated = [...text.matchAll(OVERNIGHT)].length;
    for (const [, unit] of text.matchAll(NEXT_UNIT)) stated += UNIT_DAYS[unit];
    for (const [, n1, unit1, n2, unit2] of text.matchAll(TIME_SKIP)) {
        const amount = n1 ?? n2;
        stated += (NUMBER_WORDS[amount] ?? Number(amount)) * UNIT_DAYS[unit1 ?? unit2];
    }
    if (!stated) {
        const moved = weekdayMoved(text, weekday);
        if (moved || (moved !== null && (NEW_DAY.test(text) || clockWentBack(timeBefore, timeAfter)))) stated = 1;
    }
    return Math.min(days, stated);
}

/**
 * Update a scene's scan position after scanned messages were deleted or swiped.
 *
 * When the last scan read one of them, the days it added may have come from
 * there: they are taken back, and the time with them (unless the user changed
 * the day since), and the next scan reads that stretch again. Older ones were settled by earlier scans;
 * deleting those only moves the position along.
 * @param {{day: number, time?: string, timeDay?: number, scannedTo: number, lastScan: {from: number, day: number, added: number, time?: string, before?: {time: string, timeDay: number}}|null}} scene  Mutated in place.
 * @param {number[]} indexes  Where the messages were in the chat.
 * @param {boolean} deleted  Whether they are gone, rather than replaced.
 * @returns {boolean} whether anything changed.
 */
export function forgetScanned(scene, indexes, deleted) {
    const before = position => indexes.filter(i => i < position).length;
    const count = before(scene.scannedTo);
    if (!count) return false;
    const last = scene.lastScan;
    const reread = !!last && count > before(last.from);
    if (!reread && !deleted) return false;
    if (reread) {
        if (scene.day === last.day) {
            scene.day -= last.added;
            // Otherwise the clock would no longer show the night on the next reading.
            if (last.before && scene.time === last.time) Object.assign(scene, last.before);
        }
        scene.scannedTo = last.from;
        scene.lastScan = null;
    }
    if (deleted) {
        scene.scannedTo -= before(scene.scannedTo);
        if (scene.lastScan) scene.lastScan.from -= before(scene.lastScan.from);
    }
    return true;
}

/**
 * Prompt lines naming the player and the world's cast, so the side LLM uses
 * their real names. Empty when neither is known.
 * @param {RosterContext} ctx
 * @returns {string[]}
 */
export function castPromptLines(ctx) {
    const lines = [];
    if (nameKey(ctx.userName)) lines.push(`The user is "${ctx.userName.trim()}" (role "user").`);
    const names = [...new Set([...ctx.npcs.map(r => r.displayName), ...(ctx.temps ?? []).map(t => t.name)].filter(Boolean))];
    if (names.length) {
        lines.push(
            `Known characters of this world: ${names.join(', ')}.`,
            'When the transcript means one of them, write the name exactly as in this list. Name anyone else as the transcript does,',
            'and never give them a surname it does not mention. Being on this list does not mean they are in the scene.',
        );
    }
    return lines;
}

/**
 * Merge one scan into the scene's `present` list and drop whoever is gone.
 *
 * - Known names are stored as the manifest or the temporary NPC's profile writes them, including rows already
 *   there under a shorter name.
 * - "left" drops a person at once; the player is never removed.
 * - An unlisted NPC is dropped after SCENE_ABSENCE_GRACE scans. When the scene
 *   moved, an unlisted extra (someone outside the cast) is dropped at once; a
 *   cast member gets one more scan, since a quiet companion may have come along.
 * - A reply cut off by the token budget (`partial`) only lists the people it got
 *   to, so nobody's absence from it counts.
 *
 * @param {{present: object[]}} scene  Mutated in place.
 * @param {{present?: any, left?: any}} parsed  The side LLM's reply.
 * @param {RosterContext} ctx
 * @param {{transcript?: string, moved?: boolean, partial?: boolean}} [options]
 * @returns {{removed: number, renamed: [string, string][]}}
 */
export function applyScanToRoster(scene, parsed, ctx, { transcript = '', moved = false, partial = false } = {}) {
    /** @type {[string, string][]} */
    const renamed = [];

    /** @type {object[]} */
    const rows = [];
    for (const person of scene.present) {
        if (!person) continue;
        const known = isUserName(person.name, ctx)
            ? (GENERIC_USER_NAMES.includes(nameKey(person.name)) && ctx.userName)
            : knownName(person.name, ctx);
        if (known && person.name !== known) {
            renamed.push([person.name, known]);
            person.name = known;
        }
        const twin = rows.find(p => p.name === person.name);
        if (!twin) { rows.push(person); continue; }
        twin.missesScans = Math.min(twin.missesScans || 0, person.missesScans || 0);
        for (const field of STAT_FIELDS) if (!twin[field] && person[field]) twin[field] = person[field];
    }

    const seen = new Set();
    for (const raw of Array.isArray(parsed.present) ? parsed.present : []) {
        const scanned = String(raw?.name ?? '').trim();
        if (!scanned) continue;
        let name = scanned;
        if (isUserName(scanned, ctx)) {
            if (GENERIC_USER_NAMES.includes(nameKey(scanned))) name = ctx.userName || scanned;
        } else {
            name = knownName(scanned, ctx, transcript) ?? scanned;
        }

        let person = rows.find(p => samePerson(p.name, name, ctx));
        if (!person) {
            person = { name };
            rows.push(person);
            if (name !== scanned) renamed.push([scanned, name]);
        }
        person.role = roleFor(person.name, raw.role, ctx);
        seen.add(person);
        if (person.role === 'user') continue;
        for (const field of STAT_FIELDS) {
            const value = String(raw[field] ?? '').trim();
            if (value) person[field] = value;
        }
    }

    const left = (Array.isArray(parsed.left) ? parsed.left : [])
        .map(n => String(n ?? '').trim())
        .filter(Boolean)
        .map(n => (isUserName(n, ctx) ? n : knownName(n, ctx, transcript) ?? n));

    const kept = rows.filter(person => {
        // Unlisted rows may carry a wrong role from an earlier scan, and a wrong
        // "character" or "user" would never expire.
        person.role = roleFor(person.name, person.role, ctx);
        if (person.role === 'user') return true;
        if (left.some(n => samePerson(n, person.name, ctx))) return false;
        if (seen.has(person)) { person.missesScans = 0; return true; }
        if (partial) return true;
        // Main characters stay: their absence is far more likely to be a lull.
        if (person.role !== 'npc') return true;
        // Without a manifest there is no telling extras from cast.
        if (moved && ctx.npcs.length && !castRecordFor(person.name, ctx)) return false;
        person.missesScans = (person.missesScans || 0) + 1;
        if (moved) person.missesScans = Math.max(person.missesScans, SCENE_ABSENCE_GRACE - 1);
        return person.missesScans < SCENE_ABSENCE_GRACE;
    });
    const removed = rows.length - kept.length;
    scene.present = kept;
    return { removed, renamed };
}
