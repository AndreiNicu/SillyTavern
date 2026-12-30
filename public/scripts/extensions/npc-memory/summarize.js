/**
 * Batched memory summarization for the NPC Memory consumer (contract §9).
 *
 * Every N captured messages, for each NPC with pending events:
 *  - working memory: fold new events into a rolling per-slot recap
 *    (lastWithUser / lastAlone) — "what's going on now";
 *  - long-term memory: extract significant, lasting moments (declarations,
 *    promises, revelations, decisions, relationship shifts) and append them to
 *    a persistent, deduped longTerm[] — key history that is never silently
 *    overwritten by the rolling recap. Older ones are merged as the list fills.
 *
 * Requests route through a user-selected connection profile (its preset controls
 * temperature) when configured, else the main generation API.
 */

import { allRecords, addLongTerm, isErrorNotice, snippet } from './store.js';
import { cutToSentence, isEmptyReply, isLooping, isRunaway, parseFacts, parseLines, uniqueLines } from './facts.js';
import { dlog } from './debug.js';

const LOG = '[npc-memory]';
/** Passes an event may fail before it is given up on, so an outage cannot queue it forever. */
const MAX_ATTEMPTS = 3;
/** Merge older long-term memories when new ones would take the list past this. */
const MERGE_LONGTERM_ABOVE = 26;
/** Newest long-term memories a merge leaves untouched. */
const KEEP_RECENT_LONGTERM = 10;
/** How far past the asked number of lines a list of memories may go. */
const MAX_LIST_FACTOR = 3;
let inFlight = false;

/**
 * Run a summarization pass over every NPC with pending events.
 * @param {object} ctx           getContext() result (provides generateRaw).
 * @param {object} settings
 * @param {string} personaName   {{user}} display name (for prompt phrasing).
 * @returns {Promise<number>} number of slots summarized.
 */
export async function runBatchSummary(ctx, settings, personaName) {
    if (inFlight) { dlog('summary: already running, skipped'); return 0; }
    if (!settings?.summaryProfile && typeof ctx?.generateRaw !== 'function') return 0;
    inFlight = true;
    let count = 0;
    try {
        const recs = allRecords();
        const isCurrent = () => allRecords() === recs;
        for (const id of Object.keys(recs)) {
            const rec = recs[id];
            if (!rec.events?.some(e => !e.summarized)) continue;
            count += await summarizeRecord(rec, ctx, settings, personaName, isCurrent);
            if (!isCurrent()) { dlog('summary: store replaced, pass abandoned'); break; }
        }
        dlog('summary: pass complete', { slots: count });
    } finally {
        inFlight = false;
    }
    return count;
}

/** True while a summary batch is running (avoids overlapping passes). */
export function isSummarizing() {
    return inFlight;
}

/**
 * Summarize one NPC's pending events. The two stages (recap, long-term) succeed
 * or fail separately, so a retry never repeats the one that worked. An event is
 * `summarized` once both are done, or after MAX_ATTEMPTS failed passes.
 * @param {() => boolean} isCurrent  False once the store was replaced (chat
 *   switched, memory rescanned) while a request ran; results are then dropped.
 */
async function summarizeRecord(rec, ctx, settings, personaName, isCurrent) {
    const who = personaName || 'the user';
    scrubNoise(rec); // self-heal records poisoned by a prior failed summary
    // Fixed up front: events captured while a request runs wait for the next pass.
    const pending = rec.events.filter(e => !e.summarized);

    // --- Working memory: rolling recency recap per slot. ---
    const buckets = [
        ['lastWithUser', true, `with ${who}`],
        ['lastAlone', false, 'alone or with others'],
    ];
    let done = 0;
    for (const [slotKey, withUser, label] of buckets) {
        const evs = pending.filter(e => !e.recapped && !!e.withUser === withUser);
        if (evs.length === 0) continue;
        const prevSlot = rec.slots[slotKey];
        const prev = prevSlot?.kind === 'llm' ? prevSlot.summary : '';
        const summary = await callSummary(ctx, rec.displayName, prev, evs, label, settings, who);
        if (!isCurrent()) return done;
        if (summary && !isLooping(summary)) {
            const last = evs[evs.length - 1];
            rec.slots[slotKey] = {
                ts: last.ts, summary: cutToSentence(summary), scene: last.scene, location: last.location,
                source: 'summary', kind: 'llm',
            };
            for (const e of evs) e.recapped = true;
            done++;
        }
    }

    // --- Long-term memory: extract durable key moments from new events. ---
    const extractLT = settings.longTermMemory !== false;
    const unread = extractLT ? pending.filter(e => !e.extracted) : [];
    if (unread.length) {
        const facts = await extractLongTerm(ctx, rec.displayName, rec.longTerm ?? [], unread, who, settings);
        if (!isCurrent()) return done;
        if (facts) {
            if (facts.length && (rec.longTerm?.length ?? 0) + facts.length > MERGE_LONGTERM_ABOVE) {
                await mergeOldLongTerm(rec, ctx, settings, who, isCurrent);
                if (!isCurrent()) return done;
            }
            if (facts.length) {
                const added = addLongTerm(rec.id, facts, { source: 'summary', displayName: rec.displayName });
                dlog('long-term', { id: rec.id, added });
            }
            for (const e of unread) e.extracted = true;
        }
    }

    let gaveUp = 0;
    for (const e of pending) {
        if (!e.recapped || (extractLT && !e.extracted)) {
            e.attempts = (e.attempts || 0) + 1;
            if (e.attempts < MAX_ATTEMPTS) continue;
            gaveUp++;
        }
        e.summarized = true;
        e.text = snippet(e.text); // the full text was only needed for the summary
        delete e.recapped;
        delete e.extracted;
        delete e.attempts;
    }
    if (gaveUp) console.warn(`${LOG} gave up summarizing ${gaveUp} event(s) for ${rec.displayName} after ${MAX_ATTEMPTS} attempts.`);
    return done;
}

/**
 * Condense an NPC's older long-term memories so that new ones do not push the
 * earliest off the end of the list (store.js drops the oldest at MAX_LONGTERM).
 * On any doubt about the reply the memories are left as they are.
 */
async function mergeOldLongTerm(rec, ctx, settings, who, isCurrent) {
    const old = rec.longTerm.slice(0, -KEEP_RECENT_LONGTERM);
    if (old.length < 4) return;
    const target = Math.ceil(old.length / 2);
    const prompt =
        `Below are ${rec.displayName}'s long-term memories from a roleplay, oldest first. Rewrite them as at most ` +
        `${target} lines. Combine memories about the same matter into one line. Keep every promise, secret, ` +
        `decision, piece of leverage and change in the relationship with ${who}, with the names involved. ` +
        'Drop only what a later memory repeats or replaces, and add nothing new. Keep the order. ' +
        'One short, self-contained line each, past tense, no bullets, no preamble.\n\n' +
        old.map(e => `- ${e.text}`).join('\n');
    const merged = parseLines(await requestLLM(ctx, settings, prompt, Math.max(summaryTokens(settings), 1024), rec.displayName));
    if (!isCurrent()) return;
    // Too few lines means a cut-off or lazy reply; the user may also have deleted
    // some of these in the memory manager meanwhile.
    const plausible = merged.length >= Math.ceil(old.length / 4) && merged.length < old.length
        && !merged.some(isRunaway) && uniqueLines(merged).length === merged.length;
    if (!plausible || !old.every((e, i) => rec.longTerm[i] === e)) {
        dlog('long-term merge: skipped', { id: rec.id, from: old.length, to: merged.length });
        return;
    }
    const ts = old[old.length - 1].ts;
    rec.longTerm.splice(0, old.length, ...merged.map(text => ({ ts, text, source: 'merged' })));
    dlog('long-term merge', { id: rec.id, from: old.length, to: merged.length });
}

/**
 * Remove memories poisoned by a prior failed summary (a provider error notice,
 * an empty reply such as `{}`, or a repetition loop stored as content). Drops such long-term facts and
 * clears any slot whose summary is one, so the next summary pass can repopulate it cleanly.
 * @param {import('./store.js').NpcRecord} rec
 */
function scrubNoise(rec) {
    const isNoise = text => isErrorNotice(text) || isEmptyReply(text);
    if (Array.isArray(rec.longTerm)) {
        const kept = rec.longTerm.filter(e => !isNoise(e?.text) && !isRunaway(e?.text));
        if (kept.length !== rec.longTerm.length) {
            dlog('scrub: dropped poisoned long-term', { id: rec.id, removed: rec.longTerm.length - kept.length });
            rec.longTerm = kept;
        }
    }
    for (const key of ['lastWithUser', 'lastAlone']) {
        const slot = rec.slots?.[key];
        // Snippets are quoted from the chat, where a repeated line can be real.
        if (slot && (isNoise(slot.summary) || (slot.kind === 'llm' && isLooping(slot.summary)))) {
            dlog('scrub: cleared poisoned slot', { id: rec.id, slot: key });
            rec.slots[key] = null;
        }
    }
}

/**
 * An event holds a whole reply, which may move between scenes and is stored for
 * every NPC acting anywhere in it.
 */
const onlyWitnessed = name =>
    `An event may cover several scenes. Use only what ${name} did, saw, heard or was told; leave out scenes ` +
    `${name} was not part of. `;

/**
 * Generate one rolling slot recap (working memory).
 */
async function callSummary(ctx, name, prev, evs, label, settings, who) {
    const lines = evs.map(e => `- ${e.text}`).join('\n');
    const instruction =
        `You maintain ${name}'s memory log for a roleplay. From the events below, capture only the ` +
        `KEY details of what happened ${label}: concrete actions, decisions made, new facts learned, ` +
        `and any shift in their relationship with ${who}. Omit atmosphere and filler. ` +
        onlyWitnessed(name) +
        `${prev ? 'Integrate this with the existing memory below. ' : ''}` +
        'Write 2-3 sentences, past tense, third person, no preamble and no quotes.';
    const body = [prev ? `Existing memory: ${prev}` : '', 'Events (oldest first):', lines].filter(Boolean).join('\n');
    return requestLLM(ctx, settings, `${instruction}\n\n${body}`, summaryTokens(settings), name);
}

/**
 * Extract new, durable long-term facts/moments from the events. Returns an array
 * of one-line memory strings (empty when the model found none), or null when the
 * request failed, or the reply was nothing but runaway lines or an endless list.
 */
async function extractLongTerm(ctx, name, existing, evs, who, settings) {
    const lines = evs.map(e => `- ${e.text}`).join('\n');
    const known = existing.length
        ? `Already remembered (do NOT repeat these):\n${existing.map(e => `- ${e.text}`).join('\n')}\n\n`
        : '';
    // A live batch holds a few events per NPC; a rescan can hold dozens.
    const limit = Math.min(10, Math.max(3, Math.ceil(evs.length / 2)));
    const instruction =
        'From the roleplay events below, extract any LASTING, significant moments worth remembering ' +
        `permanently about ${name}: promises, declarations, confessions, decisions, revelations, ` +
        `important personal facts, and changes in their relationship with ${who}. ` +
        'Also keep CHARGED interpersonal beats even when they read as casual or flirtatious: ' +
        `moments of attraction or tension, things ${name} notices about ${who} (or notices ${who} ` +
        `noticing), and anything ${name} could later use as leverage or hold over ${who}. ` +
        'Ignore only true filler — ambient scenery, idle small talk, and routine actions with no ' +
        'lasting consequence. When in doubt about an interpersonal beat, keep it. ' +
        onlyWitnessed(name) +
        `Write at most ${limit} lines: put related beats together in one line, and if there is more, keep what matters longest. ` +
        'Output each as its own short, self-contained line in past tense (no bullets, no preamble). ' +
        'If there is nothing genuinely significant and new, reply with exactly: NONE';
    const out = await requestLLM(ctx, settings, `${instruction}\n\n${known}Events (oldest first):\n${lines}`, summaryTokens(settings), name);
    if (out === null) return null;
    const facts = parseFacts(out);
    // A model that lists several times what it was asked for is making things up.
    if (facts.length > limit * MAX_LIST_FACTOR) {
        dlog('long-term: list too long, dropped', { name, lines: facts.length, limit });
        return null;
    }
    return facts.length || !parseLines(out).length ? facts : null;
}

function summaryTokens(settings) {
    return Number(settings.summaryTokens) > 0 ? Number(settings.summaryTokens) : 1024;
}

/**
 * Run one LLM request, preferring the configured connection profile (its preset
 * controls temperature), falling back to the main generation API. A reply with no
 * content (`NONE`, `{}`) comes back as '' so no caller stores it; it is a valid
 * answer, so it does not trigger the fallback.
 * @returns {Promise<string|null>} null when no usable reply came back at all.
 */
export async function requestLLM(ctx, settings, prompt, maxTokens, name) {
    if (settings.summaryProfile) {
        try {
            const { ConnectionManagerRequestService } = await import('../shared.js');
            const out = await ConnectionManagerRequestService.sendRequest(settings.summaryProfile, prompt, maxTokens, { reasoningEffort: settings.summaryReasoning });
            const text = typeof out === 'string' ? out : (out?.content ?? '');
            if (text && !isErrorNotice(text)) return isEmptyReply(text) ? '' : String(text).trim();
            if (isErrorNotice(text)) {
                console.warn(`${LOG} summary model returned a truncation/error notice (not stored). Raise "Summary token budget" or disable thinking on the summary profile. Falling back to main API.`);
            } else {
                console.warn(`${LOG} profile request returned empty; falling back to main API.`);
            }
        } catch (err) {
            console.warn(`${LOG} connection profile request failed; falling back to main API.`, err);
        }
    }
    try {
        if (typeof ctx?.generateRaw !== 'function') return null;
        const out = await ctx.generateRaw({
            prompt,
            systemPrompt: 'You write terse, factual memory notes. Reply with only the requested text.',
            responseLength: maxTokens,
        });
        const text = String(out ?? '').trim();
        if (isErrorNotice(text)) {
            console.warn(`${LOG} summary generation returned a truncation/error notice (not stored). Raise the summary token budget or disable thinking on the summary model.`);
            return null;
        }
        if (!text) return null;
        return isEmptyReply(text) ? '' : text;
    } catch (err) {
        console.warn(`${LOG} generation failed for ${name}.`, err);
        return null;
    }
}
