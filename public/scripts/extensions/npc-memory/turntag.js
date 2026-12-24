/**
 * Turn-tag handling for the NPC Memory consumer (contract §7).
 *
 * The turn tag is consumer-owned: the extension injects an emit-instruction so
 * the model ends its reply with a machine-readable tag, then parses and strips
 * it. When the model emits nothing, an `inferred` tag is synthesized from §6
 * alias inference. All functions here are pure (no SillyTavern imports) so they
 * stay unit-testable.
 */

import { slugify } from './ids.js';

/** Matches one turn tag and captures its JSON body. Global for stripping. */
const TAG_RE = /<!--\s*npcmem:(\{[\s\S]*?\})\s*-->/g;

/** Current tag schema version (tracks the contract `schema`). */
export const TAG_VERSION = 1;

/**
 * Parse the turn tag from a message (contract §7.3 step 1; last match wins).
 * @param {string} text
 * @returns {object|null} normalized tag, or null when absent/malformed.
 */
export function parseTag(text) {
    const s = String(text ?? '');
    let m, last = null;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(s)) !== null) last = m[1];
    if (last === null) return null;
    try {
        const raw = JSON.parse(last);
        if (!raw || typeof raw !== 'object') return null;
        return normalizeTag(raw, raw.src ?? 'model');
    } catch {
        return null; // Malformed: caller treats as absent (never fatal).
    }
}

/** Normalize an arbitrary tag-ish object into the canonical shape. */
function normalizeTag(raw, src) {
    const arr = (v) => Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()) : [];
    const actors = arr(raw.actors);
    return {
        v: Number(raw.v) || TAG_VERSION,
        actors,
        // An explicit [] means nobody acted; a missing field means unknown.
        hasActors: Array.isArray(raw.actors),
        present: arr(raw.present).length ? arr(raw.present) : actors.slice(),
        withUser: typeof raw.withUser === 'boolean' ? raw.withUser : undefined,
        scene: typeof raw.scene === 'string' ? raw.scene : null,
        location: typeof raw.location === 'string' ? raw.location : '',
        src,
    };
}

/**
 * Remove every turn tag from a message (contract §7.3 step 2 / §7.4), tidying
 * any leftover trailing whitespace.
 * @param {string} text
 * @returns {string}
 */
export function stripTags(text) {
    return String(text ?? '').replace(TAG_RE, '').replace(/[ \t]+\n/g, '\n').replace(/\s+$/, '');
}

/** True if the text contains at least one turn tag. */
export function hasTag(text) {
    TAG_RE.lastIndex = 0;
    return TAG_RE.test(String(text ?? ''));
}

/** Comparison form of a name: trimmed, lowercased. */
const nameKey = (name) => String(name ?? '').trim().toLowerCase();

/**
 * Of the given records, the ones a name refers to. An exact `displayName`
 * outranks an alias, so a character called "Anna" keeps that name even when
 * another lists it as an alias. More than one result means the name is shared
 * (a family surname, a job title) and identifies nobody.
 * @param {string} key  A `nameKey()` value.
 * @param {Array<{displayName?: string, aliases?: string[]}>} records
 * @returns {Array<object>}
 */
function recordsNamed(key, records) {
    const byDisplayName = records.filter(r => nameKey(r.displayName) === key);
    if (byDisplayName.length > 0) return byDisplayName;
    return records.filter(r => (r.aliases ?? []).some(a => nameKey(a) === key));
}

/**
 * Resolve a speaker/display name to a manifest id (via displayName/aliases,
 * else the slug rule so it aligns with a manifest using the same name). A name
 * several NPCs share resolves to '' rather than to whichever is listed first.
 * The World-Forge Scene Tracker (`npcIdForName`) follows the same rule; keep
 * the two in step.
 * @param {string} name
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index
 * @returns {string} '' for an empty or shared name.
 */
export function resolveNameToId(name, index) {
    const key = nameKey(name);
    if (!key) return '';
    const matches = recordsNamed(key, [...(index?.byId?.values?.() ?? [])]);
    if (matches.length > 1) return '';
    return matches.length === 1 ? matches[0].id : slugify(name);
}

/**
 * Resolve the `actors` of an emitted tag to roster ids (contract §7.2): an id is
 * taken as is, a name goes through its displayName/aliases. When a manifest
 * backs the index, anyone it does not list is reported as unknown, so an
 * invented name cannot start a record of its own. A roster parsed from prose may
 * be incomplete, so there unlisted ids are kept.
 * @param {string[]} actors
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index
 * @returns {{ids: string[], unknown: string[]}}
 */
export function resolveActors(actors, index) {
    const ids = new Set();
    const unknown = [];
    for (const actor of actors) {
        const name = actor.trim();
        const id = index?.byId?.has?.(name) ? name : resolveNameToId(name, index);
        if (index?.byId?.has?.(id)) ids.add(id);
        else if (id && !index?.fromManifest) ids.add(id);
        else unknown.push(name);
    }
    return { ids: [...ids], unknown };
}

/**
 * Synthesize an `inferred` tag for a character message with no model tag
 * (contract §6 / §7.3 step 4). POV-independent: actors are read from the
 * speaker name when it is a known NPC, otherwise from NPC mentions in the text
 * (covers narrator/Director cards), and `withUser` is true when the persona is
 * named OR addressed in second person.
 *
 * @param {{name?: string, mes?: string}} message
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index
 * @param {string[]} personaAliases  All known {{user}} names/aliases.
 * @param {Set<string>|null} [presentIds]  Authoritative in-scene ids, when known
 *   (e.g. from the World-Forge Scene Tracker). Scopes prose-mention detection so
 *   an NPC merely referenced in narration (but not in the scene) isn't credited
 *   with acting. Null/empty ⇒ no restriction (full roster, prior behavior).
 * @returns {object} an inferred tag.
 */
export function inferTag(message, index, personaAliases, presentIds) {
    const text = String(message?.mes ?? '');

    // Actor(s): prefer the speaker if it's a known NPC; otherwise detect NPCs
    // mentioned in the prose (a narrator/Director card isn't itself an NPC).
    const speakerId = resolveNameToId(message?.name, index);
    let actors;
    if (index?.byId?.has?.(speakerId)) {
        actors = [speakerId];
    } else {
        actors = detectActorsInText(text, index, presentIds, personaAliases);
    }

    const withUser = aliasInText(text, personaAliases) || addressesUser(text);
    return {
        v: TAG_VERSION,
        actors,
        present: actors.slice(),
        withUser,
        scene: null,
        location: '',
        src: 'inferred',
    };
}

/** Escape a string for use as a literal inside a RegExp. */
function escapeRegex(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-word, case-insensitive test for a needle in the text. */
function wordInText(text, needle) {
    const n = String(needle ?? '').trim();
    if (!n) return false;
    // \b is unreliable around non-word edges; anchor on non-letter boundaries.
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRegex(n)}([^\\p{L}\\p{N}_]|$)`, 'iu');
    return re.test(text);
}

/** Second-person address detection (POV-independent withUser signal). */
const SECOND_PERSON_RE = /(^|[^\p{L}])(you|your|you're|youre|yours|yourself)([^\p{L}]|$)/iu;
function addressesUser(text) {
    return SECOND_PERSON_RE.test(String(text ?? ''));
}

/** Case-insensitive whole-word test for any persona alias in the text. */
function aliasInText(text, aliases) {
    for (const a of aliases ?? []) {
        const alias = String(a ?? '').trim();
        if (!alias || alias === '{{user}}') continue;
        if (wordInText(text, alias)) return true;
    }
    return false;
}

/**
 * Detect which roster NPCs are mentioned (by displayName or alias) in the text.
 * Used for actor inference when the speaker isn't itself an NPC.
 *
 * Names are matched longest first and each match is consumed, so the "Wilson"
 * in "Jerry Wilson" is not also read as another Wilson's alias. This runs over
 * the whole cast, before `presentIds` applies: an off-scene NPC's full name must
 * not be read as the shared surname of someone who is in the scene. A name that
 * still fits several eligible NPCs credits none of them.
 * @param {string} text
 * @param {import('./manifest-reader.js').NpcMemoryIndex} index
 * @param {Set<string>|null} [presentIds]  When given (non-empty), only NPCs in
 *   this set are eligible — a stray mention of an off-scene NPC's name (e.g. in
 *   flavor text or dialogue about them) must not credit them with acting.
 * @param {string[]} [personaAliases]  {{user}}'s names. They take part in the
 *   matching, since {{user}} may share a surname with an NPC, but are never
 *   returned.
 * @returns {string[]} matched NPC ids, in roster order.
 */
export function detectActorsInText(text, index, presentIds, personaAliases) {
    const cast = [...(index?.byId?.values?.() ?? [])];
    const persona = { aliases: personaAliases ?? [] };
    const everyone = [...cast, persona];
    const scoped = !!presentIds && presentIds.size > 0;
    const eligible = everyone.filter(r => r === persona || !scoped || presentIds.has(r.id));

    const names = new Set(everyone.flatMap(r => [r.displayName, ...(r.aliases ?? [])]).map(nameKey).filter(Boolean));
    const longestFirst = [...names].sort((a, b) => b.length - a.length);

    const found = new Set();
    let rest = String(text ?? '');
    for (const name of longestFirst) {
        const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegex(name)}(?![\\p{L}\\p{N}_])`, 'giu');
        const remaining = rest.replace(re, '\n'); // no name spans a line break
        if (remaining === rest) continue;
        rest = remaining;
        const matches = recordsNamed(name, eligible);
        if (matches.length === 1) found.add(matches[0]);
    }
    return cast.filter(r => found.has(r)).map(r => r.id);
}

/**
 * Build the emit-instruction injected into the prompt (contract §7 step 1).
 * The consumer supplies the authoritative id vocabulary; the model fills in the
 * per-turn judgment. The whole roster is always offered: the scene roster lags
 * behind the story, so limiting the ids to it would leave the model unable to
 * tag an NPC who has just walked in. It is given as a hint instead.
 * @param {string[]} inSceneIds   Ids last known to be in the scene (may be empty).
 * @param {string[]} allIds       Full roster ids.
 * @param {string[]} sceneIds     Known scene ids (may be empty).
 * @param {string} personaName    {{user}} display name.
 * @returns {string}
 */
export function buildEmitInstruction(inSceneIds, allIds, sceneIds, personaName) {
    const who = personaName || 'the user';
    const hint = inSceneIds?.length
        ? ` Last known in the scene (may be out of date): ${inSceneIds.join(', ')}.`
        : '';
    const sceneClause = sceneIds?.length
        ? ` "scene" must be one of: ${sceneIds.join(', ')} (or null).`
        : ' "scene" must be null.';
    return [
        'End your reply with exactly one line and nothing after it:',
        '<!--npcmem:{"v":1,"actors":["<id>"],"withUser":<true|false>,"scene":<"id"|null>}-->',
        `Valid NPC ids: ${allIds?.join(', ') || '(none)'}.${hint}` +
        ' "actors" = the NPC ids who acted this turn, not those only mentioned; [] if none did.' +
        ` "withUser" = whether ${who} took part this turn.${sceneClause}`,
    ].join('\n');
}
