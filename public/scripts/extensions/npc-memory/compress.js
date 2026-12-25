/**
 * Chat compression / checkpoint for the NPC Memory consumer (contract §9).
 *
 * Compresses the chat-so-far into a narrative "story so far" recap and injects
 * it at the top of the prompt, while hiding the older messages from the prompt
 * (is_system) — the chat file itself is preserved, only marked. Only messages
 * after the marker are sent to the model, plus the recap. Reversible.
 */

import { setExtensionPrompt, extension_prompt_types, extension_prompt_roles } from '../../../script.js';
import { requestLLM } from './summarize.js';
import { getCompress, setCompress, clearCompress } from './store.js';
import { snippet } from './store.js';
import { DEFAULT_RECAP_TOKENS, extendRecap, joinParts } from './recap.js';
import { stripReasoning } from './reasoning.js';
import { stripTags } from './turntag.js';
import { dlog } from './debug.js';

const RECAP_KEY = 'npcmem_recap';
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

/** Inject the recap block at the top of the prompt (scenario-like). */
export function applyRecap(summary) {
    if (!summary) { clearRecap(); return; }
    const text = '[Story so far. This is the narrator\'s knowledge: a character knows only what they witnessed or were told.]\n' +
        `${summary}\n\nThe scene continues from here.`;
    setExtensionPrompt(RECAP_KEY, text, extension_prompt_types.IN_PROMPT, 0, false, extension_prompt_roles.SYSTEM);
}

/** Remove the recap injection. */
export function clearRecap() {
    setExtensionPrompt(RECAP_KEY, '', extension_prompt_types.IN_PROMPT, 0);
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
    for (let i = 0; i <= cut; i++) {
        const m = chat[i];
        if (!m || m.is_system) continue;
        const body = snippet(stripTags(stripReasoning(m.mes)), MESSAGE_LEN);
        if (body) span.push(`${m.name || '?'}: ${body}`);
    }
    if (span.length === 0) return { ok: false, reason: 'nothing new to compress' };

    const marker = getCompress();
    // A recap from before it had parts is one part.
    const before = marker?.parts ?? (marker?.summary ? [marker.summary] : []);
    const last = chat[cut];
    const ask = (prompt, maxTokens) => requestLLM(ctx, settings, prompt, maxTokens, 'chat-recap');
    const parts = await extendRecap(ask, before, span, Number(settings.recapTokens) || DEFAULT_RECAP_TOKENS);
    if (!parts) return { ok: false, reason: 'summary generation failed' };
    // Otherwise the recap would land in, and hide messages of, a chat it is not about.
    if (chat[cut] !== last) return { ok: false, reason: 'the chat changed meanwhile' };
    const summary = joinParts(parts);

    const { hideChatMessageRange } = await import('../../chats.js');
    await hideChatMessageRange(0, cut, false); // hide => is_system, excluded from prompt

    setCompress({ cutMesId: cut, summary, parts, ts: Date.now() });
    applyRecap(summary);
    dlog('compress', { cut, hidden: cut + 1, kept: keep, parts: parts.length });
    return { ok: true, hidden: cut + 1, kept: keep };
}

/**
 * Undo the most recent compression: unhide the spanned messages and clear the
 * recap + marker.
 * @param {object} ctx
 * @returns {Promise<{ok: boolean}>}
 */
export async function uncompressChat(ctx) {
    const marker = getCompress();
    if (!marker) return { ok: false };
    const { hideChatMessageRange } = await import('../../chats.js');
    await hideChatMessageRange(0, marker.cutMesId, true); // unhide
    clearCompress();
    clearRecap();
    dlog('uncompress', { cut: marker.cutMesId });
    return { ok: true };
}
