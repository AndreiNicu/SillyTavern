/**
 * Temporary NPCs: supporting characters the user adds to one chat, with a short
 * profile instead of a lorebook entry. Stored in the scene record as `tempNpcs`,
 * apart from `present`, so they can leave the scene and come back.
 * npc-memory reads the same list (its `temp-npcs.js`); keep the name rules in step.
 * Pure (no SillyTavern imports) so it stays unit-testable.
 */

import { slugify } from '../npc-memory/ids.js';
import { detectActorsInText } from '../npc-memory/turntag.js';

/** Longest text per field, so a profile stays lighter than a lorebook entry. */
export const TEMP_NPC_LIMITS = { name: 60, age: 30, roleHint: 60, personality: 180, voice: 160, ideas: 220 };
export const MAX_TEMP_NPCS = 24;
const MAX_ALIASES = 6;
/** Names that mean the player, or nobody in particular. */
const GENERIC_NAMES = ['user', 'you', 'char', '{{user}}', '{{char}}'];

/**
 * @typedef {object} TempNpc
 * @property {string} id  Assigned once and kept when the name changes: memories are stored under it.
 * @property {string} name
 * @property {string[]} aliases
 * @property {string} age  Free text: "54", "late forties".
 * @property {string} roleHint
 * @property {string} personality
 * @property {string} voice  How they talk.
 * @property {string} ideas
 * @property {true} [inCast]  Part of the cast: the model also gets the profile when they are only mentioned.
 */
/**
 * @typedef {object} TakenNames  Names a temporary NPC cannot have.
 * @property {{id: string, displayName: string, aliases: string[]}[]} npcs  The world's cast.
 * @property {(string|undefined)[]} userNames
 * @property {string[]} cardNames  Characters with a card of their own in this chat.
 */

const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
const nameKey = name => oneLine(name).toLowerCase();

/**
 * Profile text as it may enter the prompt. Imported text can come from anywhere,
 * so tags (it sits inside `<scene_state>`) and macros other than the names go.
 */
function cleanText(value, max) {
    return oneLine(value)
        .replace(/[<>]/g, '')
        .replace(/\{\{(user|char)\}\}|\{+/gi, (_, name) => (name ? `{{${name}}}` : '{'))
        .slice(0, max)
        .trim();
}

/** An array, or text with commas. */
const aliasList = value => (Array.isArray(value) ? value : String(value ?? '').split(','));

/** The user-written fields of a temporary NPC, cleaned and shortened. */
function cleanFields(raw) {
    const fields = {
        name: cleanText(raw?.name, TEMP_NPC_LIMITS.name),
        age: cleanText(raw?.age, TEMP_NPC_LIMITS.age),
        roleHint: cleanText(raw?.roleHint, TEMP_NPC_LIMITS.roleHint),
        personality: cleanText(raw?.personality, TEMP_NPC_LIMITS.personality),
        voice: cleanText(raw?.voice, TEMP_NPC_LIMITS.voice),
        ideas: cleanText(raw?.ideas, TEMP_NPC_LIMITS.ideas),
    };
    const seen = new Set(['', nameKey(fields.name)]);
    const aliases = aliasList(raw?.aliases).map(a => cleanText(a, TEMP_NPC_LIMITS.name))
        .filter(a => !seen.has(nameKey(a)) && seen.add(nameKey(a)))
        .slice(0, MAX_ALIASES);
    return { ...fields, aliases };
}

/**
 * A new id: the name's slug, as for the world's cast. A name without one (not in
 * Latin letters), or whose slug is in use, gets a hash of the name, so removing
 * somebody and adding them again finds their memories. A number follows when
 * somebody since renamed still has that id.
 */
function newId(name, list) {
    const slug = slugify(name);
    if (slug && !list.some(t => t.id === slug)) return slug;
    let hash = 0;
    for (const c of nameKey(name)) hash = (Math.imul(hash, 31) + (c.codePointAt(0) ?? 0)) >>> 0;
    const base = `temp_${hash.toString(36)}`;
    let id = base;
    for (let n = 2; list.some(t => t.id === id); n++) id = `${base}_${n}`;
    return id;
}

/**
 * Repair the stored list in place, keeping the objects the UI refers to.
 * @param {any[]} list
 */
export function normalizeTempNpcs(list) {
    for (let i = 0; i < list.length; i++) {
        const npc = list[i];
        const fields = npc && typeof npc === 'object' ? cleanFields(npc) : null;
        const before = list.slice(0, i);
        const id = fields?.name ? slugify(npc.id) || newId(fields.name, before) : '';
        if (!fields || !id || i >= MAX_TEMP_NPCS || before.some(t => t.id === id)) { list.splice(i--, 1); continue; }
        Object.assign(npc, fields, { id });
        if (npc.inCast !== true) delete npc.inCast;
    }
}

/**
 * The temporary NPC a name stands for, or null. A name the world's cast uses is
 * theirs, and an alias several temporary NPCs share identifies nobody.
 * @param {string} name
 * @param {TempNpc[]} [list]
 * @param {Map<string, string>} [castIds]  From `buildCastIds`.
 * @returns {TempNpc|null}
 */
export function findTempNpc(name, list = [], castIds = new Map()) {
    const key = nameKey(name);
    if (!key || castIds.has(key)) return null;
    const named = list.find(t => nameKey(t.name) === key);
    if (named) return named;
    const matches = list.filter(t => t.aliases.some(a => nameKey(a) === key));
    return matches.length === 1 ? matches[0] : null;
}

/**
 * The temporary NPC saved under exactly this name, as typed or imported.
 * @param {any} name
 * @param {TempNpc[]} list
 * @returns {TempNpc|undefined}
 */
export function savedTempNpc(name, list) {
    const key = nameKey(cleanText(name, TEMP_NPC_LIMITS.name));
    return list.find(t => nameKey(t.name) === key);
}

/** Why a name cannot be used, or ''. */
function nameProblem(name, taken) {
    const key = nameKey(name);
    if (GENERIC_NAMES.includes(key)) return `"${name}" could mean anybody.`;
    if (taken.userNames.some(n => nameKey(n) === key)) return `"${name}" is a name of the player.`;
    if (taken.cardNames.some(n => nameKey(n) === key)) return `"${name}" has a character card in this chat.`;
    const owner = taken.npcs.find(r => [r.displayName, ...r.aliases].some(n => nameKey(n) === key));
    return owner ? `"${name}" is a name of ${owner.displayName}, who belongs to this world.` : '';
}

/**
 * Add a temporary NPC to the list, or change the one with the given id.
 * @param {TempNpc[]} list  Mutated in place.
 * @param {any} raw  The fields as typed or imported.
 * @param {TakenNames} taken
 * @param {string} [id]  Whom to change; '' adds somebody new.
 * @returns {{npc?: TempNpc, error?: string, notes: string[]}}
 */
export function saveTempNpc(list, raw, taken, id = '') {
    const fields = cleanFields(raw);
    const existing = id ? list.find(t => t.id === id) : undefined;
    const fail = error => ({ error, notes: [] });
    if (!/[\p{L}\p{N}]/u.test(fields.name)) return fail('Give the NPC a name.');
    if (id && !existing) return fail('This temporary NPC no longer exists.');
    if (!existing && list.length >= MAX_TEMP_NPCS) return fail(`A chat can have ${MAX_TEMP_NPCS} temporary NPCs. Remove one first.`);
    const problem = nameProblem(fields.name, taken);
    if (problem) return fail(problem);
    if (list.some(t => t !== existing && nameKey(t.name) === nameKey(fields.name))) return fail(`"${fields.name}" is already saved.`);
    const newcomer = existing ? '' : newId(fields.name, list);
    // "Mr Black" next to the cast's "Mr. Black": memory could not tell them apart.
    const twin = taken.npcs.find(r => r.id === newcomer);
    if (twin) return fail(`"${fields.name}" is too close to ${twin.displayName}, who belongs to this world.`);

    const notes = [];
    if (Object.entries(TEMP_NPC_LIMITS).some(([key, max]) => oneLine(raw?.[key]).length > max)) notes.push('Long text was shortened.');
    const refused = fields.aliases.filter(a => nameProblem(a, taken));
    if (refused.length) notes.push(`Left out, already taken: ${refused.join(', ')}.`);
    fields.aliases = fields.aliases.filter(a => !refused.includes(a));

    const npc = Object.assign(existing ?? { id: newcomer }, fields);
    // Left out by the form and by imports, which keeps it as it is.
    if (raw?.inCast === true) npc.inCast = true;
    else if (raw?.inCast === false) delete npc.inCast;
    if (!existing) list.push(npc);
    return { npc, notes };
}

/** Field names an import may use. */
const IMPORT_KEYS = {
    name: 'name', age: 'age', role: 'roleHint', rolehint: 'roleHint', personality: 'personality',
    voice: 'voice', speech: 'voice',
    ideas: 'ideas', idea: 'ideas', goals: 'ideas', aliases: 'aliases', alias: 'aliases',
};

/**
 * Read pasted NPCs: a JSON object or array, or lines such as "Name: Marta", where
 * each "Name:" starts another person.
 * @param {string} text
 * @returns {{items: object[], error?: string}}
 */
export function parseTempNpcImport(text) {
    const source = String(text ?? '').trim().replace(/^```\w*\s*|\s*```$/g, '');
    const renamed = raw => Object.fromEntries(Object.entries(raw)
        .filter(([key]) => Object.hasOwn(IMPORT_KEYS, key.toLowerCase()))
        .map(([key, value]) => {
            const field = IMPORT_KEYS[key.toLowerCase()];
            return [field, Array.isArray(value) && field !== 'aliases' ? value.join('; ') : value];
        }));

    /** @type {any[]} */
    let items = [];
    if (/^[[{]/.test(source)) {
        try {
            const data = JSON.parse(source);
            const list = Array.isArray(data) ? data : Array.isArray(data.tempNpcs) ? data.tempNpcs : [data];
            items = list.filter(raw => raw && typeof raw === 'object').map(renamed);
        } catch {
            return { items: [], error: 'This is not valid JSON.' };
        }
    } else {
        let field = '';
        for (const line of source.split(/\r?\n/)) {
            const [, key, value] = line.match(/^[\s*-]*(\w+)[\s*]*:[\s*]*(.*)$/) ?? [];
            if (key && Object.hasOwn(IMPORT_KEYS, key.toLowerCase())) {
                field = IMPORT_KEYS[key.toLowerCase()];
                if (field === 'name') items.push({});
                if (items.length) items.at(-1)[field] = value;
            } else if (field && items.length && line.trim()) {
                items.at(-1)[field] += ` ${line.trim()}`;
            }
        }
    }
    items = items.filter(item => oneLine(item.name));
    return items.length ? { items } : { items, error: 'No NPC found. Each one needs at least a name.' };
}

/** The fields a suggestion can fill, with what the model is told about each. */
const SUGGEST_FIELDS = {
    name: 'a name that fits the people and places in the transcript',
    age: 'a number or a short phrase. Use what the transcript says or clearly shows; otherwise choose an adult age',
    roleHint: 'what they are, e.g. "building inspector"',
    personality: 'two or three traits that show in how they act',
    voice: 'how they talk: sentence length, choice of words, one habit of conversation. No accent spelling, no catchphrase',
    ideas: 'what they want for themselves right now, and one thing they may do about it',
};

/** Whether a form has an empty field that a suggestion could fill. */
export const hasFieldsToSuggest = known => Object.keys(SUGGEST_FIELDS).some(key => !oneLine(known[key]));

/**
 * The prompt that asks for a profile of one supporting character.
 * @param {object} options
 * @param {Record<string, any>} options.known  The form as filled in so far.
 * @param {TempNpc[]} options.others  The other temporary NPCs of this chat.
 * @param {string[]} options.castNames  The world's cast and characters with a card.
 * @param {string} options.userName
 * @param {string} options.location
 * @param {string} options.transcript
 * @returns {string}
 */
export function tempNpcSuggestPrompt({ known, others, castNames, userName, location, transcript }) {
    const given = Object.keys(SUGGEST_FIELDS).filter(key => oneLine(known[key]));
    const voices = others.filter(t => t.voice).map(t => `- ${t.name}: ${t.voice}`);
    const names = [...new Set([...castNames, ...others.map(t => t.name)].map(oneLine).filter(Boolean))];
    return [
        'You are writing a short profile of ONE minor supporting character for a roleplay/story.',
        given.length
            ? 'Already decided. Repeat these as they are, and make the rest fit them:'
            : 'Nothing is decided yet. Invent somebody who could plausibly turn up in this scene.',
        ...given.map(key => `- "${key}": ${oneLine(known[key])}`),
        '',
        'Fields:',
        ...Object.entries(SUGGEST_FIELDS).map(([key, about]) => `- "${key}": ${about}. At most ${TEMP_NPC_LIMITS[key]} characters.`),
        '',
        'Rules:',
        '- If the transcript already shows this person, stay true to it. Never contradict it.',
        '- They have a life of their own: their aims do not revolve around the player, and they need not be helpful.',
        '- They know only what somebody in their place would know. No secrets of other characters.',
        '- Keep them minor: no hidden past, no special destiny.',
        `- Never state what the player${oneLine(userName) ? ` (${oneLine(userName)})` : ''} does, thinks or feels.`,
        '- Nothing romantic or sexual about anybody under 18.',
        '- Write in the language of the transcript.',
        ...(names.length ? ['', `Other characters, who are not this person: ${names.join(', ')}.`] : []),
        ...(voices.length ? ['', 'Voices in use. This one must be clearly different:', ...voices] : []),
        ...(oneLine(location) ? ['', `Current location: ${oneLine(location)}`] : []),
        '',
        'RECENT MESSAGES (oldest → newest):',
        transcript,
        '',
        'Reply with ONLY a JSON object of this exact shape:',
        `{${Object.keys(SUGGEST_FIELDS).map(key => `"${key}": "..."`).join(', ')}}`,
    ].join('\n');
}

/** Text within the limit, cut between words. */
function fitText(value, max) {
    const text = cleanText(value, Infinity);
    return text.length <= max ? text : text.slice(0, max + 1).replace(/\s+\S*$/, '').slice(0, max);
}

/**
 * What a suggestion adds to the form: only fields left empty, so nothing typed is replaced.
 * @param {Record<string, any>} known  The form as filled in so far.
 * @param {any} reply  The model's JSON object.
 * @returns {Record<string, string>}
 */
export function suggestedFields(known, reply) {
    return Object.fromEntries(Object.keys(SUGGEST_FIELDS)
        .filter(key => !oneLine(known[key]) && ['string', 'number'].includes(typeof reply?.[key]))
        .map(key => [key, fitText(reply[key], TEMP_NPC_LIMITS[key])])
        .filter(([, text]) => text));
}

/** One prompt line per NPC who has a profile. */
function profileLines(npcs) {
    const lines = [];
    for (const npc of npcs) {
        const who = [npc.roleHint, npc.age && `age ${npc.age}`].filter(Boolean).join(', ');
        const about = [
            npc.personality && `Personality: ${npc.personality}`,
            npc.voice && `Voice: ${npc.voice}`,
            npc.ideas && `Ideas: ${npc.ideas}`,
        ].filter(Boolean).join('; ');
        if (about || who) lines.push(`- ${npc.name}${who ? ` (${who})` : ''}${about ? `: ${about}` : ''}`);
    }
    return lines;
}

/**
 * Prompt lines with the profiles of the temporary NPCs among the given people.
 * @param {{name: string}[]} people  Who is in the scene.
 * @param {TempNpc[]} list
 * @param {Map<string, string>} [castIds]
 * @returns {string[]} empty when nobody has a profile.
 */
export function tempNpcLines(people, list, castIds) {
    const here = new Set(people.map(p => findTempNpc(p.name, list, castIds)).filter(Boolean));
    const lines = profileLines(here);
    return lines.length ? ['Supporting characters (minor roles, lighter than the main cast):', ...lines] : [];
}

/**
 * The prompt block with the profiles of the cast's temporary NPCs who are named
 * in the text but not in the scene. Names count as in `findTempNpc`, and the
 * player's never stand for an NPC.
 * @param {string} text  From npc-memory's `mentionText`.
 * @param {TempNpc[]} list
 * @param {object} context
 * @param {{name: string}[]} context.people  Who is in the scene, without the player.
 * @param {{id: string, displayName: string, aliases: string[]}[]} context.npcs  The world's cast.
 * @param {Map<string, string>} context.castIds  From `buildCastIds(npcs)`.
 * @param {(string|undefined)[]} context.userNames
 * @returns {string} '' when there is nobody to describe.
 */
export function mentionedTempNpcBlock(text, list, { people, npcs, castIds, userNames }) {
    const here = new Set(people.map(p => findTempNpc(p.name, list, castIds)));
    const candidates = list.filter(t => t.inCast && !here.has(t));
    if (!candidates.length) return '';
    const players = new Set(userNames.map(nameKey));
    const isTheirs = (name, npc) => findTempNpc(name, list, castIds) === npc && !players.has(nameKey(name));
    // Everybody takes part in the search, so that "Marta" in "Marta Lund" is not read as another Marta.
    const byId = new Map(npcs.map(r => [`cast:${r.id}`, { ...r, id: `cast:${r.id}` }]));
    for (const npc of list) {
        byId.set(npc.id, { id: npc.id, aliases: [npc.name, ...npc.aliases].filter(name => isTheirs(name, npc)) });
    }
    const named = new Set(detectActorsInText(text, /** @type {any} */ ({ byId }), null, userNames.map(oneLine)));
    const lines = profileLines(candidates.filter(t => named.has(t.id)));
    if (!lines.length) return '';
    return [
        '<mentioned_characters>',
        'Supporting characters who were mentioned but are not in the scene. Use this when others speak or think of them, or reach them from afar. Do not write them as present unless the story brings them in:',
        ...lines,
        '</mentioned_characters>',
    ].join('\n');
}
