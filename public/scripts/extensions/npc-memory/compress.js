/**
 * Chat compression / checkpoint for the NPC Memory consumer (contract §9).
 *
 * Compresses the chat-so-far into a narrative "story so far" recap and injects
 * it right before the messages that are left, while hiding the older ones
 * (is_system) — the chat file itself is preserved, only marked. Only messages
 * after the marker are sent to the model, plus the recap. Reversible.
 */

import { setExtensionPrompt, extension_prompt_types, extension_prompt_roles } from '../../../script.js';
import { requestLLM } from './summarize.js';
import { getCompress, setCompress, clearCompress } from './store.js';
import { snippet } from './store.js';
import { DEFAULT_RECAP_TOKENS, MIN_RECAP_TOKENS, extendRecap, joinParts } from './recap.js';
import { stripReasoning, isLeakedReply } from './reasoning.js';
import { stripTags } from './turntag.js';
import { dlog } from './debug.js';

const RECAP_KEY = 'npcmem_recap';
/** In a message's `extra`: hidden by a compression, not by the user or SillyTavern. */
const HIDDEN_MARK = 'npcmem_compressed';
/** Longest stretch of one message the recap is made from; a reply rarely gets there. */
const MESSAGE_LEN = 8000;

/** Re-assert (or clear) the recap injection from the stored marker. */
export function applyRecapFromMarker() {
    const marker = getCompress();
    if (marker?.summary) {
        applyRecap(marker.summary);
    } else {
        clearRecap();
    }
}

/** Inject the recap block where the hidden messages were: right before the chat. */
export function applyRecap(summary) {
    if (!summary) { clearRecap(); return; }
    const text = '[Story so far. This is the narrator\'s knowledge: a character knows only what they witnessed or were told.]\n' +
        `${summary}\n\nThe scene continues from here.`;
    setExtensionPrompt(RECAP_KEY, text, extension_prompt_types.BEFORE_CHAT, 0, false, extension_prompt_roles.SYSTEM);
}

/** Remove the recap injection. */
export function clearRecap() {
    setExtensionPrompt(RECAP_KEY, '', extension_prompt_types.BEFORE_CHAT, 0);
}

/**
 * Compress the chat up to (length - 1 - keepLast): summarize the still-visible
 * messages into a new part of the recap, hide them, and store the marker.
 * @param {object} ctx       getContext() result.
 * @param {object} settings
 * @returns {Promise<{ok: boolean, reason?: string, hidden?: number, kept?: number}>}
 */
export async function compressChat(ctx, settings) {
    const chat = ctx?.chat ?? [];
    if (chat.length === 0) return { ok: false, reason: 'empty chat' };

    const keep = Math.max(0, Number(settings.compressKeepLast) || 0);
    const cut = chat.length - 1 - keep;
    if (cut < 0) return { ok: false, reason: 'nothing to compress' };

    // Gather still-visible (non-hidden) messages in the span to compress.
    const span = [];
    const visible = [];
    for (let i = 0; i <= cut; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        visible.push(m);
        if (isLeakedReply(m)) continue;
        const body = snippet(stripTags(stripReasoning(m.mes)), MESSAGE_LEN);
        if (body) span.push(`${m.name || '?'}: ${body}`);
    }
    if (span.length === 0) return { ok: false, reason: 'nothing new to compress' };

    const marker = getCompress();
    // A recap from before it had parts is one part.
    const before = marker?.parts ?? (marker?.summary ? [marker.summary] : []);
    const last = chat[cut];
    const ask = (prompt, maxTokens) => requestLLM(ctx, settings, prompt, maxTokens, 'chat-recap');
    const parts = await extendRecap(ask, before, span, Math.max(MIN_RECAP_TOKENS, Number(settings.recapTokens) || DEFAULT_RECAP_TOKENS));
    if (!parts) return { ok: false, reason: 'summary generation failed' };
    const { hideChatMessageRange } = await import('../../chats.js');
    // Otherwise the recap would land in, and hide messages of, a chat it is not about.
    if (chat[cut] !== last) return { ok: false, reason: 'the chat changed meanwhile' };
    const summary = joinParts(parts);

    // Undoing must not reveal what was hidden before. Once a compression without
    // these marks is involved, they cannot tell the whole story.
    const marked = !marker || !!marker.marked;
    for (const m of visible) (m.extra ??= {})[HIDDEN_MARK] = true;
    // All before the first await, so that it is saved with this chat and no other.
    setCompress({ cutMesId: cut, summary, parts, marked, ts: Date.now() });
    applyRecap(summary);
    await hideChatMessageRange(0, cut, false); // hide => is_system, excluded from prompt

    dlog('compress', { cut, hidden: cut + 1, kept: keep, parts: parts.length });
    return { ok: true, hidden: cut + 1, kept: keep };
}

/**
 * Undo the compression: unhide the messages it hid and clear the recap + marker.
 * @param {object} ctx
 * @returns {Promise<{ok: boolean}>}
 */
export async function uncompressChat(ctx) {
    const { hideChatMessageRange } = await import('../../chats.js');
    const marker = getCompress();
    if (!marker) return { ok: false };
    const chat = ctx?.chat ?? [];
    const hidden = [];
    for (let i = 0; i <= Math.min(marker.cutMesId, chat.length - 1); i++) {
        const { extra } = chat[i];
        // Without marks, at least SillyTavern's own notices and tool calls stay hidden.
        const own = marker.marked ? extra?.[HIDDEN_MARK] : !extra?.tool_invocations && (!extra?.type || extra.type === 'narrator');
        if (own) hidden.push(i);
        if (extra) delete extra[HIDDEN_MARK];
    }
    clearCompress();
    clearRecap();
    // All before the first await, as above; the last call also saves the chat.
    for (const i of hidden) {
        chat[i].is_system = false;
        $(`.mes[mesid="${i}"]`).attr('is_system', 'false');
    }
    if (hidden.length) await hideChatMessageRange(hidden.at(-1), hidden.at(-1), true);
    else await ctx.saveChat?.();
    dlog('uncompress', { cut: marker.cutMesId });
    return { ok: true };
}
