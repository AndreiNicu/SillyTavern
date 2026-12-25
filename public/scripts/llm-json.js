/**
 * Reading structured (JSON) answers out of side-LLM replies: the lorebook LLM
 * filter, the group router, and the world-forge Scene Tracker / Key Moments.
 *
 * Small and reasoning models vary a lot in how they wrap a JSON answer: code
 * fences, prose around it, `<think>` blocks (closed, opened by the chat template
 * so only `</think>` shows up, or never closed because the token budget ran out),
 * trailing commas, curly quotes, keys without a value, an answer cut off
 * mid-object. These helpers take all of that in their stride and report *why* a reply couldn't be read, so a
 * failure is diagnosable instead of a bare "could not parse".
 *
 * Pure: no imports, no DOM, so it can be unit-tested under node. Not for parsing
 * World-Forge contract carriers ([[DICE_TABLES]] etc.) — those must stay strict;
 * a half-repaired payload there would silently corrupt world data.
 */

const OPEN_TAG_SRC = String.raw`<(?:think(?:ing)?|thought|reasoning)>|<\|think\|>|<\|begin_of_thought\|>`;
const CLOSE_TAG_SRC = String.raw`<\/(?:think(?:ing)?|thought|reasoning)>|<\|\/think\|>|<\|end_of_thought\|>`;
const CLOSED_BLOCK = new RegExp(`(?:${OPEN_TAG_SRC})[\\s\\S]*?(?:${CLOSE_TAG_SRC})`, 'gi');
const OPEN_TAG = new RegExp(OPEN_TAG_SRC, 'i');
const CLOSE_TAG = new RegExp(CLOSE_TAG_SRC, 'gi');

/**
 * Remove reasoning/thinking from a model reply, leaving only the answer.
 * - Closed blocks (`<think>…</think>`, `<thinking>`, `<thought>`, `<reasoning>`,
 *   `<|think|>…<|/think|>`, `<|begin_of_thought|>…<|end_of_thought|>`) are removed.
 * - A stray closing tag with no opener means the chat template opened the block
 *   for the model (DeepSeek-R1 style): everything before the last closer is dropped.
 * - An opening tag that never closes means the reply was cut off mid-reasoning:
 *   everything from it on is dropped.
 * @param {string} text Raw model output
 * @returns {string} The answer part, trimmed
 */
export function stripReasoningBlocks(text) {
    let s = String(text ?? '').replace(CLOSED_BLOCK, '');
    const closers = [...s.matchAll(CLOSE_TAG)];
    if (closers.length) {
        const last = closers[closers.length - 1];
        s = s.slice(last.index + last[0].length);
    }
    const open = s.search(OPEN_TAG);
    if (open !== -1) s = s.slice(0, open);
    return s.trim();
}

/** @param {string} text @returns {boolean} True if the text opens a reasoning block it never closes. */
function hasUnclosedReasoning(text) {
    const s = String(text ?? '').replace(CLOSED_BLOCK, '');
    const open = s.search(OPEN_TAG);
    if (open === -1) return false;
    return !new RegExp(CLOSE_TAG_SRC, 'i').test(s.slice(open));
}

/**
 * Walk one top-level JSON value starting at `start` (which must be `{` or `[`),
 * string-aware. Returns where it ends, or — if the text runs out first — the
 * positions where it could be cut and closed to salvage what was written.
 * @param {string} s
 * @param {number} start
 * @returns {{ end: number } | { end: -1, cuts: { pos: number, closers: string }[] }}
 */
function scanValue(s, start) {
    const stack = [];
    const cuts = [];
    let inString = false;
    let escaped = false;
    let prev = ''; // last non-whitespace character outside a string
    const closersFor = st => st.map(c => (c === '{' ? '}' : ']')).reverse().join('');
    for (let i = start; i < s.length; i++) {
        const ch = s[i];
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') { inString = false; prev = '"'; }
            continue;
        }
        const before = prev;
        if (!/\s/.test(ch)) prev = ch;
        if (ch === '"') {
            inString = true;
        } else if (ch === '{' || ch === '[') {
            stack.push(ch);
            // Cutting right after an opener leaves an empty container. That's useful
            // as a key's value ("present": []), but as a list element it would only
            // add an empty stub — the cut before the preceding comma covers that.
            if (before !== ',' && before !== '[') {
                cuts.push({ pos: i + 1, closers: closersFor(stack) });
            }
        } else if (ch === '}' || ch === ']') {
            stack.pop();
            if (stack.length === 0) return { end: i + 1 };
            cuts.push({ pos: i + 1, closers: closersFor(stack) });
        } else if (ch === ',') {
            // Cut just before the comma: everything up to here is a complete member.
            cuts.push({ pos: i, closers: closersFor(stack) });
        }
    }
    return { end: -1, cuts };
}

/** A whole string, or a colon with no value after it. Strings are matched so that a ":]" inside one is left alone. */
const STRING_OR_BARE_KEY = /"(?:\\.|[^"\\])*"|:(?=\s*[,}\]])/g;

/** Cheap fixes for near-JSON that small models produce. */
function repairJsonText(s) {
    return s
        .replace(/[“”„‟]/g, '"') // curly double quotes used as delimiters
        .replace(STRING_OR_BARE_KEY, m => (m === ':' ? ': null' : m)) // "left":}
        .replace(/,\s*([}\]])/g, '$1'); // trailing commas
}

/** @returns {any} Parsed value, or undefined */
function tryParse(s) {
    try {
        return JSON.parse(s);
    } catch {
        return undefined;
    }
}

/**
 * @param {any} v
 * @param {'object'|'array'} shape
 * @returns {any} The value coerced to the wanted shape, or undefined if it doesn't fit
 */
function fitShape(v, shape) {
    if (shape === 'array') {
        if (Array.isArray(v)) return v;
        // {"indices": [1, 2]} — an object wrapping exactly one array.
        if (v && typeof v === 'object') {
            const arrays = Object.values(v).filter(Array.isArray);
            if (arrays.length === 1) return arrays[0];
        }
        return undefined;
    }
    return (v && typeof v === 'object' && !Array.isArray(v)) ? v : undefined;
}

/**
 * @param {string} text Text with reasoning already handled
 * @param {'object'|'array'} shape
 * @returns {{ value: any, repaired: false | 'syntax' | 'truncated' } | null}
 */
function parseFrom(text, shape) {
    const s = String(text ?? '').replace(/```[a-zA-Z]*/g, '').trim();
    if (!s) return null;

    const whole = fitShape(tryParse(s), shape);
    if (whole !== undefined) return { value: whole, repaired: false };

    // Collect the top-level bracketed values; the answer is almost always the
    // last one (bracketed prose or a draft tends to come first).
    const complete = [];
    let truncated = null;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch !== '{' && ch !== '[') continue;
        const r = scanValue(s, i);
        if (r.end === -1) {
            truncated = { start: i, cuts: r.cuts };
            break;
        }
        complete.push(s.slice(i, r.end));
        i = r.end - 1;
    }

    for (let k = complete.length - 1; k >= 0; k--) {
        const v = fitShape(tryParse(complete[k]), shape);
        if (v !== undefined) return { value: v, repaired: false };
    }
    for (let k = complete.length - 1; k >= 0; k--) {
        const v = fitShape(tryParse(repairJsonText(complete[k])), shape);
        if (v !== undefined) return { value: v, repaired: 'syntax' };
    }

    // Cut off mid-answer (token budget): close it at the last clean boundary.
    if (truncated) {
        const { start, cuts } = truncated;
        for (let k = cuts.length - 1, tries = 0; k >= 0 && tries < 400; k--, tries++) {
            const body = s.slice(start, cuts[k].pos) + cuts[k].closers;
            const v = fitShape(tryParse(body), shape) ?? fitShape(tryParse(repairJsonText(body)), shape);
            if (v !== undefined) return { value: v, repaired: 'truncated' };
        }
    }
    return null;
}

/**
 * Parse a JSON object or array out of a side-LLM reply.
 * @param {string} text Raw model output (content only)
 * @param {'object'|'array'} shape What the caller asked the model for
 * @returns {{ value: any, repaired: false | 'syntax' | 'truncated' } | null}
 *   `repaired` is 'syntax' when small fixes (trailing commas, curly quotes, a key without a value) were
 *   needed, 'truncated' when the reply was cut off and only its complete part was
 *   kept — callers should not read anything into fields missing from it.
 */
export function parseLlmJson(text, shape) {
    const raw = String(text ?? '');
    const answer = stripReasoningBlocks(raw);
    const fromAnswer = parseFrom(answer, shape);
    if (fromAnswer) return fromAnswer;
    // A model that opened <think> and then answered without closing it: the
    // answer is inside the "reasoning". Last resort, read past the opener — but
    // only take a complete value, never a half-written draft salvaged from it.
    if (hasUnclosedReasoning(raw)) {
        const s = raw.replace(CLOSED_BLOCK, '');
        const fromReasoning = parseFrom(s.slice(s.search(OPEN_TAG)).replace(OPEN_TAG, ''), shape);
        if (fromReasoning && fromReasoning.repaired !== 'truncated') return fromReasoning;
    }
    return null;
}

/**
 * Explain, in words a user can act on, why a side-LLM reply couldn't be read.
 * @param {string} content The reply's content
 * @param {string} [reasoning] Reasoning the API returned separately, if any
 * @returns {string}
 */
export function describeUnreadableReply(content, reasoning = '') {
    const text = String(content ?? '');
    if (!text.trim()) {
        if (String(reasoning ?? '').trim()) {
            return 'The model spent its whole reply budget reasoning and returned no answer. Turn reasoning off or down for this connection profile, or pick a non-reasoning model.';
        }
        return 'The model returned an empty reply (check the connection profile, model name and provider).';
    }
    if (hasUnclosedReasoning(text)) {
        return 'The reply was cut off while the model was still reasoning. Turn reasoning off or down for this connection profile, or pick a non-reasoning model.';
    }
    return 'The reply did not contain the JSON that was asked for.';
}
