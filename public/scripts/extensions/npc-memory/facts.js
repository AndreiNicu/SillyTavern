/**
 * Reading summary-model replies (contract §9). DOM-free, so it is unit-tested
 * directly (tests/npc-memory-facts.test.js).
 */

/** Words a model uses to say "nothing" (compared without surrounding punctuation). */
const EMPTY_WORDS = /^(?:none|null|nil|undefined|nothing|n\/?a)$/i;

/** A Markdown code fence on its own line, with or without a language. */
const FENCE_LINE = /^\s*(?:```|~~~)\s*\w*\s*$/;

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
 * `NONE` they were asked for.
 * @param {string} text
 * @returns {boolean}
 */
export function isEmptyReply(text) {
    const s = stripFences(text);
    const words = s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (!words || EMPTY_WORDS.test(words)) return true;
    if (!/^[{[]/.test(s)) return false;
    try {
        return isEmptyJson(JSON.parse(s));
    } catch {
        return false;
    }
}

/**
 * Parse an LLM list response into clean fact lines.
 * @param {string} text
 * @returns {string[]}
 */
export function parseFacts(text) {
    if (isEmptyReply(text)) return [];
    return stripFences(text).split('\n')
        .map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
        .filter(l => !isEmptyReply(l));
}
