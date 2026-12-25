/**
 * The "story so far" recap of a compressed chat (contract §9), kept as a list of
 * parts. Every compression adds a part and leaves the others alone, since a small
 * model asked to rewrite the whole recap each time copies it or forgets the
 * beginning. Older parts are condensed only when the recap outgrows its budget.
 * Pure (no SillyTavern imports) so it stays unit-testable.
 */

import { cutToSentence, endsCleanly, isLooping } from './facts.js';

/** @typedef {(prompt: string, maxTokens: number) => Promise<string|null>} Ask  One LLM request. */

export const DEFAULT_RECAP_TOKENS = 1536;
/** Below this every new part would force the older ones to be condensed again. */
export const MIN_RECAP_TOKENS = 512;
/** Least room for one reply, whatever the budget: a "thinking" model needs some for itself. */
const MIN_REPLY_TOKENS = 1024;
/** Most of the chat one request reads, in characters (about 12k tokens). */
export const MAX_CHUNK_LEN = 48000;
const CHARS_PER_TOKEN = 4;
const CHARS_PER_WORD = 6;

/** Private scenes stay in the recap, but marked, because every character's reply is written from it. */
const PRIVACY =
    'When something was said or done in private or kept secret, say who was there and who does not know. ';

/** The recap as one text. */
export const joinParts = parts => parts.join('\n\n');

/**
 * Group transcript lines into chunks of at most `max` characters. A longer line
 * gets a chunk of its own.
 * @param {string[]} lines
 * @param {number} [max]
 * @returns {string[]}
 */
export function chunkLines(lines, max = MAX_CHUNK_LEN) {
    const chunks = [];
    for (const line of lines) {
        const last = chunks.length - 1;
        if (last >= 0 && chunks[last].length + line.length < max) chunks[last] += `\n${line}`;
        else chunks.push(line);
    }
    return chunks;
}

/**
 * Add the given messages to a recap.
 * @param {Ask} ask
 * @param {string[]} parts  The recap so far, oldest first.
 * @param {string[]} lines  The new messages, oldest first.
 * @param {number} budget  Tokens the whole recap may take.
 * @returns {Promise<string[]|null>} the new parts, or null when a request failed.
 */
export async function extendRecap(ask, parts, lines, budget) {
    const result = [...parts];
    for (const chunk of chunkLines(lines)) {
        const part = await summarizeChunk(ask, result.at(-1), chunk, budget);
        if (!part) return null;
        result.push(part);
    }
    return condense(ask, result, budget);
}

async function summarizeChunk(ask, previous, chunk, budget) {
    const words = Math.min(300, Math.round(budget * CHARS_PER_TOKEN / CHARS_PER_WORD / 3), Math.max(100, Math.round(chunk.length / 100)));
    const prompt = [
        'Write the next part of a "story so far" recap of a roleplay, covering only the messages below. ' +
        'Tell the key events and decisions in order, with the names, places and days involved, then important ' +
        'revelations, promises and unresolved threads, ending on the current situation. ' + PRIVACY +
        `Past tense, third person, at most ${words} words. No preamble.`,
        previous ? `The part before this one, for context only (do NOT repeat it):\n${previous}` : '',
        `Messages (oldest first):\n${chunk}`,
    ].filter(Boolean).join('\n\n');
    const reply = await ask(prompt, Math.max(budget, MIN_REPLY_TOKENS));
    if (!reply || isLooping(reply)) return null;
    return cutToSentence(reply);
}

/**
 * Bring a recap back within its budget by merging its older parts into one. The
 * recap is returned as it was when that isn't needed or the reply is doubtful:
 * too long for now is better than a lost beginning.
 * @param {Ask} ask
 * @param {string[]} parts
 * @param {number} budget
 * @returns {Promise<string[]>}
 */
async function condense(ask, parts, budget) {
    const limit = budget * CHARS_PER_TOKEN;
    if (parts.length < 2 || joinParts(parts).length <= limit) return parts;

    // The newest part always stays, and those before it while they fit a third of the budget.
    let from = parts.length - 1;
    let kept = parts[from].length;
    while (from > 1 && kept + parts[from - 1].length <= limit / 3) kept += parts[--from].length;

    const old = joinParts(parts.slice(0, from));
    const target = Math.min(old.length * 0.6, limit * 0.4);
    const prompt =
        'Below is the older part of a "story so far" recap of a roleplay. Shorten it to about ' +
        `${Math.round(target / CHARS_PER_WORD)} words. Cover the whole period from its first event to its last, in order. ` +
        'Keep every turning point, decision, promise, secret, change in a relationship and unresolved thread, with ' +
        'the names involved; drop scenery, routine and anything resolved without consequence. Add nothing new. ' + PRIVACY +
        `Past tense, third person. No preamble.\n\n${old}`;
    const merged = await ask(prompt, Math.max(budget, MIN_REPLY_TOKENS));
    // Much too short means it dropped events; no closing punctuation means it was cut off.
    const plausible = !!merged && merged.length < old.length && merged.length >= target / 3
        && endsCleanly(merged) && !isLooping(merged);
    return plausible ? [merged, ...parts.slice(from)] : parts;
}
