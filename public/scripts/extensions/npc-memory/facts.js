/**
 * Reading summary-model replies (contract §9). DOM-free, so it is unit-tested
 * directly (tests/npc-memory-facts.test.js).
 */

/** Words a model uses to say "nothing" (compared without surrounding punctuation). */
const EMPTY_WORDS = /^(?:none|null|nil|undefined|nothing|n\/?a)$/i;

/** A Markdown code fence on its own line, with or without a language. */
const FENCE_LINE = /^\s*(?:```|~~~)\s*\w*\s*$/;

/** Text without the punctuation around it. */
const bare = text => text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

/** Longest line still taken for one fact; they are asked for as short lines. */
const MAX_FACT_LEN = 500;

/** Drop code-fence lines, keeping what they wrap. */
function stripFences(text) {
    return String(text ?? '').split('\n').filter(l => !FENCE_LINE.test(l)).join('\n').trim();
}

/** True when a parsed JSON value holds no string that says something. */
function isEmptyJson(value) {
    if (typeof value === 'string') return isEmptyReply(value);
    if (value && typeof value === 'object') return Object.values(value).every(isEmptyJson);
    return true;
}

/**
 * True when a reply carries no content: blank, punctuation only, a "nothing"
 * word (`NONE`, `null`, `N/A`), or JSON with nothing in it (`{}`,
 * `{"facts": []}`). Models in a JSON-biased mode send these instead of the
 * `NONE` they were asked for. A reply that opens with such a word on a line of
 * its own is empty too: what follows is commentary or a runaway model.
 * @param {string} text
 * @returns {boolean}
 */
export function isEmptyReply(text) {
    const s = stripFences(text);
    const words = bare(s);
    if (!words || EMPTY_WORDS.test(words)) return true;
    if (EMPTY_WORDS.test(bare(s.split('\n')[0]))) return true;
    if (!/^[{[]/.test(s)) return false;
    try {
        return isEmptyJson(JSON.parse(s));
    } catch {
        return false;
    }
}

/** The same stretch of words three times in a row, with or without punctuation between. */
const REPEATED_PHRASE = /(?<![\p{L}\p{N}])([\p{L}\p{N}].{10,200}?)(?:[\s\p{P}]+\1){2}(?![\p{L}\p{N}])/u;

/**
 * True when a model got stuck repeating itself.
 * @param {string} text
 * @returns {boolean}
 */
export function isLooping(text) {
    const s = String(text ?? '');
    if (REPEATED_PHRASE.test(s.toLowerCase())) return true;
    const counts = new Map();
    for (const sentence of s.toLowerCase().split(/[.!?。！？]+/)) {
        const key = sentence.trim();
        if (key.length < 12) continue; // "No. No. No." is dialogue
        counts.set(key, (counts.get(key) ?? 0) + 1);
        if (counts.get(key) >= 3) return true;
    }
    return false;
}

/**
 * True for a line no fact looks like: far too long, or a loop.
 * @param {string} text
 * @returns {boolean}
 */
export function isRunaway(text) {
    return String(text ?? '').length > MAX_FACT_LEN || isLooping(text);
}

/**
 * Sentence-ending punctuation, and quotes or brackets that may close after it.
 * Chinese and Japanese put no space after it; the full stop of "Mr." ends nothing.
 */
const SENTENCE_END = /[。！？]["'”’»)\]*_」』]*|(?<!\b(?:Mr|Mrs|Ms|Dr|St|Prof|Sr|Jr|vs|[A-Z]))[.!?…]["'”’»)\]*_]*(?=\s|$)/g;

/** Whether a text ends at the end of a sentence. */
export const endsCleanly = text => /[.!?…。！？]["'”’»)\]*_」』]*$/.test(String(text ?? '').trim());

/**
 * Drop the unfinished sentence a reply ends on when it ran out of tokens. A text
 * without any finished sentence is returned as it is.
 * @param {string} text
 * @returns {string}
 */
export function cutToSentence(text) {
    const s = String(text ?? '').trim();
    if (endsCleanly(s)) return s;
    const last = [...s.matchAll(SENTENCE_END)].pop();
    return last ? s.slice(0, last.index + last[0].length) : s;
}

/** What makes two lines the same: their words, not their case or punctuation. */
const lineKey = line => (line.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(' ');

/** The lines without repeats, and without a last line cut off while repeating an earlier one. */
export function uniqueLines(lines) {
    const seen = new Set();
    return lines.filter((line, i) => {
        const key = lineKey(line);
        if (seen.has(key)) return false;
        if (i === lines.length - 1 && key.length >= 8 && !endsCleanly(line) && [...seen].some(k => k.startsWith(key))) return false;
        seen.add(key);
        return true;
    });
}

/**
 * Parse an LLM list response into clean fact lines, without repeats, runaway
 * lines and a last line that was cut off. When a line comes up three times the
 * model was looping, so nothing from its first repeat on counts.
 * @param {string} text
 * @returns {string[]}
 */
export function parseFacts(text) {
    let lines = parseLines(text);
    const keys = lines.map(lineKey);
    const counts = new Map();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    const loop = keys.findIndex((key, i) => counts.get(key) >= 3 && keys.indexOf(key) < i);
    if (loop >= 0) lines = lines.slice(0, loop);
    // Only when the others are full sentences; some models never write the full stop.
    const cutOff = lines.length > 1 && !endsCleanly(lines.at(-1)) && lines.slice(0, -1).every(endsCleanly);
    if (cutOff) lines = lines.slice(0, -1);
    return uniqueLines(lines).filter(l => !isRunaway(l));
}

/**
 * Parse an LLM list response into clean lines.
 * @param {string} text
 * @returns {string[]}
 */
export function parseLines(text) {
    if (isEmptyReply(text)) return [];
    return stripFences(text).split('\n')
        .map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
        .filter(l => !isEmptyReply(l));
}
