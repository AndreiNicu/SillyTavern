/**
 * The parts of the World Info LLM Key Filter that need no DOM or app state: ranking
 * candidates, rendering them for the prompt, and reading the model's reply.
 * world-info.js gathers the context, sends the request and applies the result.
 */
import { describeUnreadableReply, parseLlmJson, stripReasoningBlocks } from './llm-json.js';

export const world_info_logic = {
    AND_ANY: 0,
    NOT_ALL: 1,
    NOT_ANY: 2,
    AND_ALL: 3,
};

/** How each secondary-key condition is worded in the candidate list. */
const LOGIC_LABELS = {
    [world_info_logic.AND_ANY]: 'needs ANY',
    [world_info_logic.AND_ALL]: 'needs ALL',
    [world_info_logic.NOT_ANY]: 'must have NONE',
    [world_info_logic.NOT_ALL]: 'must NOT have all',
};

/** Secondary lists at least this long are written once when several candidates share them. */
const SHARED_LIST_MIN_LENGTH = 60;

/**
 * Entry keys as they are matched: macros replaced, trimmed, blanks dropped.
 * @param {string[]|undefined} keys
 * @param {(key: string) => string} expand Macro substitution
 * @returns {string[]}
 */
export function expandKeys(keys, expand = String) {
    return (Array.isArray(keys) ? keys : []).map(k => String(expand(String(k ?? '')) ?? '').trim()).filter(Boolean);
}

/**
 * @param {object} entry
 * @returns {boolean} True if the entry's secondary keys are a condition for activating it
 */
function hasSecondaryKeys(entry) {
    return Boolean(entry.selective ?? true) && Array.isArray(entry.keysecondary) && entry.keysecondary.length > 0;
}

/**
 * Whether the text gives a reader the evidence to pick this entry: a primary key and, when the
 * secondary keys must be present, those too. Keys that must be absent are not evidence.
 * @param {object} entry
 * @param {(key: string) => boolean} matches Tests one expanded key against the text
 * @param {(key: string) => string} expand Macro substitution
 * @returns {boolean}
 */
export function hasKeyEvidence(entry, matches, expand = String) {
    if (!expandKeys(entry.key, expand).some(matches)) return false;
    if (!hasSecondaryKeys(entry)) return true;
    const secondary = expandKeys(entry.keysecondary, expand);
    switch (entry.selectiveLogic ?? world_info_logic.AND_ANY) {
        case world_info_logic.AND_ANY: return secondary.some(matches);
        case world_info_logic.AND_ALL: return secondary.every(matches);
        default: return true;
    }
}

/**
 * Whether the text rules this entry out by a secondary-key condition of the "must be absent" kind.
 * @param {object} entry
 * @param {(key: string) => boolean} matches Tests one expanded key against the text
 * @param {(key: string) => string} expand Macro substitution
 * @returns {boolean}
 */
export function isRuledOut(entry, matches, expand = String) {
    if (!hasSecondaryKeys(entry)) return false;
    const secondary = expandKeys(entry.keysecondary, expand);
    switch (entry.selectiveLogic) {
        case world_info_logic.NOT_ANY: return secondary.some(matches);
        case world_info_logic.NOT_ALL: return secondary.length > 0 && secondary.every(matches);
        default: return false;
    }
}

/** Lowercase, straighten curly quotes and collapse whitespace, so equal-looking text compares equal. */
function normalizeText(text) {
    return String(text ?? '').toLowerCase().replace(/[‘’ʼ]/g, '\'').replace(/[“”]/g, '"').replace(/\s+/g, ' ');
}

const WORD_CHAR = /[\p{L}\p{N}_]/u;

/**
 * @param {string} text Normalized text
 * @param {string} key Normalized key
 * @returns {0|1|2} 2 = found as a whole word or phrase, 1 = only inside a longer word, 0 = not found
 */
function findKey(text, key) {
    let found = 0;
    for (let i = text.indexOf(key); i !== -1; i = text.indexOf(key, i + 1)) {
        const before = text[i - 1] ?? '';
        const after = text[i + key.length] ?? '';
        if (!(WORD_CHAR.test(before) && WORD_CHAR.test(key[0])) && !(WORD_CHAR.test(after) && WORD_CHAR.test(key[key.length - 1]))) return 2;
        found = 1;
    }
    return /** @type {0|1} */ (found);
}

/**
 * True for a stem and its variant: an inflection ("kiss", "kissed"; "stop", "stopping") or a phrase
 * that starts with it ("Anna", "Anna Smith"), but not an unrelated longer word ("car", "carpet").
 */
function isVariant(stem, key) {
    if (stem.length < 3 || !key.startsWith(stem)) return false;
    const rest = key.slice(stem.length);
    if (!WORD_CHAR.test(rest[0] ?? '')) return true;
    return /^(?:e?s|e?d|ing)$/.test(rest) || (rest[0] === stem[stem.length - 1] && /^.(?:ed|ing)$/.test(rest));
}

/** Count keys, taking variants of one word as a single hit. */
function countConcepts(keys) {
    const stems = [];
    for (const key of [...new Set(keys)].sort((a, b) => a.length - b.length)) {
        if (!stems.some(stem => isVariant(stem, key))) stems.push(key);
    }
    return stems.length;
}

/**
 * Cut the candidates down to `cap`, keeping the ones most likely to be relevant. Entries with a
 * primary key in the text always outrank those with only secondary keys there, a whole-word match
 * outranks one inside a longer word, and both outrank an entry whose required secondary keys are missing. Secondary keys that must be absent count for nothing.
 * World Info order breaks ties.
 * @param {object[]} candidates Entries in World Info order
 * @param {(entry: object) => string} getText Text to look for an entry's keys in
 * @param {number} cap Entries to keep; 0 or less keeps all
 * @param {object} [options]
 * @param {(key: string) => string} [options.expand] Macro substitution
 * @param {(key: string) => RegExp|null} [options.parseRegex] Reads a "/regex/" key
 * @returns {object[]} The kept entries, still in World Info order
 */
export function shortlistCandidates(candidates, getText, cap, { expand = String, parseRegex = () => null } = {}) {
    if (!Number.isFinite(cap) || cap <= 0 || candidates.length <= cap) return candidates;

    /** @type {Map<string, string>} */
    const normalized = new Map();
    const scored = candidates.map((entry, index) => {
        const text = String(getText(entry) ?? '');
        if (!normalized.has(text)) normalized.set(text, normalizeText(text));
        const plain = normalized.get(text);

        const hits = keys => {
            const found = [];
            let whole = false;
            for (const key of expandKeys(keys, expand)) {
                const regex = parseRegex(key);
                const strength = regex ? (regex.test(text) ? 2 : 0) : findKey(plain, normalizeText(key));
                if (strength) found.push(normalizeText(key));
                if (strength === 2) whole = true;
            }
            return { count: countConcepts(found), whole, found: found.length };
        };

        const primary = hits(entry.key);
        const mustBeAbsent = [world_info_logic.NOT_ANY, world_info_logic.NOT_ALL].includes(entry.selectiveLogic);
        const required = hasSecondaryKeys(entry) && !mustBeAbsent ? expandKeys(entry.keysecondary, expand) : [];
        const secondary = hits(required);
        const needed = entry.selectiveLogic === world_info_logic.AND_ALL ? required.length : Math.min(required.length, 1);
        const matched = secondary.found >= needed ? (primary.whole ? 4 : 3) : 2;
        const tier = primary.count ? matched : (secondary.count ? 1 : 0);
        return { entry, index, tier, primary: primary.count, secondary: secondary.count };
    });

    scored.sort((a, b) => (b.tier - a.tier) || (b.primary - a.primary) || (b.secondary - a.secondary) || (a.index - b.index));
    return scored.slice(0, cap).sort((a, b) => a.index - b.index).map(s => s.entry);
}

/**
 * Write the numbered candidate list. Each secondary list is labelled with its condition, and a
 * long list shared by several entries is written once and referred to by name.
 * @param {object[]} entries
 * @param {object} [options]
 * @param {(key: string) => string} [options.expand] Macro substitution for keys
 * @param {(title: string) => string} [options.expandTitle] Macro substitution for titles
 * @param {(entry: object) => string} [options.getSnippet] Content snippet, '' for none
 * @returns {string}
 */
export function renderCandidates(entries, { expand = String, expandTitle = String, getSnippet = () => '' } = {}) {
    const list = keys => JSON.stringify(expandKeys(keys, expand).map(k => k.slice(0, k.startsWith('/') ? 120 : 40)));
    const secondaryLists = entries.map(entry => hasSecondaryKeys(entry) ? list(entry.keysecondary) : '[]');

    const uses = new Map();
    for (const text of secondaryLists) uses.set(text, (uses.get(text) ?? 0) + 1);
    const shared = new Map();
    for (const [text, count] of uses) {
        if (count > 1 && text.length >= SHARED_LIST_MIN_LENGTH) shared.set(text, `S${shared.size + 1}`);
    }

    const lines = entries.map((entry, i) => {
        const title = String(expandTitle(entry.comment || '') || expandKeys(entry.key, expand)[0] || `entry ${entry.uid}`).slice(0, 80);
        let line = `[${i}] ${title} — keys: ${list(entry.key)}`;
        const secondary = secondaryLists[i];
        if (secondary !== '[]') {
            const label = LOGIC_LABELS[entry.selectiveLogic ?? world_info_logic.AND_ANY] ?? LOGIC_LABELS[world_info_logic.AND_ANY];
            line += `, secondary (${label}): ${shared.get(secondary) ?? secondary}`;
        }
        const snippet = getSnippet(entry);
        if (snippet) line += `, content: ${JSON.stringify(snippet)}`;
        return line;
    });

    if (shared.size) {
        lines.unshift('Secondary key lists used by several entries:', ...[...shared].map(([text, name]) => `${name} = ${text}`), '');
    }
    return lines.join('\n');
}

/** "Final answer:" and the like, at the start of the line or of a sentence in it. */
const ANSWER_LABEL = /(?:^|[.!?;]\s)\W*(?:(?:the|my)\s+)?(?:final\s+)?(?:answer|output|result|selection)\W*$/i;
/** The start of an object that wraps the answer, as in {"indices": [0, 2]}. */
const ANSWER_WRAPPER = /^[\s*_`>]*\{?\s*"(?:indices|indexes|selected|selection|included?|relevant|entries|answer|output|results?)"\s*:\s*$/i;

/**
 * True when the reply holds several different number lists and the last one isn't clearly the answer,
 * as in "Keep [0], do not include [1]". An array alone on its line, wrapped in an object such as
 * {"indices": [1]}, or after a label such as "Final answer:", is clear.
 * @param {string} text
 * @returns {boolean}
 */
function isAmbiguous(text) {
    const arrays = [...text.matchAll(/\[[\s\d,"']*\]/g)];
    if (new Set(arrays.map(m => m[0].replace(/\s/g, ''))).size < 2) return false;
    const last = arrays[arrays.length - 1];
    const end = last.index + last[0].length;
    const before = text.slice(text.lastIndexOf('\n', last.index) + 1, last.index);
    const after = text.slice(end).split('\n')[0];
    return !(/^\W*$/.test(after) && (/^[\s*_`>]*$/.test(before) || ANSWER_LABEL.test(before) || ANSWER_WRAPPER.test(before)));
}

/** Consecutive indices that count as runaway counting, if they also cover half the candidates. */
const RUNAWAY_MIN_LENGTH = 25;

/**
 * True when a model has started counting instead of choosing, as in [0, 3, 10, 11, 12, …, 154].
 * Related entries sit next to each other in the list, so a long run alone is not enough.
 * @param {Set<number>} indices
 * @param {number} count Number of candidates sent
 * @returns {boolean}
 */
function isRunaway(indices, count) {
    const limit = Math.max(RUNAWAY_MIN_LENGTH, count / 2);
    let run = 0;
    for (let i = 0; i < count; i++) {
        run = indices.has(i) ? run + 1 : 0;
        if (run >= limit) return true;
    }
    return false;
}

/**
 * Read the selected indices out of a filter reply. Anything that isn't clearly a selection is
 * reported as unreadable, so the caller can fall back to keyword matching. An empty array is a
 * valid answer: nothing is relevant.
 * @param {string} text Raw reply
 * @param {number} count Number of candidates sent
 * @param {string} [reasoning] Reasoning the API returned separately
 * @returns {{ indices: number[], error: null } | { indices: null, error: string }}
 */
export function parseFilterReply(text, count, reasoning = '') {
    const fail = error => ({ indices: null, error });
    const answer = stripReasoningBlocks(text);

    let values;
    if (/^\d+(?:\s*,\s*\d+)*\.?$/.test(answer)) {
        values = answer.match(/\d+/g); // "1, 3" with the brackets left out
    } else {
        // The raw text, so that an answer after a <think> that was never closed is still found.
        const parsed = parseLlmJson(text, 'array');
        if (!parsed) return fail(describeUnreadableReply(text, reasoning));
        if (parsed.repaired === 'truncated') return fail('The reply was cut off before the list ended.');
        if (isAmbiguous(answer.includes('[') ? answer : String(text))) return fail('The reply contained several lists and no clear answer.');
        values = parsed.value;
    }

    const indices = new Set();
    for (const value of values) {
        const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
        if (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n < count) indices.add(n);
    }
    if (values.length && !indices.size) return fail('The reply listed no valid entry numbers.');
    if (isRunaway(indices, count)) return fail('The reply counted through the entries instead of choosing.');
    return { indices: [...indices], error: null };
}
